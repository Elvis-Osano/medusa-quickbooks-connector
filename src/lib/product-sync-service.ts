import { logger } from "@medusajs/framework/logger";
import { MedusaError } from "@medusajs/framework/utils";
import {
  batchQuickbooksRequests,
  createQuickbooksItem,
  findQuickbooksAccounts,
  findQuickbooksItems,
  getQuickbooksAccount,
  getQuickbooksConfig,
  safeUpdateQuickbooksItem,
} from "./quickbooks";
import { getReadyQuickbooksConnection } from "./connection";
import {
  asNumber,
  asRecord,
  asString,
  getQuickbooksFaultError,
  resolveQuery,
  type QuickbooksScope,
} from "./qb-helpers";
import type { QuickbooksConnectionType } from "../modules/quickbooks/models/quickbooks-connection";
import type { QuickbooksSettingsType } from "../modules/quickbooks/models/quickbooks-settings";

const PRODUCT_SYNC_BATCH_SIZE = 100;

// QuickBooks Batch API allows 30 operations per request. Three requests in
// flight keeps well under the 500 requests/minute per-realm throttle while
// syncing large catalogs in minutes instead of hours.
const QUICKBOOKS_BATCH_SIZE = 30;
const QUICKBOOKS_BATCH_CONCURRENCY = 3;

// QuickBooks item names are capped at 100 characters and must be unique.
const QUICKBOOKS_ITEM_NAME_MAX_LENGTH = 100;

const extractQuickbooksItemFault = (value: unknown) => {
  const faultError = getQuickbooksFaultError(value);

  if (!faultError) {
    return null;
  }

  const message = asString(faultError.Message) || "QuickBooks request failed";
  const detail = asString(faultError.Detail)
    ? `: ${asString(faultError.Detail)}`
    : "";

  return {
    code: String(faultError.code ?? ""),
    message: `${message}${detail}`,
  };
};

const isDuplicateQuickbooksNameError = (error: unknown) => {
  const fault = extractQuickbooksItemFault(error);

  if (fault?.code === "6240") {
    return true;
  }

  const message =
    fault?.message || (error instanceof Error ? error.message : "");

  return message.toLowerCase().includes("duplicate name");
};

const truncateQuickbooksItemName = (name: string, suffix = "") =>
  `${name.slice(0, QUICKBOOKS_ITEM_NAME_MAX_LENGTH - suffix.length)}${suffix}`;

const isPublishedProduct = (product: Record<string, unknown>) =>
  asString(product.status) === "published";

const buildQuickbooksItemName = (input: {
  product: Record<string, unknown>;
  variant: Record<string, unknown>;
  variantCount: number;
}) => {
  const productTitle = asString(input.product.title) || "Untitled Product";
  const variantTitle = asString(input.variant.title);

  if (
    input.variantCount <= 1 ||
    !variantTitle ||
    variantTitle === "Default Variant"
  ) {
    return productTitle;
  }

  return `${productTitle} - ${variantTitle}`;
};

type QuickbooksProductSyncConfig = {
  incomeAccountId: string | null;
  incomeAccountName: string | null;
  priceCurrency: string;
};

const getQuickbooksProductSyncConfig = (): QuickbooksProductSyncConfig => {
  return {
    incomeAccountId: null,
    incomeAccountName: null,
    priceCurrency:
      process.env.QUICKBOOKS_PRICE_CURRENCY?.trim().toLowerCase() || "usd",
  };
};

