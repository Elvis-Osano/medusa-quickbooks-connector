import type { OrderStatus } from "@medusajs/framework/types";
import { logger } from "@medusajs/framework/logger";
import { MedusaError } from "@medusajs/framework/utils";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type { QuickbooksSettingsType } from "../modules/quickbooks/models/quickbooks-settings";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import { getReadyQuickbooksConnection } from "./connection";
import {
  extractQuickbooksErrorMessage,
  syncMedusaCustomerToQuickbooks,
} from "./customer-sync-service";
import { syncMedusaProductToQuickbooks } from "./product-sync-service";
import {
  asRecord,
  asString,
  resolveQuery,
  type QuickbooksScope,
} from "./qb-helpers";
import {
  createQuickbooksInvoice,
  createQuickbooksPayment,
  createQuickbooksSalesReceipt,
  findQuickbooksCustomers,
  findQuickbooksItems,
  getQuickbooksConfig,
  getQuickbooksInvoice,
  getQuickbooksPayment,
  getQuickbooksSalesReceipt,
  updateQuickbooksInvoice,
  updateQuickbooksPayment,
  updateQuickbooksSalesReceipt,
  voidQuickbooksInvoice,
  type QuickbooksConnectionRef,
} from "./quickbooks";
import { assertSaleMappingsReady } from "./quickbooks-mappings";
import {
  describeMedusaTaxKey,
  getMedusaTaxKey,
  parseQuickbooksTaxCodeMappings,
  resolveQuickbooksTaxCode,
  type QuickbooksTaxCodeMappings,
} from "./tax-mapping";

const ORDER_SYNC_BATCH_SIZE = 100;

const SYNCABLE_ORDER_STATUSES: OrderStatus[] = ["pending", "completed"];

const isSyncableOrderStatus = (status: string | null) =>
  status === "pending" || status === "completed";

const QUICKBOOKS_MAX_TRANSACTION_LINES = 750;

const asNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);

    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  // Medusa returns money and quantity fields as BigNumber instances (or raw
  // big-number payloads) when queried alongside computed totals — unwrap them.
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const candidate = record.numeric_ ?? record.numeric ?? record.value;

    if (candidate !== undefined && candidate !== value) {
      return asNumber(candidate);
    }
  }

  return null;
};

const roundAmount = (value: number) => Math.round(value * 100) / 100;

// Order line quantity lives on the detail relation (order_item); the value on
// the line item itself is only present when the order module decorates it.
const getOrderItemQuantity = (itemRecord: Record<string, unknown>) =>
  asNumber(itemRecord.quantity) ??
  asNumber(asRecord(itemRecord.detail)?.quantity) ??
  1;

const formatQuickbooksDate = (value: Date) => value.toISOString().slice(0, 10);

function buildQuickbooksAddress(address: Record<string, unknown> | null) {
  if (!address) return null;

  return {
    Line1: asString(address.address_1) || "",
    Line2: asString(address.address_2) || "",
    Line3: asString(address.address_3) || "",
    City: asString(address.city) || "",
    CountrySubDivisionCode: asString(address.province) || "",
    PostalCode: asString(address.postal_code) || "",
    Country: asString(address.country_code) || "",
  };
}

type OrderTaxSettings = {
  treatment: "out_of_scope" | "inclusive" | "exclusive" | null;
  /** Fallback code for Medusa taxes without a mapping. */
  taxCodeId: string | null;
  /** Medusa tax key -> QuickBooks tax code, used with exclusive amounts. */
  taxCodeMappings: QuickbooksTaxCodeMappings;
};

function getOrderTaxSettings(
  settings: QuickbooksSettingsType | null,
): OrderTaxSettings {
  const treatment = asString(settings?.quickbooks_order_tax_treatment);

  return {
    treatment:
      treatment === "out_of_scope" ||
      treatment === "inclusive" ||
      treatment === "exclusive"
        ? treatment
        : null,
    taxCodeId: asString(settings?.quickbooks_order_tax_code_id),
    taxCodeMappings: parseQuickbooksTaxCodeMappings(
      settings?.quickbooks_order_tax_code_mappings,
    ),
  };
}

/**
 * QuickBooks tax code for a line, from the tax Medusa charged on it. Only
 * exclusive amounts carry per-line codes: QuickBooks then calculates the tax.
 */
function getLineTaxCodeId(taxLines: unknown, taxSettings: OrderTaxSettings) {
  if (taxSettings.treatment !== "exclusive") {
    return null;
  }

  return resolveQuickbooksTaxCode(
    getMedusaTaxKey(taxLines),
    taxSettings.taxCodeMappings,
    taxSettings.taxCodeId,
  );
}

type OrderShippingGroup = { taxLines: unknown; amount: number };

/**
 * Shipping methods grouped by the tax Medusa charged, so each group becomes
 * one QuickBooks shipping line with its own tax code.
 */
function groupOrderShipping(
  orderRecord: Record<string, unknown> | null,
  taxInclusive = false,
) {
  const summary = asRecord(orderRecord?.summary);
  const shippingTotal = taxInclusive
    ? (asNumber(orderRecord?.shipping_total) ??
      asNumber(summary?.shipping_total) ??
      asNumber(orderRecord?.shipping_subtotal) ??
      0)
    : (asNumber(orderRecord?.shipping_subtotal) ??
      asNumber(summary?.shipping_total) ??
      0);
  const methods = (
    Array.isArray(orderRecord?.shipping_methods)
      ? orderRecord.shipping_methods
      : []
  )
    .map((method) => asRecord(method))
    .filter((method): method is Record<string, unknown> => !!method);

  const groups = new Map<string, OrderShippingGroup>();
  for (const method of methods) {
    const key = getMedusaTaxKey(method.tax_lines);
    const amount = taxInclusive
      ? (asNumber(method.total) ??
        asNumber(method.subtotal) ??
        asNumber(method.amount) ??
        0)
      : (asNumber(method.subtotal) ?? asNumber(method.amount) ?? 0);
    const group = groups.get(key);
    if (group) group.amount += amount;
    else groups.set(key, { taxLines: method.tax_lines, amount });
  }

  if (groups.size <= 1) {
    const [only] = Array.from(groups.values());
    return shippingTotal > 0
      ? [{ taxLines: only?.taxLines ?? [], amount: shippingTotal }]
      : [];
  }

  return Array.from(groups.values()).filter((group) => group.amount > 0);
}

