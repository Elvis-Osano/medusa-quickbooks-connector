import { MedusaError } from "@medusajs/framework/utils";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import type {
  SyncTransactionKind,
  SyncTransactionStatus,
} from "../modules/quickbooks/types";
import { syncMedusaCustomerToQuickbooks } from "./customer-sync-service";
import { syncMedusaOrderToQuickbooks } from "./order-sync-service";
import { asRecord, asString, type QuickbooksScope } from "./qb-helpers";
import { syncMedusaProductToQuickbooks } from "./product-sync-service";
import { syncMedusaRefundToQuickbooks } from "./refund-sync-service";

export type ReviewTab = "for_review" | "categorized" | "excluded";

const FOR_REVIEW_STATUSES: SyncTransactionStatus[] = [
  "needs_mapping",
  "ready_to_confirm",
  "error",
];

const REVIEW_KINDS: SyncTransactionKind[] = [
  "order_sync",
  "refund",
  "deposit",
  "product_sync",
  "customer_sync",
];

export const REVIEW_TAB_STATUSES: Record<ReviewTab, SyncTransactionStatus[]> = {
  for_review: FOR_REVIEW_STATUSES,
  categorized: ["posted"],
  excluded: ["excluded"],
};

export type SyncReviewOutcome = {
  skipped: boolean;
  reason?: string;
  review_status?: SyncTransactionStatus;
  quickbooks_id?: string | null;
  doc_number?: string | null;
  payload?: Record<string, unknown> | null;
  [key: string]: unknown;
};

const NEEDS_MAPPING_MARKERS = [
  "required quickbooks mappings are missing",
  "no quickbooks customer could be resolved",
  "no quickbooks tax code is mapped",
  "review before creating",
  "needing review",
  "missing sku",
];

export function classifySyncReviewOutcome(
  result: SyncReviewOutcome,
): SyncTransactionStatus | null {
  if (result.review_status) {
    return result.review_status;
  }

  if (!result.skipped) {
    return "posted";
  }

  const reason = (result.reason || "").toLowerCase();

  if (!reason) {
    return null;
  }

  if (
    reason.includes("ready to confirm") ||
    reason.includes("auto-post is off")
  ) {
    return "ready_to_confirm";
  }

  if (NEEDS_MAPPING_MARKERS.some((marker) => reason.includes(marker))) {
    return "needs_mapping";
  }

  if (reason.startsWith("failed to sync")) {
    return "error";
  }

  if (
    reason.includes("has not changed since last sync") ||
    reason.includes("already linked")
  ) {
    return "posted";
  }

  return null;
}

export function toReviewTransactionView(row: {
  id: string;
  kind: string;
  status: string;
  medusa_id: string | null;
  quickbooks_id: string | null;
  doc_number: string | null;
  error: string | null;
  attempts: number;
  available_at: Date | string | null;
  locked_at: Date | string | null;
  payload: unknown;
  metadata: unknown;
  created_at?: Date | string;
  updated_at?: Date | string;
}) {
  const metadata = asRecord(row.metadata);
  const payload = asRecord(row.payload);

  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    medusa_id: row.medusa_id,
    quickbooks_id: row.quickbooks_id,
    doc_number: row.doc_number,
    error: row.error,
    attempts: row.attempts,
    available_at: row.available_at,
    locked_at: row.locked_at,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    metadata,
    payload,
    can_confirm:
      row.status === "ready_to_confirm" || row.status === "needs_mapping",
    can_exclude:
      row.status !== "posted" &&
      row.status !== "excluded" &&
      row.status !== "processing",
    can_retry:
      row.status === "error" ||
      row.status === "needs_mapping" ||
      row.status === "excluded",
  };
}

export async function listReviewTransactions(
  scope: QuickbooksScope,
  options?: {
    tab?: ReviewTab;
    limit?: number;
    offset?: number;
  },
) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  const tab = options?.tab ?? "for_review";
  const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
  const offset = Math.max(options?.offset ?? 0, 0);
  const statuses = REVIEW_TAB_STATUSES[tab];

  const rows = await quickbooks.listQuickbooksSyncTransactions(
    {
      kind: REVIEW_KINDS,
      status: statuses,
    },
    {
      order: { updated_at: "DESC" },
      take: limit,
      skip: offset,
    },
  );

  const [, count] = await quickbooks.listAndCountQuickbooksSyncTransactions({
    kind: REVIEW_KINDS,
    status: statuses,
  });

  return {
    tab,
    transactions: rows.map(toReviewTransactionView),
    count,
    limit,
    offset,
  };
}

export async function getReviewQueueCounts(scope: QuickbooksScope) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);

  const counts = {
    for_review: 0,
    categorized: 0,
    excluded: 0,
  };

  for (const [tab, statuses] of Object.entries(REVIEW_TAB_STATUSES) as Array<
    [ReviewTab, SyncTransactionStatus[]]
  >) {
    const [, count] = await quickbooks.listAndCountQuickbooksSyncTransactions({
      kind: REVIEW_KINDS,
      status: statuses,
    });
    counts[tab] = count;
  }

  return counts;
}