async function resolveQuickbooksProductSyncConfig(input: {
  connection: QuickbooksConnectionType;
  settings: QuickbooksSettingsType | null;
  config: ReturnType<typeof getQuickbooksConfig>;
}) {
  const syncConfig = getQuickbooksProductSyncConfig();
  const settings = input.settings;

  if (settings?.quickbooks_price_currency) {
    syncConfig.priceCurrency = settings.quickbooks_price_currency.toLowerCase();
  }

  if (settings?.quickbooks_product_income_account_id) {
    syncConfig.incomeAccountId = settings.quickbooks_product_income_account_id;
  }

  if (settings?.quickbooks_product_income_account_name) {
    syncConfig.incomeAccountName =
      settings.quickbooks_product_income_account_name;
  }

  if (syncConfig.incomeAccountId) {
    const account = await getQuickbooksAccount(
      input.connection,
      input.config,
      syncConfig.incomeAccountId,
    );

    if (!account?.Id) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `QuickBooks income account ${syncConfig.incomeAccountId} was not found.`,
      );
    }

    syncConfig.incomeAccountName =
      asString(account.Name) || syncConfig.incomeAccountName;

    return syncConfig;
  }

  if (syncConfig.incomeAccountName) {
    const accounts = await findQuickbooksAccounts(
      input.connection,
      input.config,
      {
        Name: syncConfig.incomeAccountName,
      },
    );
    const account = accounts[0] || null;

    if (!account?.Id) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `QuickBooks income account named "${syncConfig.incomeAccountName}" was not found.`,
      );
    }

    syncConfig.incomeAccountId = asString(account.Id);
    syncConfig.incomeAccountName =
      asString(account.Name) || syncConfig.incomeAccountName;

    return syncConfig;
  }

  return syncConfig;
}

// Variant prices live in the pricing module, so products must be fetched via
// query.graph — the product module service cannot see them.
const PRODUCT_SYNC_FIELDS = [
  "id",
  "title",
  "handle",
  "status",
  "variants.id",
  "variants.title",
  "variants.sku",
  "variants.upc",
  "variants.ean",
  "variants.barcode",
  "variants.prices.amount",
  "variants.prices.currency_code",
];

async function getMedusaProductById(scope: QuickbooksScope, productId: string) {
  const query = resolveQuery(scope);
  const response = await query.graph({
    entity: "product",
    fields: PRODUCT_SYNC_FIELDS,
    filters: { id: [productId] },
  });

  return asRecord(response.data?.[0]);
}

async function listAllMedusaProducts(scope: QuickbooksScope) {
  const query = resolveQuery(scope);
  const products: Record<string, unknown>[] = [];
  let skip = 0;

  while (true) {
    const response = await query.graph({
      entity: "product",
      fields: PRODUCT_SYNC_FIELDS,
      pagination: { skip, take: PRODUCT_SYNC_BATCH_SIZE },
    });

    const batch = (response.data ?? [])
      .map((product) => asRecord(product))
      .filter((product): product is Record<string, unknown> => !!product);
    products.push(...batch);

    if (batch.length < PRODUCT_SYNC_BATCH_SIZE) {
      break;
    }

    skip += batch.length;
  }

  return products;
}

// The QuickBooks sales price comes from the variant price in the configured
// currency (settings page selection, falling back to QUICKBOOKS_PRICE_CURRENCY
// env, then "usd"); falls back to the variant's first price. Medusa stores
// prices as-is ($49.99 = 49.99).
const resolveVariantUnitPrice = (
  variant: Record<string, unknown>,
  preferredCurrency: string,
) => {
  const prices = Array.isArray(variant.prices) ? variant.prices : [];

  const preferred = prices.find(
    (price) =>
      asString(asRecord(price)?.currency_code)?.toLowerCase() ===
      preferredCurrency,
  );

  return asNumber(asRecord(preferred ?? prices[0])?.amount);
};

type ItemPayloadDecision =
  | { skipped: true; reason: string }
  | { skipped: false; payload: Record<string, unknown> };