/** Medusa taxes on the order that resolve to no QuickBooks tax code. */
function findUnmappedOrderTaxes(
  orderRecord: Record<string, unknown> | null,
  taxSettings: OrderTaxSettings,
) {
  if (taxSettings.treatment !== "exclusive") {
    return [];
  }

  const items = Array.isArray(orderRecord?.items) ? orderRecord.items : [];
  const taxLineSets = [
    ...items.map((item) => asRecord(item)?.tax_lines),
    ...groupOrderShipping(orderRecord).map((group) => group.taxLines),
  ];

  const unmapped = new Set<string>();
  for (const taxLines of taxLineSets) {
    if (!getLineTaxCodeId(taxLines, taxSettings)) {
      unmapped.add(describeMedusaTaxKey(getMedusaTaxKey(taxLines)));
    }
  }

  return Array.from(unmapped);
}

const TAX_TREATMENT_TO_GLOBAL_TAX_CALCULATION: Record<string, string> = {
  out_of_scope: "NotApplicable",
  inclusive: "TaxInclusive",
  exclusive: "TaxExcluded",
};

type MappedItemRef = {
  id: string;
  name?: string | null;
};

function buildQuickbooksLineItems(
  items: Record<string, unknown>[],
  quickbooksItems: Record<string, unknown>[],
  taxSettings: OrderTaxSettings,
  defaultSalesItem: MappedItemRef | null,
  variantItemIds: Map<string, string>,
) {
  const lineItems: Record<string, unknown>[] = [];
  const taxInclusive = taxSettings.treatment === "inclusive";

  const quickbooksItemsBySku = new Map<string, Record<string, unknown>>();
  const quickbooksItemsById = new Map<string, Record<string, unknown>>();
  for (const qbItem of quickbooksItems) {
    const sku = asString(qbItem.Sku)?.trim();
    if (sku && !quickbooksItemsBySku.has(sku)) {
      quickbooksItemsBySku.set(sku, qbItem);
    }
    const id = asString(qbItem.Id);
    if (id) {
      quickbooksItemsById.set(id, qbItem);
    }
  }

  for (const item of items) {
    const itemRecord = asRecord(item);

    if (!itemRecord) {
      continue;
    }

    const variantId = asString(itemRecord.variant_id);
    const sku =
      asString(itemRecord.variant_sku)?.trim() ||
      asString(itemRecord.sku)?.trim() ||
      null;

    const ledgerItemId = variantId ? variantItemIds.get(variantId) : null;
    const matchedItem = ledgerItemId
      ? (quickbooksItemsById.get(ledgerItemId) ?? null)
      : sku
        ? (quickbooksItemsBySku.get(sku) ?? null)
        : null;
    const itemId =
      ledgerItemId || asString(matchedItem?.Id) || defaultSalesItem?.id || null;
    const itemName =
      asString(matchedItem?.Name) || defaultSalesItem?.name || null;

    if (!itemId) {
      logger.warn(
        `[quickbooks-order-sync] No QuickBooks item found for variant "${variantId}" / SKU "${sku}" and no default sales item is configured.`,
      );
      continue;
    }

    const lineTaxCodeId = getLineTaxCodeId(itemRecord.tax_lines, taxSettings);
    const quantity = getOrderItemQuantity(itemRecord);
    const amount =
      (taxInclusive
        ? asNumber(itemRecord.total)
        : asNumber(itemRecord.subtotal)) ??
      (asNumber(itemRecord.unit_price) ?? 0) * quantity;
    const unitPrice = quantity !== 0 ? amount / quantity : amount;
    const description = (
      itemName ||
      asString(itemRecord.title) ||
      asString(itemRecord.product_title) ||
      "Product"
    ).substring(0, 400);

    lineItems.push({
      Description: description,
      Amount: roundAmount(amount),
      DetailType: "SalesItemLineDetail",
      SalesItemLineDetail: {
        ItemRef: {
          value: itemId,
          ...(itemName ? { name: itemName } : {}),
        },
        Qty: quantity,
        UnitPrice: roundAmount(unitPrice),
        ...(lineTaxCodeId ? { TaxCodeRef: { value: lineTaxCodeId } } : {}),
      },
    });
  }

  return lineItems;
}

export function sumQuickbooksSalesLineAmounts(
  payload: Record<string, unknown>,
) {
  const lines = Array.isArray(payload.Line) ? payload.Line : [];

  return roundAmount(
    lines.reduce((total, line) => {
      const record = asRecord(line);
      if (record?.DetailType !== "SalesItemLineDetail") {
        return total;
      }

      return total + (asNumber(record.Amount) ?? 0);
    }, 0),
  );
}