async function applyOutcome(
  quickbooks: QuickbooksModuleService,
  id: string,
  result: SyncReviewOutcome,
) {
  const status = classifySyncReviewOutcome(result);

  if (!status) {
    await quickbooks.updateQuickbooksSyncTransactions({
      id,
      status: "pending",
      locked_at: null,
      error: (result.reason || "Sync skipped.").slice(0, 2000),
      available_at: new Date(Date.now() + 5 * 60 * 1000),
    });
    return { status: "pending" as const, result };
  }

  const errorMessage =
    status === "posted"
      ? null
      : (asString(result.reason) || asString(result.error) || null)?.slice(
          0,
          2000,
        ) || null;

  await quickbooks.updateQuickbooksSyncTransactions({
    id,
    status,
    locked_at: null,
    error: errorMessage,
    ...(asString(result.quickbooks_id)
      ? { quickbooks_id: asString(result.quickbooks_id) }
      : {}),
    ...(asString(result.doc_number)
      ? { doc_number: asString(result.doc_number) }
      : {}),
    ...(result.payload ? { payload: result.payload } : {}),
  });

  return { status, result };
}

async function runTransactionSync(
  scope: QuickbooksScope,
  kind: string,
  medusaId: string,
  metadata: Record<string, unknown> | null,
  force: boolean,
) {
  if (kind === "order_sync") {
    return syncMedusaOrderToQuickbooks(scope, medusaId, { force });
  }

  if (kind === "refund") {
    return syncMedusaRefundToQuickbooks(
      scope,
      medusaId,
      asString(metadata?.medusa_payment_id),
      { force },
    );
  }

  if (kind === "product_sync") {
    return syncMedusaProductToQuickbooks(scope, medusaId);
  }

  if (kind === "customer_sync") {
    return syncMedusaCustomerToQuickbooks(scope, medusaId);
  }

  if (kind === "deposit") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Confirm deposits from the Payouts page.",
    );
  }

  throw new MedusaError(
    MedusaError.Types.INVALID_DATA,
    `Unsupported review transaction kind: ${kind}`,
  );
}

export async function confirmReviewTransaction(
  scope: QuickbooksScope,
  transactionId: string,
) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  const row = await quickbooks.retrieveQuickbooksSyncTransaction(transactionId);

  if (row.status === "posted") {
    return {
      skipped: true,
      reason: "Transaction is already posted.",
      transaction: toReviewTransactionView(row),
    };
  }

  if (row.status === "excluded") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Excluded transactions cannot be confirmed. Retry them first.",
    );
  }

  if (!row.medusa_id) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Transaction is missing a Medusa id.",
    );
  }

  const result = (await runTransactionSync(
    scope,
    row.kind,
    row.medusa_id,
    asRecord(row.metadata),
    true,
  )) as SyncReviewOutcome;

  if (result.skipped && result.reason?.toLowerCase().startsWith("failed to sync")) {
    await quickbooks.updateQuickbooksSyncTransactions({
      id: row.id,
      status: "error",
      locked_at: null,
      error: result.reason.slice(0, 2000),
    });
    return {
      skipped: true,
      reason: result.reason,
      transaction: toReviewTransactionView(
        await quickbooks.retrieveQuickbooksSyncTransaction(row.id),
      ),
    };
  }

  const settled = await applyOutcome(quickbooks, row.id, result);
  return {
    skipped: settled.status !== "posted",
    reason: result.reason,
    status: settled.status,
    transaction: toReviewTransactionView(
      await quickbooks.retrieveQuickbooksSyncTransaction(row.id),
    ),
  };
}

export async function excludeReviewTransaction(
  scope: QuickbooksScope,
  transactionId: string,
) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  const row = await quickbooks.retrieveQuickbooksSyncTransaction(transactionId);

  if (row.status === "posted") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Posted transactions cannot be excluded.",
    );
  }

  if (row.status === "processing") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Transaction is processing. Try again in a moment.",
    );
  }

  const updated = await quickbooks.updateQuickbooksSyncTransactions({
    id: row.id,
    status: "excluded",
    locked_at: null,
    available_at: null,
  });

  return {
    transaction: toReviewTransactionView(updated),
  };
}

export async function retryReviewTransaction(
  scope: QuickbooksScope,
  transactionId: string,
) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  const row = await quickbooks.retrieveQuickbooksSyncTransaction(transactionId);

  if (row.status === "posted") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Posted transactions cannot be retried.",
    );
  }

  if (row.status === "processing") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Transaction is already processing.",
    );
  }

  const updated = await quickbooks.updateQuickbooksSyncTransactions({
    id: row.id,
    status: "pending",
    locked_at: null,
    available_at: new Date(),
    error: null,
  });

  return {
    transaction: toReviewTransactionView(updated),
  };
}

export async function retryAllFailedReviewTransactions(scope: QuickbooksScope) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  const failed = await quickbooks.listQuickbooksSyncTransactions(
    {
      kind: REVIEW_KINDS,
      status: "error",
    },
    {
      order: { updated_at: "ASC" },
      take: 200,
    },
  );

  let retried = 0;
  for (const row of failed) {
    await quickbooks.updateQuickbooksSyncTransactions({
      id: row.id,
      status: "pending",
      locked_at: null,
      available_at: new Date(),
      error: null,
    });
    retried += 1;
  }

  return { retried };
}

export async function settleQueuedSyncResult(
  scope: QuickbooksScope,
  queueId: string,
  result: SyncReviewOutcome,
) {
  const quickbooks = scope.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  return applyOutcome(quickbooks, queueId, result);
}