function buildQuickbooksItemPayload(input: {
  product: Record<string, unknown>;
  variant: Record<string, unknown>;
  variantCount: number;
  existingItem: Record<string, unknown> | null;
  syncConfig: QuickbooksProductSyncConfig;
}): ItemPayloadDecision {
  const sku = asString(input.variant.sku);

  if (!sku) {
    return {
      skipped: true,
      reason: "Variant SKU is required for QuickBooks item sync.",
    };
  }

  if (!input.existingItem && !input.syncConfig.incomeAccountId) {
    return {
      skipped: true,
      reason:
        "A QuickBooks income account is required to create new QuickBooks items. Select one in QuickBooks Settings.",
    };
  }

  const unitPrice = resolveVariantUnitPrice(
    input.variant,
    input.syncConfig.priceCurrency,
  );

  const existingType = asString(input.existingItem?.Type);

  const payload: Record<string, unknown> = {
    Name: buildQuickbooksItemName(input),
    Sku: sku,
    Active: isPublishedProduct(input.product),
    // New items are NonInventory. Existing Inventory items keep that type so
    // QuickBooks does not reject a type change; quantity is never pushed.
    Type: existingType === "Inventory" ? "Inventory" : "NonInventory",
    ...(unitPrice !== null ? { UnitPrice: unitPrice } : {}),
    Description: JSON.stringify({
      medusa_product_id: input.product.id || null,
      medusa_variant_id: input.variant.id || null,
      medusa_handle: input.product.handle || null,
      // QuickBooks items have no dedicated UPC/barcode field, so identifiers
      // are preserved in the description metadata.
      upc: asString(input.variant.upc) || null,
      ean: asString(input.variant.ean) || null,
      barcode: asString(input.variant.barcode) || null,
    }),
  };

  const incomeAccountId =
    asString(asRecord(input.existingItem?.IncomeAccountRef)?.value) ||
    input.syncConfig.incomeAccountId;
  const incomeAccountName =
    asString(asRecord(input.existingItem?.IncomeAccountRef)?.name) ||
    input.syncConfig.incomeAccountName;

  if (incomeAccountId) {
    payload.IncomeAccountRef = {
      value: incomeAccountId,
      ...(incomeAccountName ? { name: incomeAccountName } : {}),
    };
  }

  if (input.existingItem?.Id && input.existingItem?.SyncToken) {
    payload.Id = input.existingItem.Id;
    payload.SyncToken = input.existingItem.SyncToken;
    payload.sparse = true;
  }

  return {
    skipped: false,
    payload,
  };
}