export function buildQuickbooksTransactionPayload(input: {
  order: Record<string, unknown>;
  quickbooksCustomerId: string | null;
  quickbooksItems: Record<string, unknown>[];
  taxSettings: OrderTaxSettings;
  docNumberPrefix?: string | null;
  shippingItem: MappedItemRef | null;
  discountItem: MappedItemRef | null;
  defaultSalesItem: MappedItemRef | null;
  depositAccountId?: string | null;
  variantItemIds?: Map<string, string>;
}) {
  const orderRecord = asRecord(input.order);

  const items = Array.isArray(orderRecord?.items) ? orderRecord.items : [];
  const summary = asRecord(orderRecord?.summary);
  const taxInclusive = input.taxSettings.treatment === "inclusive";

  const discountTotal =
    asNumber(orderRecord?.discount_total) ??
    asNumber(summary?.discount_total) ??
    0;

  const lineItems = buildQuickbooksLineItems(
    items as Record<string, unknown>[],
    input.quickbooksItems,
    input.taxSettings,
    input.defaultSalesItem,
    input.variantItemIds ?? new Map(),
  );

  for (const shipping of groupOrderShipping(orderRecord, taxInclusive)) {
    if (!input.shippingItem?.id) {
      continue;
    }

    const shippingTaxCodeId = getLineTaxCodeId(
      shipping.taxLines,
      input.taxSettings,
    );

    lineItems.push({
      Description: "Shipping",
      Amount: roundAmount(shipping.amount),
      DetailType: "SalesItemLineDetail",
      SalesItemLineDetail: {
        ItemRef: {
          value: input.shippingItem.id,
          ...(input.shippingItem.name
            ? { name: input.shippingItem.name }
            : {}),
        },
        Qty: 1,
        UnitPrice: roundAmount(shipping.amount),
        ...(shippingTaxCodeId
          ? { TaxCodeRef: { value: shippingTaxCodeId } }
          : {}),
      },
    });
  }

  if (discountTotal > 0 && input.discountItem?.id) {
    lineItems.push({
      Description: input.discountItem.name || "Discount",
      Amount: -roundAmount(discountTotal),
      DetailType: "SalesItemLineDetail",
      SalesItemLineDetail: {
        ItemRef: {
          value: input.discountItem.id,
          ...(input.discountItem.name
            ? { name: input.discountItem.name }
            : {}),
        },
        Qty: 1,
        UnitPrice: -roundAmount(discountTotal),
      },
    });
  }

  const taxTotal =
    asNumber(orderRecord?.tax_total) ?? asNumber(summary?.tax_total) ?? 0;

  if (
    input.taxSettings.treatment === "out_of_scope" &&
    taxTotal > 0 &&
    input.defaultSalesItem?.id
  ) {
    lineItems.push({
      Description: "Tax",
      Amount: roundAmount(taxTotal),
      DetailType: "SalesItemLineDetail",
      SalesItemLineDetail: {
        ItemRef: {
          value: input.defaultSalesItem.id,
          ...(input.defaultSalesItem.name
            ? { name: input.defaultSalesItem.name }
            : {}),
        },
        Qty: 1,
        UnitPrice: roundAmount(taxTotal),
      },
    });
  }

  const payload: Record<string, unknown> = {
    Line: lineItems,
    TxnDate: formatQuickbooksDate(new Date()),
    PrivateNote: `Medusa Order: ${asString(orderRecord?.id) || "unknown"}`,
  };

  const globalTaxCalculation = input.taxSettings.treatment
    ? TAX_TREATMENT_TO_GLOBAL_TAX_CALCULATION[input.taxSettings.treatment]
    : null;

  if (globalTaxCalculation) {
    payload.GlobalTaxCalculation = globalTaxCalculation;
  }

  const displayId = orderRecord?.display_id;
  if (displayId !== undefined && displayId !== null) {
    payload.DocNumber = `${input.docNumberPrefix || ""}${String(displayId)}`;
  }

  if (input.quickbooksCustomerId) {
    payload.CustomerRef = {
      value: input.quickbooksCustomerId,
    };
  }

  if (input.depositAccountId) {
    payload.DepositToAccountRef = {
      value: input.depositAccountId,
    };
  }

  const email = asString(orderRecord?.email);
  if (email) {
    payload.BillEmail = {
      Address: email,
    };
  }

  const billingAddress = asRecord(orderRecord?.billing_address);
  if (billingAddress) {
    payload.BillAddr = buildQuickbooksAddress(billingAddress);
  }

  const shippingAddress = asRecord(orderRecord?.shipping_address);
  if (shippingAddress) {
    payload.ShipAddr = buildQuickbooksAddress(shippingAddress);
  }

  return payload;
}

async function getMedusaOrderById(scope: QuickbooksScope, orderId: string) {
  const query = resolveQuery(scope);

  try {
    const response = await query.graph({
      entity: "order",
      fields: [
        "id",
        "display_id",
        "version",
        "status",
        "payment_status",
        "currency_code",
        "customer_id",
        "email",
        "billing_address.*",
        "shipping_address.*",
        "items.*",
        "items.product_id",
        "items.variant_id",
        // quantity lives on the order detail row (order_item), not the line
        // item — request it via the detail relation explicitly.
        "items.quantity",
        "items.detail.quantity",
        "items.unit_price",
        "items.subtotal",
        "items.total",
        "items.variant_sku",
        "items.title",
        "items.variant_title",
        "items.product_title",
        "items.tax_lines.code",
        "items.tax_lines.rate",
        "shipping_methods.*",
        "shipping_methods.tax_lines.code",
        "shipping_methods.tax_lines.rate",
        "summary.*",
        "payment_collections.id",
        "payment_collections.payments.id",
        "payment_collections.payments.amount",
        "payment_collections.payments.captured_at",
        "payment_collections.payments.captures.amount",
        "item_subtotal",
        "shipping_subtotal",
        "shipping_total",
        "subtotal",
        "discount_total",
        "tax_total",
        "total",
        "created_at",
        "updated_at",
      ],
      filters: {
        id: [orderId],
      },
    });

    return asRecord(response.data?.[0]);
  } catch (error) {
    logger.error(
      `[quickbooks-order-sync] failed to fetch order ${JSON.stringify({
        orderId,
        error: error instanceof Error ? error.message : error,
      })}`,
    );
    return null;
  }
}

async function findQuickbooksCustomerByEmail(
  scope: QuickbooksScope,
  email: string,
): Promise<string | null> {
  const { config, connection } = await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return null;
  }

  try {
    const customers = await findQuickbooksCustomers(connection, config, {
      PrimaryEmailAddr: email,
    });

    if (customers.length > 0 && customers[0].Id) {
      return asString(customers[0].Id);
    }
  } catch (error) {
    logger.error(
      `[quickbooks-order-sync] failed to find customer ${JSON.stringify({
        email,
        error: error instanceof Error ? error.message : error,
      })}`,
    );
  }

  return null;
}

