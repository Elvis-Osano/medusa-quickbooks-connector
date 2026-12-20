import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import { getReadyQuickbooksConnection } from "./connection";
import { importStripePayouts } from "./payout-sync-service";
import { asRecord, asString, resolveQuery, type QuickbooksScope } from "./qb-helpers";
import { enqueueRefundsForPayment } from "./refund-sync-service";

const DEFAULT_LOOKBACK_MS = 2 * 60 * 60 * 1000;
const ORDER_BATCH = 50;
const PAYMENT_BATCH = 50;

export async function runQuickbooksCatchUpSync(
  scope: QuickbooksScope,
  options?: { lookbackMs?: number },
) {
  const lookbackMs = options?.lookbackMs ?? DEFAULT_LOOKBACK_MS;
  const since = new Date(Date.now() - lookbackMs);
  const { connection, quickbooksService } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return {
      skipped: true,
      reason: "QuickBooks is not connected.",
      orders_queued: 0,
      refunds_queued: 0,
      payouts_imported: 0,
    };
  }

  const query = resolveQuery(scope);
  const quickbooks = quickbooksService as QuickbooksModuleService;

  let ordersQueued = 0;
  let refundsQueued = 0;

  {
    let skip = 0;
    for (;;) {
      const { data } = await query.graph({
        entity: "order",
        fields: ["id", "status", "updated_at"],
        filters: {
          status: ["pending", "completed"],
          updated_at: { $gte: since.toISOString() },
        },
        pagination: {
          skip,
          take: ORDER_BATCH,
          order: { updated_at: "DESC" },
        },
      });

      const rows = data ?? [];
      for (const row of rows) {
        const orderId = asString(asRecord(row)?.id);
        if (!orderId) continue;
        await quickbooks.enqueueOrderSync(orderId);
        ordersQueued += 1;
      }

      if (rows.length < ORDER_BATCH) break;
      skip += rows.length;
      if (skip > 500) break;
    }
  }

  {
    let skip = 0;
    for (;;) {
      const { data } = await query.graph({
        entity: "payment",
        fields: ["id", "refunds.id", "updated_at"],
        filters: {
          updated_at: { $gte: since.toISOString() },
        },
        pagination: {
          skip,
          take: PAYMENT_BATCH,
          order: { updated_at: "DESC" },
        },
      });

      const rows = data ?? [];
      for (const row of rows) {
        const payment = asRecord(row);
        const paymentId = asString(payment?.id);
        const refunds = Array.isArray(payment?.refunds) ? payment.refunds : [];
        if (!paymentId || !refunds.length) continue;

        const result = await enqueueRefundsForPayment(scope, paymentId);
        refundsQueued += result.queued;
      }

      if (rows.length < PAYMENT_BATCH) break;
      skip += rows.length;
      if (skip > 500) break;
    }
  }

  let payoutsImported = 0;
  let payoutReason: string | null = null;

  const payoutResult = await importStripePayouts(scope, { limit: 25 });
  if (payoutResult.skipped) {
    payoutReason = payoutResult.reason || "Payout import skipped.";
  } else {
    payoutsImported = payoutResult.imported;
  }

  const logger = scope.resolve(ContainerRegistrationKeys.LOGGER);
  logger.info(
    `[quickbooks-catch-up] completed ${JSON.stringify({
      since: since.toISOString(),
      orders_queued: ordersQueued,
      refunds_queued: refundsQueued,
      payouts_imported: payoutsImported,
      payout_reason: payoutReason,
    })}`,
  );

  return {
    skipped: false,
    since: since.toISOString(),
    orders_queued: ordersQueued,
    refunds_queued: refundsQueued,
    payouts_imported: payoutsImported,
    payout_reason: payoutReason,
  };
}

export async function keepQuickbooksTokenAlive(scope: QuickbooksScope) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  const refreshed = await quickbooks.forceRefreshAccessToken();

  if (!refreshed) {
    return {
      skipped: true,
      reason: "QuickBooks is not connected or refresh failed.",
    };
  }

  const logger = scope.resolve(ContainerRegistrationKeys.LOGGER);
  logger.debug(
    `[quickbooks-token-keepalive] refreshed access token ${JSON.stringify({
      realm_id: refreshed.realm_id,
      environment: refreshed.environment,
      expires_at: refreshed.expires_at,
    })}`,
  );

  return {
    skipped: false,
    realm_id: refreshed.realm_id,
    environment: refreshed.environment,
    expires_at: refreshed.expires_at,
  };
}
