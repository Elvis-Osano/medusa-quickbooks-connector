import { logger } from "@medusajs/framework/logger";

import { getReadyQuickbooksConnection } from "./connection";
import { extractQuickbooksErrorMessage } from "./customer-sync-service";
import {
    resolveOrderIdFromPayment,
} from "./order-sync-service";
import {
    asRecord,
    asString,
    resolveQuery,
    type QuickbooksScope,
} from "./qb-helpers";
import {
    createQuickbooksCreditMemo,
    createQuickbooksRefundReceipt,
} from "./quickbooks";
import { assertSaleMappingsReady } from "./quickbooks-mappings";

const DOC_NUMBER_MAX = 21;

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

const formatQuickbooksDate = (value: Date) => value.toISOString().slice(0, 10);

export function buildRefundDocNumber(input: {
  prefix?: string | null;
  displayId?: string | number | null;
  refundId: string;
}) {
  const prefix = input.prefix || "";
  const display =
    input.displayId !== undefined && input.displayId !== null
      ? String(input.displayId)
      : "";
  const stub = input.refundId.replace(/[^a-zA-Z0-9]/g, "").slice(-8);
  const base = `${prefix}${display}R${stub}`;
  return base.slice(0, DOC_NUMBER_MAX);
}

export function buildRefundLinePayload(input: {
  amount: number;
  itemId: string;
  itemName?: string | null;
  description?: string | null;
}) {
  const amount = roundAmount(input.amount);

  return {
    Description: (input.description || "Refund").substring(0, 400),
    Amount: amount,
    DetailType: "SalesItemLineDetail",
    SalesItemLineDetail: {
      ItemRef: {
        value: input.itemId,
        ...(input.itemName ? { name: input.itemName } : {}),
      },
      Qty: 1,
      UnitPrice: amount,
    },
  };
}

async function getPaymentRefunds(scope: QuickbooksScope, paymentId: string) {
  const query = resolveQuery(scope);
  const { data } = await query.graph({
    entity: "payment",
    fields: [
      "id",
      "amount",
      "captured_at",
      "payment_collection_id",
      "refunds.id",
      "refunds.amount",
      "refunds.created_at",
      "refunds.note",
      "refunds.idempotency_key",
    ],
    filters: { id: paymentId },
  });

  const payment = asRecord(data?.[0]);
  if (!payment) {
    return null;
  }

  const refunds = (
    Array.isArray(payment.refunds) ? payment.refunds : []
  )
    .map((refund) => asRecord(refund))
    .filter((refund): refund is Record<string, unknown> => !!refund);

  return { payment, refunds };
}

async function getOrderDisplayId(scope: QuickbooksScope, orderId: string) {
  const query = resolveQuery(scope);
  const { data } = await query.graph({
    entity: "order",
    fields: ["id", "display_id", "total", "created_at"],
    filters: { id: orderId },
  });

  return asRecord(data?.[0]);
}