async function getQuickbooksCustomerIdByMedusaCustomerId(
  scope: QuickbooksScope,
  medusaCustomerId: string,
): Promise<string | null> {
  const quickbooksService: QuickbooksModuleService =
    scope.resolve(QUICKBOOKS_MODULE);
  const customerLink =
    await quickbooksService.getCustomerLinkByMedusaCustomerId(medusaCustomerId);

  if (customerLink?.quickbooks_customer_id) {
    return customerLink.quickbooks_customer_id;
  }

  return null;
}

function computeOrderHash(
  order: Record<string, unknown>,
  taxSettings: OrderTaxSettings,
): string {
  const orderRecord = asRecord(order);
  const items = Array.isArray(orderRecord?.items) ? orderRecord.items : [];
  const summary = asRecord(orderRecord?.summary);

  const hashData = {
    id: orderRecord?.id,
    display_id: orderRecord?.display_id,
    version: orderRecord?.version,
    status: orderRecord?.status,
    payment_status: orderRecord?.payment_status,
    items: items.map((item) => ({
      id: asString(asRecord(item)?.id),
      quantity: getOrderItemQuantity(asRecord(item) || {}),
      unit_price: asRecord(item)?.unit_price,
      subtotal: asRecord(item)?.subtotal,
      tax: getMedusaTaxKey(asRecord(item)?.tax_lines),
    })),
    shipping: groupOrderShipping(
      orderRecord,
      taxSettings.treatment === "inclusive",
    ).map((group) => ({
      tax: getMedusaTaxKey(group.taxLines),
      amount: group.amount,
    })),
    tax_total: orderRecord?.tax_total,
    // Re-sync when the tax mapping used for this order changes.
    tax_settings: {
      treatment: taxSettings.treatment,
      default_code: taxSettings.taxCodeId,
      mappings: Object.fromEntries(
        Object.entries(taxSettings.taxCodeMappings)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, mapping]) => [key, mapping.id]),
      ),
    },
    summary: {
      total: summary?.total,
      subtotal: summary?.subtotal,
      shipping_total: summary?.shipping_total,
      discount_total: summary?.discount_total,
    },
    payments: (Array.isArray(orderRecord?.payment_collections)
      ? orderRecord.payment_collections
      : []
    ).map((collection) => {
      const collectionRecord = asRecord(collection);
      const payments = Array.isArray(collectionRecord?.payments)
        ? collectionRecord.payments
        : [];

      return payments.map((payment) => {
        const paymentRecord = asRecord(payment);
        const captures = Array.isArray(paymentRecord?.captures)
          ? paymentRecord.captures
          : [];

        return {
          id: paymentRecord?.id,
          amount: paymentRecord?.amount,
          captured_at: paymentRecord?.captured_at,
          captures: captures.map((capture) => asRecord(capture)?.amount),
        };
      });
    }),
  };

  return JSON.stringify(hashData);
}

function getCapturedPaymentAmount(order: Record<string, unknown>) {
  const orderRecord = asRecord(order);
  const collections = Array.isArray(orderRecord?.payment_collections)
    ? orderRecord.payment_collections
    : [];

  return roundAmount(
    collections.reduce((collectionTotal, collection) => {
      const collectionRecord = asRecord(collection);
      const payments = Array.isArray(collectionRecord?.payments)
        ? collectionRecord.payments
        : [];

      return (
        collectionTotal +
        payments.reduce((paymentTotal, payment) => {
          const paymentRecord = asRecord(payment);
          const captures = Array.isArray(paymentRecord?.captures)
            ? paymentRecord.captures
            : [];

          if (captures.length > 0) {
            return (
              paymentTotal +
              captures.reduce(
                (captureTotal, capture) =>
                  captureTotal + (asNumber(asRecord(capture)?.amount) ?? 0),
                0,
              )
            );
          }

          return paymentTotal +
            (paymentRecord?.captured_at
              ? (asNumber(paymentRecord.amount) ?? 0)
              : 0);
        }, 0)
      );
    }, 0),
  );
}

const PAYMENT_REF_NUM_MAX = 21;

function buildPaymentRefNum(
  order: Record<string, unknown>,
  docNumberPrefix?: string | null,
) {
  const orderRecord = asRecord(order);
  const displayId = orderRecord?.display_id;

  if (displayId !== undefined && displayId !== null) {
    return `${docNumberPrefix || ""}${String(displayId)}`.slice(
      0,
      PAYMENT_REF_NUM_MAX,
    );
  }

  const orderId = asString(orderRecord?.id) || "unknown";
  return orderId.slice(0, PAYMENT_REF_NUM_MAX);
}