export async function syncMedusaProductToQuickbooks(
  scope: QuickbooksScope,
  medusaProductId: string,
) {
  const product = await getMedusaProductById(scope, medusaProductId);

  if (!product) {
    return { skipped: true, reason: "Product not found in Medusa." };
  }

  const variants = (Array.isArray(product.variants) ? product.variants : [])
    .map((variant) => asRecord(variant))
    .filter((variant): variant is Record<string, unknown> => !!variant);

  if (!variants.length) {
    return { skipped: true, reason: "Product has no variants to sync." };
  }

  const { config, connection, settings, quickbooksService } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return { skipped: true, reason: "QuickBooks is not connected." };
  }

  const syncConfig = await resolveQuickbooksProductSyncConfig({
    connection,
    settings,
    config,
  });

  const results: Array<Record<string, unknown>> = [];
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let needsMapping = 0;

  for (const variant of variants) {
    const variantId = asString(variant.id);
    const sku = asString(variant.sku)?.trim() || null;

    if (!sku || !variantId) {
      skipped += 1;
      needsMapping += 1;
      const reason = "Variant SKU is required for QuickBooks item sync.";
      if (variantId) {
        await quickbooksService.recordNeedsMapping({
          kind: "product_sync",
          medusaId: variantId,
          reason,
          metadata: {
            reason_code: "missing_sku",
            medusa_product_id: medusaProductId,
          },
        });
      }
      results.push({
        variant_id: variantId,
        sku: null,
        skipped: true,
        needs_mapping: true,
        reason,
      });
      continue;
    }

    const mapped = await quickbooksService.getMapping("variant", variantId);
    const existingBySku =
      (
        await findQuickbooksItems(connection, config, {
          Sku: sku,
        })
      )[0] || null;

    let existingItem = existingBySku;

    if (!existingItem && mapped?.quickbooks_id) {
      const byId = await findQuickbooksItems(connection, config, {
        Id: mapped.quickbooks_id,
      });
      existingItem = byId[0] || null;
    }

    const payloadDecision = buildQuickbooksItemPayload({
      product,
      variant,
      variantCount: variants.length,
      existingItem,
      syncConfig,
    });

    if (payloadDecision.skipped) {
      skipped += 1;
      results.push({
        variant_id: variantId,
        sku,
        skipped: true,
        reason: payloadDecision.reason,
      });
      continue;
    }

    const quickbooksPayload = payloadDecision.payload;
    const proposedName = asString(quickbooksPayload.Name)?.trim() || "";

    if (!existingItem && proposedName) {
      const nameMatches = await findQuickbooksItems(connection, config, {
        Name: proposedName,
      });
      const conflicting = nameMatches.find((item) => {
        const itemSku = asString(item.Sku)?.trim();
        return itemSku !== sku;
      });

      if (conflicting?.Id) {
        skipped += 1;
        needsMapping += 1;
        const reason = `QuickBooks already has an item named "${proposedName}". Review before creating a duplicate.`;
        await quickbooksService.recordNeedsMapping({
          kind: "product_sync",
          medusaId: variantId,
          reason,
          metadata: {
            reason_code: "name_conflict",
            medusa_product_id: medusaProductId,
            sku,
            quickbooks_item_id: String(conflicting.Id),
            proposed_name: proposedName,
          },
        });
        results.push({
          variant_id: variantId,
          sku,
          skipped: true,
          needs_mapping: true,
          reason,
        });
        continue;
      }
    }

    let syncedItem: Record<string, unknown> | null = null;

    if (existingItem) {
      syncedItem = await safeUpdateQuickbooksItem(
        connection,
        config,
        existingItem,
        quickbooksPayload,
      );
    } else {
      try {
        syncedItem = await createQuickbooksItem(
          connection,
          config,
          quickbooksPayload,
        );
      } catch (error) {
        if (!isDuplicateQuickbooksNameError(error)) {
          throw error;
        }

        skipped += 1;
        needsMapping += 1;
        const reason = `QuickBooks rejected create for "${proposedName}" due to a duplicate name. Review before creating.`;
        await quickbooksService.recordNeedsMapping({
          kind: "product_sync",
          medusaId: variantId,
          reason,
          metadata: {
            reason_code: "name_conflict",
            medusa_product_id: medusaProductId,
            sku,
            proposed_name: proposedName,
          },
        });
        results.push({
          variant_id: variantId,
          sku,
          skipped: true,
          needs_mapping: true,
          reason,
        });
        continue;
      }
    }

    if (!syncedItem?.Id) {
      skipped += 1;
      results.push({
        variant_id: variantId,
        sku,
        skipped: true,
        reason: "QuickBooks did not return a persisted item.",
      });
      continue;
    }

    await quickbooksService.upsertVariantLink({
      medusa_variant_id: variantId,
      quickbooks_item_id: String(syncedItem.Id),
      last_synced_at: new Date(),
      metadata: {
        sku,
        medusa_product_id: medusaProductId,
      },
    });

    if (existingItem) {
      updated += 1;
    } else {
      created += 1;
    }

    results.push({
      variant_id: variantId,
      sku,
      skipped: false,
      action: existingItem ? "updated" : "created",
      quickbooks_item_id: String(syncedItem.Id),
    });
  }

  return {
    skipped: false,
    medusa_product_id: medusaProductId,
    created,
    updated,
    skipped_variants: skipped,
    needs_mapping: needsMapping,
    results,
    direction: "medusa_to_quickbooks",
  };
}

export async function syncMedusaProductsToQuickbooks(
  scope: QuickbooksScope,
  medusaProductIds: string[],
) {
  const uniqueIds = [...new Set(medusaProductIds.filter(Boolean))];
  const results: Record<string, unknown>[] = [];
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;

  for (const productId of uniqueIds) {
    let result: Record<string, unknown>;

    try {
      result = await syncMedusaProductToQuickbooksWithThrottleRetry(
        scope,
        productId,
      );
    } catch (error) {
      failed += 1;
      result = {
        skipped: true,
        failed: true,
        reason: error instanceof Error ? error.message : String(error),
      };
      logger.error(
        `[quickbooks-sync] product sync failed ${JSON.stringify({
          medusa_product_id: productId,
          reason: result.reason,
          direction: "medusa_to_quickbooks",
        })}`,
      );
    }

    results.push(result);
    created += Number(result.created || 0);
    updated += Number(result.updated || 0);
    skipped += Number(result.skipped_variants || (result.skipped ? 1 : 0));

    logger.debug(
      `[quickbooks-sync] product sync result ${JSON.stringify({
        medusa_product_id: productId,
        created: Number(result.created || 0),
        updated: Number(result.updated || 0),
        skipped_variants: Number(
          result.skipped_variants || (result.skipped ? 1 : 0),
        ),
        reason: result.reason || null,
        failed: result.failed === true,
        direction: "medusa_to_quickbooks",
      })}`,
    );
  }

  logger.info(
    `[quickbooks-sync] bulk sync summary ${JSON.stringify({
      count: uniqueIds.length,
      created,
      updated,
      skipped,
      failed,
      direction: "medusa_to_quickbooks",
    })}`,
  );

  return {
    count: uniqueIds.length,
    created,
    updated,
    skipped,
    failed,
    results,
    direction: "medusa_to_quickbooks",
  };
}