export async function syncMedusaRefundToQuickbooks(
  scope: QuickbooksScope,
  medusaRefundId: string,
  paymentIdHint?: string | null,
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

  const existingLink =
    await quickbooksService.getRefundLinkByMedusaRefundId(medusaRefundId);

  if (existingLink?.quickbooks_id) {
    return {
      skipped: true,
      reason: "Refund already linked to a QuickBooks document.",
      medusa_refund_id: medusaRefundId,
      quickbooks_id: existingLink.quickbooks_id,
      sync_type: existingLink.sync_type,
    };
  }

  const query = resolveQuery(scope);
  let paymentId = paymentIdHint || null;
  let refundRecord: Record<string, unknown> | null = null;

  if (!paymentId) {
    const { data } = await query.graph({
      entity: "refund",
      fields: [
        "id",
        "amount",
        "created_at",
        "note",
        "idempotency_key",
        "payment.id",
      ],
      filters: { id: medusaRefundId },
    });

    refundRecord = asRecord(data?.[0]);
    paymentId = asString(asRecord(refundRecord?.payment)?.id);
  }

  if (!paymentId) {
    return {
      skipped: true,
      reason: "Refund is not linked to a payment.",
      medusa_refund_id: medusaRefundId,
    };
  }

  const paymentBundle = await getPaymentRefunds(scope, paymentId);
  if (!paymentBundle) {
    return {
      skipped: true,
      reason: "Payment not found for refund.",
      medusa_refund_id: medusaRefundId,
    };
  }

  if (!refundRecord) {
    refundRecord =
      paymentBundle.refunds.find(
        (refund) => asString(refund.id) === medusaRefundId,
      ) || null;
  }

  if (!refundRecord) {
    return {
      skipped: true,
      reason: "Refund not found on payment.",
      medusa_refund_id: medusaRefundId,
    };
  }

  const refundAmount = asNumber(refundRecord.amount);
  if (refundAmount == null || refundAmount <= 0) {
    return {
      skipped: true,
      reason: "Refund amount must be greater than zero.",
      medusa_refund_id: medusaRefundId,
    };
  }

  const orderId = await resolveOrderIdFromPayment(scope, paymentId);
  if (!orderId) {
    return {
      skipped: true,
      reason: "Cannot post refund without a linked Medusa order.",
      medusa_refund_id: medusaRefundId,
    };
  }

  const orderLink =
    await quickbooksService.getOrderLinkByMedusaOrderId(orderId);

  const salesReceiptId = orderLink?.quickbooks_sales_receipt_id || null;
  const invoiceId = orderLink?.quickbooks_invoice_id || null;

  if (!salesReceiptId && !invoiceId) {
    return {
      skipped: true,
      reason:
        "Cannot post refund as a new sale: the order has no QuickBooks Sales Receipt or Invoice.",
      medusa_refund_id: medusaRefundId,
      medusa_order_id: orderId,
    };
  }

  const order = await getOrderDisplayId(scope, orderId);
  const orderTotal = asNumber(order?.total) ?? 0;
  const isPartial =
    orderTotal > 0 && refundAmount + 0.005 < orderTotal;

  const defaultSalesItemId = asString(settings?.default_sales_item_id);
  if (!defaultSalesItemId) {
    return {
      skipped: true,
      reason: "Default sales item is required to post refund lines.",
      review_status: "needs_mapping" as const,
    };
  }

  const refundsAccountId = asString(settings?.refunds_account_id);
  const docNumberPrefix = asString(settings?.quickbooks_order_doc_number_prefix);
  const docNumber = buildRefundDocNumber({
    prefix: docNumberPrefix,
    displayId: order?.display_id as string | number | null,
    refundId: medusaRefundId,
  });

  let quickbooksCustomerId: string | null = null;

  const orderCustomer = await query.graph({
    entity: "order",
    fields: ["id", "customer_id"],
    filters: { id: orderId },
  });
  const medusaCustomerId = asString(
    asRecord(orderCustomer.data?.[0])?.customer_id,
  );
  if (medusaCustomerId) {
    const customerLink =
      await quickbooksService.getCustomerLinkByMedusaCustomerId(
        medusaCustomerId,
      );
    quickbooksCustomerId = customerLink?.quickbooks_customer_id || null;
  }

  if (!quickbooksCustomerId) {
    quickbooksCustomerId = asString(settings?.default_customer_id);
  }

  if (!quickbooksCustomerId) {
    return {
      skipped: true,
      reason:
        "Cannot sync refund because no QuickBooks customer could be resolved.",
      medusa_refund_id: medusaRefundId,
      review_status: "needs_mapping" as const,
    };
  }

  const line = buildRefundLinePayload({
    amount: refundAmount,
    itemId: defaultSalesItemId,
    itemName: asString(settings?.default_sales_item_name),
    description: isPartial
      ? `Partial refund ${medusaRefundId}`
      : `Refund ${medusaRefundId}`,
  });

  const basePayload: Record<string, unknown> = {
    DocNumber: docNumber,
    TxnDate: formatQuickbooksDate(
      refundRecord.created_at
        ? new Date(String(refundRecord.created_at))
        : new Date(),
    ),
    PrivateNote: `Medusa Refund: ${medusaRefundId} / Order: ${orderId}`,
    CustomerRef: { value: quickbooksCustomerId },
    Line: [line],
  };

  const useCreditMemo = !!invoiceId && !salesReceiptId;

  const autoPost = settings?.auto_post !== false;
  if (!force && !autoPost) {
    return {
      skipped: true,
      reason: "Ready to confirm. Auto-post is off.",
      review_status: "ready_to_confirm" as const,
      payload: basePayload,
      medusa_refund_id: medusaRefundId,
      sync_type: useCreditMemo ? "credit_memo" : "refund_receipt",
    };
  }

  try {
    if (useCreditMemo) {
      const creditMemo = await createQuickbooksCreditMemo(
        connection,
        config,
        basePayload,
      );

      if (!creditMemo?.Id) {
        return {
          skipped: true,
          reason: "QuickBooks did not return a persisted credit memo.",
        };
      }

      await quickbooksService.upsertRefundLink({
        medusa_refund_id: medusaRefundId,
        quickbooks_id: String(creditMemo.Id),
        sync_type: "credit_memo",
        last_synced_at: new Date(),
        metadata: {
          medusa_order_id: orderId,
          medusa_payment_id: paymentId,
          original_quickbooks_invoice_id: invoiceId,
          original_quickbooks_sales_receipt_id: null,
          refund_amount: refundAmount,
          is_partial: isPartial,
          doc_number: asString(creditMemo.DocNumber) || docNumber,
        },
      });

      logger.debug(
        `[quickbooks-refund-sync] refund posted as credit memo ${JSON.stringify({
          medusa_refund_id: medusaRefundId,
          medusa_order_id: orderId,
          quickbooks_credit_memo_id: creditMemo.Id,
          is_partial: isPartial,
        })}`,
      );

      return {
        skipped: false,
        medusa_refund_id: medusaRefundId,
        medusa_order_id: orderId,
        quickbooks_id: asString(creditMemo.Id),
        sync_type: "credit_memo",
        is_partial: isPartial,
        original_quickbooks_invoice_id: invoiceId,
        doc_number: asString(creditMemo.DocNumber) || docNumber,
        review_status: "posted" as const,
      };
    }

    if (!refundsAccountId) {
      return {
        skipped: true,
        reason: "Refunds account is required to post a Refund Receipt.",
        review_status: "needs_mapping" as const,
      };
    }

    const refundReceipt = await createQuickbooksRefundReceipt(
      connection,
      config,
      {
        ...basePayload,
        DepositToAccountRef: { value: refundsAccountId },
      },
    );

    if (!refundReceipt?.Id) {
      return {
        skipped: true,
        reason: "QuickBooks did not return a persisted refund receipt.",
      };
    }

    await quickbooksService.upsertRefundLink({
      medusa_refund_id: medusaRefundId,
      quickbooks_id: String(refundReceipt.Id),
      sync_type: "refund_receipt",
      last_synced_at: new Date(),
      metadata: {
        medusa_order_id: orderId,
        medusa_payment_id: paymentId,
        original_quickbooks_sales_receipt_id: salesReceiptId,
        original_quickbooks_invoice_id: invoiceId,
        refund_amount: refundAmount,
        is_partial: isPartial,
        doc_number: asString(refundReceipt.DocNumber) || docNumber,
      },
    });

    logger.debug(
      `[quickbooks-refund-sync] refund posted as refund receipt ${JSON.stringify({
        medusa_refund_id: medusaRefundId,
        medusa_order_id: orderId,
        quickbooks_refund_receipt_id: refundReceipt.Id,
        is_partial: isPartial,
      })}`,
    );

    return {
      skipped: false,
      medusa_refund_id: medusaRefundId,
      medusa_order_id: orderId,
      quickbooks_id: asString(refundReceipt.Id),
      sync_type: "refund_receipt",
      is_partial: isPartial,
      original_quickbooks_sales_receipt_id: salesReceiptId,
      doc_number: asString(refundReceipt.DocNumber) || docNumber,
      review_status: "posted" as const,
    };
  } catch (error) {
    const errorMessage = extractQuickbooksErrorMessage(error);
    logger.error(
      `[quickbooks-refund-sync] failed to sync refund ${JSON.stringify({
        medusa_refund_id: medusaRefundId,
        error: errorMessage,
      })}`,
    );

    return {
      skipped: true,
      reason: `Failed to sync refund: ${errorMessage}`,
      medusa_refund_id: medusaRefundId,
      review_status: "error" as const,
    };
  }
}

export async function enqueueRefundsForPayment(
  scope: QuickbooksScope,
  paymentId: string,
) {
  const { quickbooksService } = await getReadyQuickbooksConnection(scope);
  const paymentBundle = await getPaymentRefunds(scope, paymentId);

  if (!paymentBundle?.refunds.length) {
    return {
      queued: 0,
      payment_id: paymentId,
      refund_ids: [] as string[],
    };
  }

  const queuedIds: string[] = [];

  for (const refund of paymentBundle.refunds) {
    const refundId = asString(refund.id);
    if (!refundId) {
      continue;
    }

    const existing =
      await quickbooksService.getRefundLinkByMedusaRefundId(refundId);
    if (existing?.quickbooks_id) {
      continue;
    }

    await quickbooksService.enqueueRefundSync(refundId, {
      medusa_payment_id: paymentId,
    });
    queuedIds.push(refundId);
  }

  return {
    queued: queuedIds.length,
    payment_id: paymentId,
    refund_ids: queuedIds,
  };
}