async function syncQuickbooksPaymentForOrder(input: {
  connection: QuickbooksConnectionRef;
  config: ReturnType<typeof getQuickbooksConfig>;
  order: Record<string, unknown>;
  quickbooksCustomerId: string;
  quickbooksInvoiceId: string;
  existingPaymentId: string | null;
  undepositedFundsAccountId?: string | null;
  docNumberPrefix?: string | null;
}) {
  const amount = getCapturedPaymentAmount(input.order);

  if (amount <= 0) {
    return null;
  }

  const orderId = asString(input.order.id) || "unknown";
  const paymentRefNum = buildPaymentRefNum(input.order, input.docNumberPrefix);
  const payload: Record<string, unknown> = {
    TotalAmt: amount,
    CustomerRef: { value: input.quickbooksCustomerId },
    PaymentRefNum: paymentRefNum,
    Line: [
      {
        Amount: amount,
        LinkedTxn: [
          {
            TxnId: input.quickbooksInvoiceId,
            TxnType: "Invoice",
          },
        ],
      },
    ],
    TxnDate: formatQuickbooksDate(new Date()),
    PrivateNote: `Medusa Order: ${orderId}`,
  };

  if (input.undepositedFundsAccountId) {
    payload.DepositToAccountRef = {
      value: input.undepositedFundsAccountId,
    };
  }

  let payment: Record<string, unknown> | null = null;

  if (input.existingPaymentId) {
    const existingPayment = await getQuickbooksPayment(
      input.connection,
      input.config,
      input.existingPaymentId,
    );

    if (existingPayment?.Id) {
      payment = await updateQuickbooksPayment(input.connection, input.config, {
        ...payload,
        Id: existingPayment.Id,
        SyncToken: existingPayment.SyncToken,
        sparse: true,
      });
    }
  }

  if (!payment) {
    payment = await createQuickbooksPayment(
      input.connection,
      input.config,
      payload,
    );
  }

  if (!payment?.Id) {
    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      "QuickBooks did not return a persisted payment.",
    );
  }

  return {
    quickbooks_payment_id: asString(payment.Id),
    quickbooks_payment_sync_token: asString(payment.SyncToken),
    quickbooks_payment_amount: amount,
    quickbooks_payment_ref_num: paymentRefNum,
  };
}

async function upsertQuickbooksInvoiceForOrder(input: {
  connection: QuickbooksConnectionRef;
  config: ReturnType<typeof getQuickbooksConfig>;
  payload: Record<string, unknown>;
  existingInvoiceId: string | null;
}) {
  if (input.existingInvoiceId) {
    const existing = await getQuickbooksInvoice(
      input.connection,
      input.config,
      input.existingInvoiceId,
    );

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await updateQuickbooksInvoice(input.connection, input.config, {
        ...input.payload,
        Id: existing.Id,
        SyncToken: existing.SyncToken,
        sparse: true,
      });
    }
  }

  return await createQuickbooksInvoice(
    input.connection,
    input.config,
    input.payload,
  );
}

async function upsertQuickbooksSalesReceiptForOrder(input: {
  connection: QuickbooksConnectionRef;
  config: ReturnType<typeof getQuickbooksConfig>;
  payload: Record<string, unknown>;
  existingSalesReceiptId: string | null;
}) {
  if (input.existingSalesReceiptId) {
    const existing = await getQuickbooksSalesReceipt(
      input.connection,
      input.config,
      input.existingSalesReceiptId,
    );

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await updateQuickbooksSalesReceipt(
        input.connection,
        input.config,
        {
          ...input.payload,
          Id: existing.Id,
          SyncToken: existing.SyncToken,
          sparse: true,
        },
      );
    }
  }

  return await createQuickbooksSalesReceipt(
    input.connection,
    input.config,
    input.payload,
  );
}