async function syncMedusaProductToQuickbooksWithThrottleRetry(
  scope: QuickbooksScope,
  medusaProductId: string,
) {
  let attempts = 0;

  while (true) {
    try {
      return await syncMedusaProductToQuickbooks(scope, medusaProductId);
    } catch (error) {
      attempts += 1;

      if (!isQuickbooksThrottleError(error) || attempts > THROTTLE_MAX_RETRIES) {
        throw error;
      }

      const waitMs = getThrottleWaitMs(error);
      logger.warn(
        `[quickbooks-sync] throttled; waiting before retry ${JSON.stringify({
          medusa_product_id: medusaProductId,
          wait_ms: waitMs,
          attempt: attempts,
          direction: "medusa_to_quickbooks",
        })}`,
      );
      await sleep(waitMs);
    }
  }
}

type BatchOperation = {
  payload: Record<string, unknown>;
  operation: "create" | "update";
  sku: string;
  medusa_product_id: string | null;
  variant_id: string | null;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// QuickBooks throttles at ~500 requests/minute per realm and batch payloads
// count individually, so batches are paced to ~400 operations per minute.
const BATCH_DISPATCH_INTERVAL_MS = Math.ceil(
  (60_000 * QUICKBOOKS_BATCH_SIZE) / 400,
);
const THROTTLE_MAX_RETRIES = 5;
const THROTTLE_DEFAULT_WAIT_MS = 60_000;

const isQuickbooksThrottleError = (error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response
    ?.status;

  if (status === 429) {
    return true;
  }

  const message = error instanceof Error ? error.message.toLowerCase() : "";

  return message.includes("429") || message.includes("throttle");
};

const getThrottleWaitMs = (error: unknown) => {
  const retryAfter = Number(
    (error as { response?: { headers?: Record<string, unknown> } } | null)
      ?.response?.headers?.["retry-after"],
  );

  return Number.isFinite(retryAfter) && retryAfter > 0
    ? retryAfter * 1000
    : THROTTLE_DEFAULT_WAIT_MS;
};

// Existing items whose synced fields already match are skipped entirely, so
// repeat runs cost almost no API operations.
const quickbooksItemNeedsUpdate = (
  existingItem: Record<string, unknown>,
  payload: Record<string, unknown>,
) => {
  const comparisons: Array<[unknown, unknown]> = [
    [asString(existingItem.Name)?.trim(), asString(payload.Name)?.trim()],
    [asString(existingItem.Sku)?.trim(), asString(payload.Sku)?.trim()],
    [existingItem.Active !== false, payload.Active !== false],
    [asString(existingItem.Type), asString(payload.Type)],
    [asString(existingItem.Description), asString(payload.Description)],
    [asNumber(existingItem.UnitPrice), asNumber(payload.UnitPrice)],
  ];

  return comparisons.some(
    ([current, next]) => (current ?? null) !== (next ?? null),
  );
};

// Only one full-catalog sync may run at a time — the route kicks it off in the
// background, so guard against double-clicks.
let fullSyncInProgress = false;

export const isFullProductSyncRunning = () => fullSyncInProgress;

// Full-catalog sync via the QuickBooks Batch API: one paginated item fetch,
// in-memory SKU matching, then 30 operations per request with limited
// concurrency, paced under the QuickBooks per-realm throttle.
export async function syncAllMedusaProductsToQuickbooks(
  scope: QuickbooksScope,
) {
  if (fullSyncInProgress) {
    return {
      count: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      results: [],
      reason: "A full product sync is already running.",
    };
  }

  fullSyncInProgress = true;

  try {
    return await runFullProductSync(scope);
  } finally {
    fullSyncInProgress = false;
  }
}

async function runFullProductSync(scope: QuickbooksScope) {
  const { config, connection, settings, quickbooksService } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return {
      count: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      needs_mapping: 0,
      results: [],
      reason: "QuickBooks is not connected.",
    };
  }

  const syncConfig = await resolveQuickbooksProductSyncConfig({
    connection,
    settings,
    config,
  });

  const [products, existingItems] = await Promise.all([
    listAllMedusaProducts(scope),
    findQuickbooksItems(connection, config),
  ]);

  const itemsBySku = new Map<string, Record<string, unknown>>();
  const itemsByName = new Map<string, Record<string, unknown>>();

  for (const item of existingItems) {
    const sku = asString(item.Sku)?.trim();

    if (sku && !itemsBySku.has(sku)) {
      itemsBySku.set(sku, item);
    }

    const name = asString(item.Name)?.trim();

    if (name && !itemsByName.has(name)) {
      itemsByName.set(name, item);
    }
  }

  const operations: BatchOperation[] = [];
  const failures: Record<string, unknown>[] = [];
  const skipReasons: Record<string, number> = {};
  let skipped = 0;
  let needsMapping = 0;

  const recordSkip = (reason: string) => {
    skipped += 1;
    skipReasons[reason] = (skipReasons[reason] || 0) + 1;
  };

  for (const product of products) {
    const variants = (Array.isArray(product.variants) ? product.variants : [])
      .map((variant) => asRecord(variant))
      .filter((variant): variant is Record<string, unknown> => !!variant);
    const medusaProductId = asString(product.id);

    for (const variant of variants) {
      const sku = asString(variant.sku)?.trim() || null;
      const variantId = asString(variant.id);

      if (!sku || !variantId) {
        recordSkip("Variant SKU is required for QuickBooks item sync.");
        needsMapping += 1;
        if (variantId) {
          await quickbooksService.recordNeedsMapping({
            kind: "product_sync",
            medusaId: variantId,
            reason: "Variant SKU is required for QuickBooks item sync.",
            metadata: {
              reason_code: "missing_sku",
              medusa_product_id: medusaProductId,
            },
          });
        }
        continue;
      }

      const existingItem = itemsBySku.get(sku) || null;
      const payloadDecision = buildQuickbooksItemPayload({
        product,
        variant,
        variantCount: variants.length,
        existingItem,
        syncConfig,
      });

      if (payloadDecision.skipped) {
        recordSkip(String(payloadDecision.reason || "Skipped"));
        continue;
      }

      const payload = payloadDecision.payload;
      const baseName = truncateQuickbooksItemName(
        asString(payload.Name) || "Item",
      );
      payload.Name = baseName;

      if (!existingItem) {
        const conflicting = itemsByName.get(baseName);
        const conflictingSku = asString(conflicting?.Sku)?.trim();

        if (conflicting?.Id && conflictingSku !== sku) {
          recordSkip(
            `QuickBooks already has an item named "${baseName}". Review before creating a duplicate.`,
          );
          needsMapping += 1;
          await quickbooksService.recordNeedsMapping({
            kind: "product_sync",
            medusaId: variantId,
            reason: `QuickBooks already has an item named "${baseName}". Review before creating a duplicate.`,
            metadata: {
              reason_code: "name_conflict",
              medusa_product_id: medusaProductId,
              sku,
              quickbooks_item_id: String(conflicting.Id),
              proposed_name: baseName,
            },
          });
          continue;
        }
      }

      if (existingItem && !quickbooksItemNeedsUpdate(existingItem, payload)) {
        recordSkip("Already up to date in QuickBooks.");
        continue;
      }

      operations.push({
        payload,
        operation: existingItem ? "update" : "create",
        sku,
        medusa_product_id: medusaProductId,
        variant_id: variantId,
      });
    }
  }

  const chunks: BatchOperation[][] = [];

  for (let i = 0; i < operations.length; i += QUICKBOOKS_BATCH_SIZE) {
    chunks.push(operations.slice(i, i + QUICKBOOKS_BATCH_SIZE));
  }

  let created = 0;
  let updated = 0;
  let failed = 0;
  let nextChunk = 0;
  let nextDispatchAt = 0;

  // Shared pacer: workers wait for a dispatch slot so combined request volume
  // stays under the QuickBooks throttle. The read-compare-set is synchronous,
  // so concurrent workers cannot claim the same slot.
  const acquireDispatchSlot = async () => {
    while (true) {
      const now = Date.now();

      if (now >= nextDispatchAt) {
        nextDispatchAt = now + BATCH_DISPATCH_INTERVAL_MS;
        return;
      }

      await sleep(nextDispatchAt - now);
    }
  };

  const sendBatchWithRetry = async (requests: Record<string, unknown>[]) => {
    let attempts = 0;

    while (true) {
      await acquireDispatchSlot();

      try {
        return await batchQuickbooksRequests(connection, config, requests);
      } catch (error) {
        attempts += 1;

        if (
          !isQuickbooksThrottleError(error) ||
          attempts > THROTTLE_MAX_RETRIES
        ) {
          throw error;
        }

        const waitMs = getThrottleWaitMs(error);

        logger.warn(
          `[quickbooks-sync] throttled by QuickBooks, backing off ${JSON.stringify(
            {
              wait_ms: waitMs,
              attempt: attempts,
            },
          )}`,
        );

        await sleep(waitMs);
      }
    }
  };

  const runWorker = async () => {
    while (nextChunk < chunks.length) {
      const chunkIndex = nextChunk++;
      const chunk = chunks[chunkIndex];
      const requests = chunk.map((op, index) => ({
        bId: `${chunkIndex}-${index}`,
        operation: op.operation,
        Item: op.payload,
      }));

      try {
        const responses = await sendBatchWithRetry(requests);
        const responsesByBid = new Map(
          responses.map((response) => [String(response.bId), response]),
        );

        for (const [index, op] of chunk.entries()) {
          const response = responsesByBid.get(`${chunkIndex}-${index}`);
          const item = asRecord(response?.Item);

          if (item?.Id && op.variant_id) {
            await quickbooksService.upsertVariantLink({
              medusa_variant_id: op.variant_id,
              quickbooks_item_id: String(item.Id),
              last_synced_at: new Date(),
              metadata: {
                sku: op.sku,
                medusa_product_id: op.medusa_product_id,
              },
            });

            if (op.operation === "create") {
              created += 1;
            } else {
              updated += 1;
            }
            continue;
          }

          failed += 1;
          const fault = extractQuickbooksItemFault(response);
          failures.push({
            sku: op.sku,
            medusa_product_id: op.medusa_product_id,
            variant_id: op.variant_id,
            reason: fault?.message || "QuickBooks did not return an item.",
          });
        }
      } catch (error) {
        failed += chunk.length;
        const reason =
          error instanceof Error ? error.message : "QuickBooks batch failed.";

        for (const op of chunk) {
          failures.push({
            sku: op.sku,
            medusa_product_id: op.medusa_product_id,
            variant_id: op.variant_id,
            reason,
          });
        }
      }

      logger.debug(
        `[quickbooks-sync] batch progress ${JSON.stringify({
          chunk: chunkIndex + 1,
          chunks: chunks.length,
          created,
          updated,
          failed,
          direction: "medusa_to_quickbooks",
        })}`,
      );
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(QUICKBOOKS_BATCH_CONCURRENCY, chunks.length) },
      runWorker,
    ),
  );

  logger.info(
    `[quickbooks-sync] bulk batch sync summary ${JSON.stringify({
      variants: operations.length,
      created,
      updated,
      skipped,
      skip_reasons: skipReasons,
      failed,
      direction: "medusa_to_quickbooks",
    })}`,
  );

  return {
    count: operations.length + skipped,
    created,
    updated,
    skipped,
    needs_mapping: needsMapping,
    skip_reasons: skipReasons,
    failed,
    results: failures,
    direction: "medusa_to_quickbooks",
  };
}