export async function syncMedusaOrderToQuickbooks(
  scope: QuickbooksScope,
  medusaOrderId: string,
  options?: { force?: boolean },
) {
  const force = options?.force === true;
  const { config, connection, settings, quickbooksService } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return {
      skipped: true,
      reason: "QuickBooks link not found or not connected.",
      review_status: "error" as const,
    };
  }

  const mappingReadiness = assertSaleMappingsReady(settings);
  if (!mappingReadiness.ok) {
    return {
      skipped: true,
      reason: `Required QuickBooks mappings are missing: ${mappingReadiness.missingMappings.join(", ")}.`,
      review_status: "needs_mapping" as const,
    };
  }

  const order = await getMedusaOrderById(scope, medusaOrderId);

  if (!order) {
    return { skipped: true, reason: "Order not found in Medusa." };
  }

  const orderRecord = asRecord(order);
  const status = asString(orderRecord?.status);

  if (!isSyncableOrderStatus(status)) {
    return {
      skipped: true,
      reason: `Order status is "${status}", only placed (pending) and completed orders are synced.`,
    };
  }

  if (settings?.import_start_date) {
    const importStart = new Date(settings.import_start_date);
    const createdAt = orderRecord?.created_at
      ? new Date(String(orderRecord.created_at))
      : null;

    if (
      !Number.isNaN(importStart.getTime()) &&
      createdAt &&
      !Number.isNaN(createdAt.getTime()) &&
      createdAt < importStart
    ) {
      return {
        skipped: true,
        reason: `Order is before the import start date (${importStart.toISOString().slice(0, 10)}).`,
        review_status: "excluded" as const,
      };
    }
  }

  const existingLink =
    await quickbooksService.getOrderLinkByMedusaOrderId(medusaOrderId);

  const taxSettings = getOrderTaxSettings(settings);
  const orderHash = computeOrderHash(order, taxSettings);

  if (
    existingLink?.last_synced_hash === orderHash &&
    (existingLink?.quickbooks_invoice_id ||
      existingLink?.quickbooks_sales_receipt_id)
  ) {
    return {
      skipped: true,
      reason: "Order has not changed since last sync.",
    };
  }

  // Fetch only the QuickBooks items matching this order's SKUs — orders can
  // carry 1000+ lines and pulling the full catalog per order would burn the
  // API throttle.
  const orderItems = Array.isArray(orderRecord?.items)
    ? (orderRecord.items as Record<string, unknown>[])
    : [];

  const variantIds = orderItems
    .map((item) => asString(asRecord(item)?.variant_id))
    .filter((id): id is string => !!id);

  const variantItemIds =
    await quickbooksService.listVariantQuickbooksItemIds(variantIds);

  const orderSkus = [
    ...new Set(
      orderItems
        .map((item) => {
          const itemRecord = asRecord(item);
          const variantId = asString(itemRecord?.variant_id);
          if (variantId && variantItemIds.has(variantId)) {
            return null;
          }

          return (
            asString(itemRecord?.variant_sku)?.trim() ||
            asString(itemRecord?.sku)?.trim()
          );
        })
        .filter((sku): sku is string => !!sku),
    ),
  ];

  let quickbooksItems: Record<string, unknown>[] = [];

  try {
    const SKU_QUERY_CHUNK = 40;

    for (let i = 0; i < orderSkus.length; i += SKU_QUERY_CHUNK) {
      const chunk = orderSkus.slice(i, i + SKU_QUERY_CHUNK);
      const found = await findQuickbooksItems(connection, config, {
        Sku: chunk,
      });
      quickbooksItems.push(...found);
    }
  } catch (error) {
    logger.error(
      `[quickbooks-order-sync] failed to fetch QuickBooks items ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const knownSkus = new Set(
    quickbooksItems
      .map((item) => asString(item.Sku)?.trim())
      .filter((sku): sku is string => !!sku),
  );
  const missingProductIds = new Set<string>();

  for (const item of orderItems) {
    const itemRecord = asRecord(item);
    const variantId = asString(itemRecord?.variant_id);
    if (variantId && variantItemIds.has(variantId)) {
      continue;
    }

    const sku =
      asString(itemRecord?.variant_sku)?.trim() ||
      asString(itemRecord?.sku)?.trim();
    const productId = asString(itemRecord?.product_id);

    if (sku && productId && !knownSkus.has(sku)) {
      missingProductIds.add(productId);
    }
  }

  if (missingProductIds.size) {
    logger.debug(
      `[quickbooks-order-sync] creating missing QuickBooks items ${JSON.stringify(
        {
          medusa_order_id: medusaOrderId,
          product_ids: [...missingProductIds],
        },
      )}`,
    );

    for (const productId of missingProductIds) {
      try {
        const result = await syncMedusaProductToQuickbooks(scope, productId);
        const results = Array.isArray(result.results)
          ? (result.results as Record<string, unknown>[])
          : [];

        for (const variantResult of results) {
          const createdSku = asString(variantResult.sku)?.trim();
          const createdItemId = asString(variantResult.quickbooks_item_id);

          if (!variantResult.skipped && createdSku && createdItemId) {
            quickbooksItems.push({ Id: createdItemId, Sku: createdSku });
            knownSkus.add(createdSku);
          }
        }
      } catch (error) {
        logger.error(
          `[quickbooks-order-sync] failed to create missing QuickBooks item ${JSON.stringify(
            {
              medusa_product_id: productId,
              error: error instanceof Error ? error.message : error,
            },
          )}`,
        );
      }
    }
  }

  const customerId = asString(orderRecord?.customer_id);
  let quickbooksCustomerId: string | null = null;

  // Guest checkouts have a customer id too. Use that customer's QuickBooks
  // record, registered or guest. The default customer is only the fallback
  // when the order has no customer or that customer cannot be matched.
  if (customerId) {
    quickbooksCustomerId = await getQuickbooksCustomerIdByMedusaCustomerId(
      scope,
      customerId,
    );

    if (!quickbooksCustomerId) {
      try {
        const customerResult = await syncMedusaCustomerToQuickbooks(
          scope,
          customerId,
        );

        if (!customerResult.skipped) {
          quickbooksCustomerId = asString(
            customerResult.quickbooks_customer_id,
          );
        }
      } catch (error) {
        logger.error(
          `[quickbooks-order-sync] failed to sync customer before order ${JSON.stringify(
            {
              medusa_order_id: medusaOrderId,
              medusa_customer_id: customerId,
              error: extractQuickbooksErrorMessage(error),
            },
          )}`,
        );
      }
    }

    const email = asString(orderRecord?.email);

    if (!quickbooksCustomerId && email) {
      quickbooksCustomerId = await findQuickbooksCustomerByEmail(scope, email);
    }
  }

  if (!quickbooksCustomerId) {
    quickbooksCustomerId = asString(settings?.default_customer_id);
  }

  if (!quickbooksCustomerId) {
    return {
      skipped: true,
      reason:
        "Cannot sync order because no QuickBooks customer could be resolved and no default customer is configured.",
      review_status: "needs_mapping" as const,
    };
  }

  const unmappedTaxes = findUnmappedOrderTaxes(orderRecord, taxSettings);
  if (unmappedTaxes.length) {
    return {
      skipped: true,
      reason: `No QuickBooks tax code is mapped for: ${unmappedTaxes.join(", ")}. Map it in QuickBooks settings (or set a default sales tax code) and try again.`,
      review_status: "needs_mapping" as const,
    };
  }

  const defaultSalesItemId = asString(settings?.default_sales_item_id);
  const shippingItemId = asString(settings?.shipping_item_id);
  const discountItemId = asString(settings?.discount_item_id);
  const clearingAccountId = asString(settings?.clearing_account_id);
  const undepositedFundsAccountId = asString(
    settings?.undeposited_funds_account_id,
  );

  const docNumberPrefix = asString(
    settings?.quickbooks_order_doc_number_prefix,
  );

  const payload = buildQuickbooksTransactionPayload({
    order,
    quickbooksCustomerId,
    quickbooksItems,
    taxSettings,
    docNumberPrefix,
    shippingItem: shippingItemId
      ? {
          id: shippingItemId,
          name: asString(settings?.shipping_item_name),
        }
      : null,
    discountItem: discountItemId
      ? {
          id: discountItemId,
          name: asString(settings?.discount_item_name),
        }
      : null,
    defaultSalesItem: defaultSalesItemId
      ? {
          id: defaultSalesItemId,
          name: asString(settings?.default_sales_item_name),
        }
      : null,
    variantItemIds,
  });

  // QuickBooks rejects taxable transactions with more than 750 lines — fail
  // fast with a clear reason instead of a cryptic API error.
  const lineCount = Array.isArray(payload.Line) ? payload.Line.length : 0;

  if (lineCount > QUICKBOOKS_MAX_TRANSACTION_LINES) {
    logger.error(
      `[quickbooks-order-sync] order exceeds QuickBooks line limit ${JSON.stringify(
        {
          medusa_order_id: medusaOrderId,
          display_id: orderRecord?.display_id,
          lines: lineCount,
          limit: QUICKBOOKS_MAX_TRANSACTION_LINES,
        },
      )}`,
    );

    return {
      skipped: true,
      reason: `Order has ${lineCount} lines; QuickBooks allows at most ${QUICKBOOKS_MAX_TRANSACTION_LINES} lines per transaction.`,
      review_status: "error" as const,
    };
  }

  const orderTotal =
    asNumber(orderRecord?.total) ??
    asNumber(asRecord(orderRecord?.summary)?.total) ??
    0;
  const capturedPaymentAmount = getCapturedPaymentAmount(order);
  const fullyCaptured =
    orderTotal <= 0 || capturedPaymentAmount + 0.005 >= orderTotal;
  // Stay on invoice once created; otherwise unpaid/partial → Invoice,
  // fully captured (and no prior invoice) → Sales Receipt.
  const useInvoice =
    !!existingLink?.quickbooks_invoice_id ||
    (!existingLink?.quickbooks_sales_receipt_id && !fullyCaptured);

  const autoPost = settings?.auto_post !== false;
  if (!force && !autoPost) {
    return {
      skipped: true,
      reason: "Ready to confirm. Auto-post is off.",
      review_status: "ready_to_confirm" as const,
      payload,
      sync_type: useInvoice ? "invoice" : "sales_receipt",
      medusa_order_id: medusaOrderId,
    };
  }

  try {
    if (useInvoice) {
      const invoice = await upsertQuickbooksInvoiceForOrder({
        connection,
        config,
        payload,
        existingInvoiceId: existingLink?.quickbooks_invoice_id || null,
      });

      if (!invoice?.Id) {
        return {
          skipped: true,
          reason: "QuickBooks did not return a persisted invoice.",
        };
      }

      const paymentMetadata = await syncQuickbooksPaymentForOrder({
        connection,
        config,
        order,
        quickbooksCustomerId,
        quickbooksInvoiceId: String(invoice.Id),
        existingPaymentId: asString(
          asRecord(existingLink?.metadata)?.quickbooks_payment_id,
        ),
        undepositedFundsAccountId,
        docNumberPrefix,
      });

      await quickbooksService.upsertOrderLink({
        medusa_order_id: medusaOrderId,
        quickbooks_invoice_id: asString(invoice.Id),
        sync_type: "invoice",
        last_synced_hash: orderHash,
        last_synced_at: new Date(),
        metadata: {
          ...(asRecord(existingLink?.metadata) || {}),
          ...(paymentMetadata || {}),
        },
      });

      logger.debug(
        `[quickbooks-order-sync] order synced as invoice ${JSON.stringify({
          medusa_order_id: medusaOrderId,
          display_id: orderRecord?.display_id,
          quickbooks_invoice_id: invoice.Id,
          action: existingLink?.quickbooks_invoice_id ? "updated" : "created",
        })}`,
      );

      return {
        skipped: false,
        medusa_order_id: medusaOrderId,
        quickbooks_id: asString(invoice.Id),
        quickbooks_invoice_id: asString(invoice.Id),
        doc_number: asString(invoice.DocNumber),
        txn_date: invoice.TxnDate,
        sync_type: "invoice",
        direction: "medusa_to_quickbooks",
        review_status: "posted" as const,
      };
    }

    const salesReceiptPayload = {
      ...payload,
      ...(clearingAccountId
        ? { DepositToAccountRef: { value: clearingAccountId } }
        : {}),
    };

    const salesReceipt = await upsertQuickbooksSalesReceiptForOrder({
      connection,
      config,
      payload: salesReceiptPayload,
      existingSalesReceiptId: existingLink?.quickbooks_sales_receipt_id || null,
    });

    if (!salesReceipt?.Id) {
      return {
        skipped: true,
        reason: "QuickBooks did not return a persisted sales receipt.",
      };
    }

    await quickbooksService.upsertOrderLink({
      medusa_order_id: medusaOrderId,
      quickbooks_sales_receipt_id: asString(salesReceipt.Id),
      sync_type: "sales_receipt",
      last_synced_hash: orderHash,
      last_synced_at: new Date(),
    });

    logger.debug(
      `[quickbooks-order-sync] order synced as sales receipt ${JSON.stringify({
        medusa_order_id: medusaOrderId,
        display_id: orderRecord?.display_id,
        quickbooks_sales_receipt_id: salesReceipt.Id,
        action: existingLink?.quickbooks_sales_receipt_id
          ? "updated"
          : "created",
      })}`,
    );

    return {
      skipped: false,
      medusa_order_id: medusaOrderId,
      quickbooks_id: asString(salesReceipt.Id),
      quickbooks_sales_receipt_id: asString(salesReceipt.Id),
      doc_number: asString(salesReceipt.DocNumber),
      txn_date: salesReceipt.TxnDate,
      sync_type: "sales_receipt",
      direction: "medusa_to_quickbooks",
      review_status: "posted" as const,
    };
  } catch (error) {
    const errorMessage = extractQuickbooksErrorMessage(error);
    logger.error(
      `[quickbooks-order-sync] failed to sync order ${JSON.stringify({
        medusa_order_id: medusaOrderId,
        error: errorMessage,
      })}`,
    );

    return {
      skipped: true,
      reason: `Failed to sync order: ${errorMessage}`,
      review_status: "error" as const,
    };
  }
}

export async function syncMedusaOrdersToQuickbooks(
  scope: QuickbooksScope,
  medusaOrderIds: string[],
) {
  const uniqueIds = [...new Set(medusaOrderIds.filter(Boolean))];
  const results: Record<string, unknown>[] = [];
  let synced = 0;
  let skipped = 0;

  for (const orderId of uniqueIds) {
    const result = await syncMedusaOrderToQuickbooks(scope, orderId);

    results.push(result);

    if (result.skipped) {
      skipped += 1;
    } else {
      synced += 1;
    }
  }

  logger.info(
    `[quickbooks-order-sync] bulk sync summary ${JSON.stringify({
      count: uniqueIds.length,
      synced,
      skipped,
    })}`,
  );

  return {
    count: uniqueIds.length,
    synced,
    skipped,
    results,
    direction: "medusa_to_quickbooks",
  };
}

async function listAllSyncableMedusaOrderIds(scope: QuickbooksScope) {
  const query = resolveQuery(scope);
  const orderIds: string[] = [];
  let skip = 0;

  while (true) {
    const { data } = await query.graph({
      entity: "order",
      fields: ["id", "status"],
      filters: {
        status: SYNCABLE_ORDER_STATUSES,
      },
      pagination: {
        skip,
        take: ORDER_SYNC_BATCH_SIZE,
        order: { created_at: "DESC" },
      },
    });

    const orders = data ?? [];

    for (const order of orders) {
      const orderId = asString(asRecord(order)?.id);

      if (orderId) {
        orderIds.push(orderId);
      }
    }

    if (orders.length < ORDER_SYNC_BATCH_SIZE) {
      break;
    }

    skip += orders.length;
  }

  return orderIds;
}

export async function syncAllMedusaOrdersToQuickbooks(scope: QuickbooksScope) {
  const medusaOrderIds = await listAllSyncableMedusaOrderIds(scope);

  if (medusaOrderIds.length === 0) {
    return {
      count: 0,
      synced: 0,
      skipped: 0,
      results: [],
      message: "No placed or completed orders found to sync.",
    };
  }

  return await syncMedusaOrdersToQuickbooks(scope, medusaOrderIds);
}

export async function resolveOrderIdFromPayment(
  scope: QuickbooksScope,
  paymentId: string,
) {
  const query = resolveQuery(scope);

  try {
    const { data } = await query.graph({
      entity: "payment",
      fields: ["id", "payment_collection_id", "payment_collection.order.id"],
      filters: { id: paymentId },
    });

    const payment = asRecord(data?.[0]);
    const collection = asRecord(payment?.payment_collection);
    const order = asRecord(collection?.order);
    const orderId = asString(order?.id);

    if (orderId) {
      return orderId;
    }
  } catch (error) {
    logger.error(
      `[quickbooks-order-sync] failed to resolve order from payment ${JSON.stringify(
        {
          paymentId,
          error: error instanceof Error ? error.message : error,
        },
      )}`,
    );
  }

  try {
    const { data: payments } = await query.graph({
      entity: "payment",
      fields: ["id", "payment_collection_id"],
      filters: { id: paymentId },
    });
    const paymentCollectionId = asString(
      asRecord(payments?.[0])?.payment_collection_id,
    );

    if (!paymentCollectionId) {
      return null;
    }

    const { data: links } = await query.graph({
      entity: "order_payment_collection",
      fields: ["order.id"],
      filters: { payment_collection_id: paymentCollectionId },
    });

    return asString(asRecord(asRecord(links?.[0])?.order)?.id);
  } catch (error) {
    logger.error(
      `[quickbooks-order-sync] failed order_payment_collection lookup ${JSON.stringify(
        {
          paymentId,
          error: error instanceof Error ? error.message : error,
        },
      )}`,
    );
    return null;
  }
}

export async function voidUnpaidQuickbooksInvoiceForCanceledOrder(
  scope: QuickbooksScope,
  medusaOrderId: string,
) {
  const { config, connection, quickbooksService } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return {
      skipped: true,
      reason: "QuickBooks link not found or not connected.",
    };
  }

  const existingLink =
    await quickbooksService.getOrderLinkByMedusaOrderId(medusaOrderId);

  const invoiceId = existingLink?.quickbooks_invoice_id;
  if (!invoiceId) {
    return {
      skipped: true,
      reason: "No QuickBooks invoice linked to this order.",
    };
  }

  if (existingLink?.quickbooks_sales_receipt_id) {
    return {
      skipped: true,
      reason: "Order already has a sales receipt; invoice void does not apply.",
    };
  }

  try {
    const invoice = await getQuickbooksInvoice(connection, config, invoiceId);

    if (!invoice?.Id || invoice.SyncToken === undefined) {
      return {
        skipped: true,
        reason: "QuickBooks invoice could not be loaded for void.",
      };
    }

    const balance = asNumber(invoice.Balance) ?? 0;
    if (balance <= 0) {
      return {
        skipped: true,
        reason: "Invoice balance is already zero; not voiding a paid invoice.",
      };
    }

    const voided = await voidQuickbooksInvoice(connection, config, {
      Id: String(invoice.Id),
      SyncToken: invoice.SyncToken as string | number,
    });

    await quickbooksService.upsertOrderLink({
      medusa_order_id: medusaOrderId,
      quickbooks_invoice_id: invoiceId,
      sync_type: "invoice",
      last_synced_at: new Date(),
      metadata: {
        ...(asRecord(existingLink?.metadata) || {}),
        voided_at: new Date().toISOString(),
        voided_invoice_id: invoiceId,
      },
    });

    logger.debug(
      `[quickbooks-order-sync] voided unpaid invoice on cancel ${JSON.stringify({
        medusa_order_id: medusaOrderId,
        quickbooks_invoice_id: invoiceId,
      })}`,
    );

    return {
      skipped: false,
      medusa_order_id: medusaOrderId,
      quickbooks_invoice_id: invoiceId,
      voided: true,
      sync_token: asString(asRecord(voided)?.SyncToken),
    };
  } catch (error) {
    const errorMessage = extractQuickbooksErrorMessage(error);
    logger.error(
      `[quickbooks-order-sync] failed to void invoice on cancel ${JSON.stringify({
        medusa_order_id: medusaOrderId,
        quickbooks_invoice_id: invoiceId,
        error: errorMessage,
      })}`,
    );

    return {
      skipped: true,
      reason: `Failed to void invoice: ${errorMessage}`,
    };
  }
}
