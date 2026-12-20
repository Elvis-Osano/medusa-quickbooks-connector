import { logger } from "@medusajs/framework/logger";

import type { SyncTransactionStatus } from "../modules/quickbooks/types";
import { getReadyQuickbooksConnection } from "./connection";
import { extractQuickbooksErrorMessage } from "./customer-sync-service";
import {
  asBoolean,
  asRecord,
  asString,
  resolveQuery,
  type QuickbooksScope,
} from "./qb-helpers";
import {
  createQuickbooksDeposit,
  createQuickbooksFeeExpense,
} from "./quickbooks";
import { assertSaleMappingsReady } from "./quickbooks-mappings";
import {
  getPayout,
  listBalanceTransactions,
  listPayouts,
  stripeAmountToMajor,
  type StripeBalanceTransactionRecord,
  type StripePayoutRecord,
} from "./stripe-payouts-adapter";

export type PayoutLineKind = "sale" | "refund" | "fee" | "adjustment" | "other";

export type PayoutIncludedTransaction = {
  balance_transaction_id: string;
  kind: PayoutLineKind;
  amount: number;
  fee: number;
  net: number;
  type: string;
  description: string | null;
  payment_intent_id: string | null;
  charge_id: string | null;
  refund_id: string | null;
  medusa_order_id: string | null;
  categorized: boolean;
  blocker: string | null;
};

export type PayoutReadiness = {
  ready: boolean;
  blockers: string[];
  sales: number;
  refunds: number;
  fees: number;
  adjustments: number;
  uncategorized: number;
};

export type PayoutLedgerView = {
  id: string;
  stripe_payout_id: string;
  status: string;
  quickbooks_deposit_id: string | null;
  doc_number: string | null;
  amount: number;
  currency: string;
  arrival_date: string | null;
  ready: boolean;
  blockers: string[];
  included: PayoutIncludedTransaction[];
  summary: PayoutReadiness;
  error: string | null;
  last_synced_at: string | null;
  metadata: Record<string, unknown> | null;
};

const DOC_NUMBER_MAX = 21;

const SALE_TYPES = new Set(["charge", "payment"]);
const REFUND_TYPES = new Set(["refund", "payment_refund"]);
const FEE_TYPES = new Set(["stripe_fee", "network_cost"]);
const ADJUSTMENT_TYPES = new Set([
  "adjustment",
  "reserve_transaction",
  "reserved_funds",
]);

export function classifyBalanceTransactionType(
  type: string,
): PayoutLineKind {
  if (SALE_TYPES.has(type)) return "sale";
  if (REFUND_TYPES.has(type)) return "refund";
  if (FEE_TYPES.has(type)) return "fee";
  if (ADJUSTMENT_TYPES.has(type)) return "adjustment";
  if (type === "payout") return "other";
  return "other";
}

export function buildPayoutDocNumber(payoutId: string) {
  const stub = payoutId.replace(/^po_/, "").replace(/[^a-zA-Z0-9]/g, "");
  return `PO-${stub}`.slice(0, DOC_NUMBER_MAX);
}

export function summarizePayoutTransactions(
  included: PayoutIncludedTransaction[],
): PayoutReadiness {
  const blockers = [
    ...new Set(
      included
        .map((row) => row.blocker)
        .filter((value): value is string => !!value),
    ),
  ];

  return {
    ready: blockers.length === 0,
    blockers,
    sales: included.filter((row) => row.kind === "sale").length,
    refunds: included.filter((row) => row.kind === "refund").length,
    fees: included.filter((row) => row.kind === "fee").length,
    adjustments: included.filter((row) => row.kind === "adjustment").length,
    uncategorized: included.filter((row) => !row.categorized).length,
  };
}

export function computePayoutFeeTotal(
  transactions: StripeBalanceTransactionRecord[],
) {
  return transactions.reduce((total, txn) => {
    const kind = classifyBalanceTransactionType(txn.type);
    if (kind === "fee") {
      return total + Math.abs(txn.amount);
    }

    return total + Math.max(0, txn.fee);
  }, 0);
}

function unixToIsoDate(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

async function buildPaymentIntentOrderMap(scope: QuickbooksScope) {
  const query = resolveQuery(scope);
  const map = new Map<string, string>();
  let skip = 0;
  const take = 100;

  for (;;) {
    const { data } = await query.graph({
      entity: "payment",
      fields: [
        "id",
        "data",
        "payment_collection_id",
        "payment_collection.order.id",
      ],
      pagination: {
        skip,
        take,
        order: { created_at: "DESC" },
      },
    });

    const rows = data ?? [];
    for (const row of rows) {
      const payment = asRecord(row);
      const paymentData = asRecord(payment?.data);
      const intentId =
        asString(paymentData?.id) ||
        asString(paymentData?.payment_intent) ||
        asString(asRecord(paymentData?.payment_intent)?.id);

      const orderId = asString(
        asRecord(asRecord(payment?.payment_collection)?.order)?.id,
      );

      if (intentId && orderId) {
        map.set(intentId, orderId);
      }
    }

    if (rows.length < take) {
      break;
    }

    skip += rows.length;
    if (skip > 5000) {
      break;
    }
  }

  return map;
}

async function categorizeTransactions(
  scope: QuickbooksScope,
  transactions: StripeBalanceTransactionRecord[],
) {
  const { quickbooksService } = await getReadyQuickbooksConnection(scope);
  const intentMap = await buildPaymentIntentOrderMap(scope);
  const included: PayoutIncludedTransaction[] = [];

  for (const txn of transactions) {
    if (txn.type === "payout") {
      continue;
    }

    const kind = classifyBalanceTransactionType(txn.type);
    const amount = stripeAmountToMajor(txn.amount);
    const fee = stripeAmountToMajor(txn.fee);
    const net = stripeAmountToMajor(txn.net);

    let medusaOrderId: string | null = null;
    let categorized = true;
    let blocker: string | null = null;

    if (kind === "sale" || kind === "refund") {
      medusaOrderId = txn.payment_intent_id
        ? intentMap.get(txn.payment_intent_id) || null
        : null;

      if (!medusaOrderId) {
        categorized = false;
        blocker = `No Medusa order matched Stripe ${kind} (${txn.payment_intent_id || txn.charge_id || txn.id}).`;
      } else if (kind === "sale") {
        const orderLink =
          await quickbooksService.getOrderLinkByMedusaOrderId(medusaOrderId);
        if (
          !orderLink?.quickbooks_sales_receipt_id &&
          !orderLink?.quickbooks_invoice_id
        ) {
          categorized = false;
          blocker = `Order ${medusaOrderId} is not posted to QuickBooks yet.`;
        }
      } else {
        // Refunds: any refund mapping for this order's payment is enough when
        // we cannot resolve the exact refund id from Stripe → Medusa.
        const orderLink =
          await quickbooksService.getOrderLinkByMedusaOrderId(medusaOrderId);
        if (
          !orderLink?.quickbooks_sales_receipt_id &&
          !orderLink?.quickbooks_invoice_id
        ) {
          categorized = false;
          blocker = `Order ${medusaOrderId} has no QuickBooks sale for this refund.`;
        }
      }
    }

    if (kind === "fee" || kind === "adjustment" || kind === "other") {
      categorized = true;
    }

    included.push({
      balance_transaction_id: txn.id,
      kind,
      amount,
      fee,
      net,
      type: txn.type,
      description: txn.description,
      payment_intent_id: txn.payment_intent_id,
      charge_id: txn.charge_id,
      refund_id: txn.refund_id,
      medusa_order_id: medusaOrderId,
      categorized,
      blocker,
    });
  }

  return included;
}

export function isManualStripePayout(
  payout: Pick<StripePayoutRecord, "automatic">,
) {
  return payout.automatic === false;
}

export type PayoutImportBlock =
  | { skipTransactions: false }
  | {
      skipTransactions: true;
      status: "error" | "excluded";
      error: string;
    };

function payoutFailureReason(payout: StripePayoutRecord) {
  return (
    payout.failure_message || payout.failure_code || "Stripe payout failed."
  );
}

export function getPayoutImportBlock(
  payout: StripePayoutRecord,
): PayoutImportBlock {
  if (isManualStripePayout(payout)) {
    return {
      skipTransactions: true,
      status: "excluded",
      error: "Manual Stripe payouts cannot be reconciled automatically.",
    };
  }

  if (payout.status === "failed") {
    return {
      skipTransactions: true,
      status: "error",
      error: payoutFailureReason(payout),
    };
  }

  if (payout.status === "canceled") {
    return {
      skipTransactions: true,
      status: "excluded",
      error: "Stripe payout was canceled.",
    };
  }

  return { skipTransactions: false };
}

export function isPayoutConfirmBlocked(input: {
  status: string;
  stripeStatus?: string | null;
  automatic?: boolean | null;
}) {
  if (input.status === "posted" || input.status === "excluded") {
    return true;
  }

  if (input.automatic === false) {
    return true;
  }

  return input.stripeStatus === "failed" || input.stripeStatus === "canceled";
}

export function isPayoutBeforeImportStart(
  created: number,
  importStartDate?: Date | string | null,
) {
  if (!importStartDate) {
    return false;
  }

  const importStart = new Date(importStartDate);
  if (Number.isNaN(importStart.getTime())) {
    return false;
  }

  return created < Math.floor(importStart.getTime() / 1000);
}

function toLedgerView(row: {
  id: string;
  medusa_id: string | null;
  status: string;
  quickbooks_id: string | null;
  doc_number: string | null;
  error: string | null;
  payload: unknown;
  metadata: unknown;
  updated_at?: Date | string | null;
}): PayoutLedgerView {
  const payload = asRecord(row.payload) || {};
  const metadata = asRecord(row.metadata);
  const included = (
    Array.isArray(payload.included) ? payload.included : []
  ) as PayoutIncludedTransaction[];
  const summary =
    (asRecord(payload.summary) as PayoutReadiness | null) ||
    summarizePayoutTransactions(included);
  const confirmBlocked = isPayoutConfirmBlocked({
    status: row.status,
    stripeStatus:
      asString(payload.stripe_status) || asString(metadata?.stripe_status),
    automatic: asBoolean(payload.automatic) ?? asBoolean(metadata?.automatic),
  });

  return {
    id: row.id,
    stripe_payout_id: row.medusa_id || "",
    status: row.status,
    quickbooks_deposit_id: row.quickbooks_id,
    doc_number: row.doc_number,
    amount: Number(payload.amount ?? 0),
    currency: String(payload.currency || "usd"),
    arrival_date: asString(payload.arrival_date),
    ready: summary.ready && !confirmBlocked,
    blockers: summary.blockers || [],
    included,
    summary,
    error: row.error,
    last_synced_at: row.updated_at ? String(row.updated_at) : null,
    metadata,
  };
}

async function findPayoutLedgerRow(
  scope: QuickbooksScope,
  stripePayoutId: string,
) {
  const { quickbooksService } = await getReadyQuickbooksConnection(scope);
  return (
    await quickbooksService.listQuickbooksSyncTransactions(
      {
        kind: "deposit",
        medusa_id: stripePayoutId,
      },
      { take: 1, order: { updated_at: "DESC" } },
    )
  )[0];
}

function isPostedPayoutRow<
  T extends { status: string; quickbooks_id: string | null },
>(row: T | undefined): row is T & { quickbooks_id: string } {
  return row?.status === "posted" && !!row.quickbooks_id;
}

async function savePayoutLedgerRow(
  scope: QuickbooksScope,
  existing:
    | {
        id: string;
        quickbooks_id: string | null;
      }
    | undefined,
  input: {
    kind: "deposit";
    medusa_id: string;
    status: SyncTransactionStatus;
    doc_number: string;
    payload: Record<string, unknown>;
    error: string | null;
    available_at: Date;
    locked_at: null;
    metadata: Record<string, unknown>;
  },
) {
  const { quickbooksService } = await getReadyQuickbooksConnection(scope);
  const saved = existing
    ? await quickbooksService.updateQuickbooksSyncTransactions({
        id: existing.id,
        ...input,
        quickbooks_id: existing.quickbooks_id,
      })
    : await quickbooksService.createQuickbooksSyncTransactions(input);

  return toLedgerView(saved);
}

async function upsertPayoutLedger(
  scope: QuickbooksScope,
  payout: StripePayoutRecord,
  included: PayoutIncludedTransaction[],
  existing?: Awaited<ReturnType<typeof findPayoutLedgerRow>>,
) {
  const summary = summarizePayoutTransactions(included);
  const status = summary.ready ? "pending" : "needs_mapping";
  const payload: Record<string, unknown> = {
    amount: stripeAmountToMajor(payout.amount),
    currency: payout.currency,
    arrival_date: unixToIsoDate(payout.arrival_date),
    created: unixToIsoDate(payout.created),
    stripe_status: payout.status,
    automatic: payout.automatic,
    description: payout.description,
    fee_total:
      included
        .filter((row) => row.kind === "fee")
        .reduce((sum, row) => sum + Math.abs(row.amount), 0) +
      included
        .filter((row) => row.kind !== "fee")
        .reduce((sum, row) => sum + Math.max(0, row.fee), 0),
    included,
    summary,
  };

  const current = existing ?? (await findPayoutLedgerRow(scope, payout.id));

  if (isPostedPayoutRow(current)) {
    return toLedgerView(current);
  }

  return savePayoutLedgerRow(scope, current, {
    kind: "deposit",
    medusa_id: payout.id,
    status,
    doc_number: buildPayoutDocNumber(payout.id),
    payload,
    error: summary.ready ? null : summary.blockers.slice(0, 3).join(" "),
    available_at: new Date(),
    locked_at: null,
    metadata: {
      stripe_payout_id: payout.id,
      ready: summary.ready,
      stripe_status: payout.status,
      automatic: payout.automatic,
    },
  });
}

async function upsertBlockedPayoutLedger(
  scope: QuickbooksScope,
  payout: StripePayoutRecord,
  status: "error" | "excluded",
  error: string,
  existing?: Awaited<ReturnType<typeof findPayoutLedgerRow>>,
) {
  const current = existing ?? (await findPayoutLedgerRow(scope, payout.id));

  if (isPostedPayoutRow(current)) {
    return toLedgerView(current);
  }

  const existingPayload = asRecord(current?.payload) || {};
  const payload: Record<string, unknown> = {
    ...existingPayload,
    amount: stripeAmountToMajor(payout.amount),
    currency: payout.currency,
    arrival_date: unixToIsoDate(payout.arrival_date),
    created: unixToIsoDate(payout.created),
    stripe_status: payout.status,
    automatic: payout.automatic,
    description: payout.description,
    included: Array.isArray(existingPayload.included)
      ? existingPayload.included
      : [],
    summary: existingPayload.summary || {
      ready: false,
      blockers: [error],
      sales: 0,
      refunds: 0,
      fees: 0,
      adjustments: 0,
      uncategorized: 0,
    },
  };

  const input = {
    kind: "deposit" as const,
    medusa_id: payout.id,
    status,
    doc_number: buildPayoutDocNumber(payout.id),
    payload,
    error,
    available_at: new Date(),
    locked_at: null,
    metadata: {
      ...(asRecord(current?.metadata) || {}),
      stripe_payout_id: payout.id,
      ready: false,
      stripe_status: payout.status,
      automatic: payout.automatic,
    },
  };

  return savePayoutLedgerRow(scope, current, input);
}

async function syncPayoutToLedger(
  scope: QuickbooksScope,
  payout: StripePayoutRecord,
) {
  const existing = await findPayoutLedgerRow(scope, payout.id);

  if (isPostedPayoutRow(existing)) {
    return toLedgerView(existing);
  }

  const block = getPayoutImportBlock(payout);
  if (block.skipTransactions) {
    return upsertBlockedPayoutLedger(
      scope,
      payout,
      block.status,
      block.error,
      existing,
    );
  }

  if (existing?.status === "excluded") {
    return toLedgerView(existing);
  }

  if (existing?.status === "error") {
    const stripeStatus = asString(asRecord(existing.payload)?.stripe_status);
    if (stripeStatus === "failed" || stripeStatus === "canceled") {
      return toLedgerView(existing);
    }
  }

  const transactions = await listBalanceTransactions({
    payoutId: payout.id,
  });
  const included = await categorizeTransactions(scope, transactions);
  return upsertPayoutLedger(scope, payout, included, existing);
}

export async function importStripePayouts(
  scope: QuickbooksScope,
  options?: { limit?: number },
) {
  const { settings } = await getReadyQuickbooksConnection(scope);

  if (!process.env.STRIPE_API_KEY?.trim()) {
    return {
      skipped: true,
      reason: "STRIPE_API_KEY is not configured.",
      imported: 0,
      payouts: [],
    };
  }

  const importStart = settings?.import_start_date
    ? new Date(settings.import_start_date)
    : null;
  const createdGte =
    importStart && !Number.isNaN(importStart.getTime())
      ? Math.floor(importStart.getTime() / 1000)
      : undefined;

  const payouts = await listPayouts({
    createdGte,
    limit: options?.limit ?? 50,
  });

  const results: PayoutLedgerView[] = [];

  for (const payout of payouts) {
    results.push(await syncPayoutToLedger(scope, payout));
  }

  return {
    skipped: false,
    imported: results.length,
    payouts: results,
  };
}

export async function listStoredPayouts(
  scope: QuickbooksScope,
  options?: { take?: number; skip?: number; status?: string },
) {
  const { quickbooksService } = await getReadyQuickbooksConnection(scope);
  const filters: Record<string, unknown> = { kind: "deposit" };
  if (options?.status) {
    filters.status = options.status;
  }

  const [rows, count] = await quickbooksService.listAndCountQuickbooksSyncTransactions(
    filters,
    {
      take: options?.take ?? 20,
      skip: options?.skip ?? 0,
      order: { updated_at: "DESC" },
    },
  );

  return {
    payouts: rows.map(toLedgerView),
    count,
  };
}

export async function getStoredPayout(
  scope: QuickbooksScope,
  stripePayoutId: string,
) {
  const existing = await findPayoutLedgerRow(scope, stripePayoutId);
  return existing ? toLedgerView(existing) : null;
}

async function getImportablePayout(
  scope: QuickbooksScope,
  stripePayoutId: string,
) {
  const { settings } = await getReadyQuickbooksConnection(scope);
  const payout = await getPayout(stripePayoutId);
  if (!payout) {
    return {
      skipped: true as const,
      reason: "Stripe payout not found.",
    };
  }

  if (isPayoutBeforeImportStart(payout.created, settings?.import_start_date)) {
    return {
      skipped: true as const,
      reason: "Payout is before the QuickBooks import start date.",
    };
  }

  return { skipped: false as const, payout };
}

export async function refreshPayout(
  scope: QuickbooksScope,
  stripePayoutId: string,
) {
  const loaded = await getImportablePayout(scope, stripePayoutId);
  if (loaded.skipped) {
    return loaded;
  }

  const view = await syncPayoutToLedger(scope, loaded.payout);
  return { skipped: false as const, payout: view };
}

export async function handleStripePayoutWebhookEvent(
  scope: QuickbooksScope,
  event: {
    type: string;
    data?: { object?: unknown } | null;
  },
) {
  const payoutId = asString(asRecord(event.data?.object)?.id);
  if (!payoutId?.startsWith("po_")) {
    return {
      skipped: true as const,
      reason: "Stripe event is not a payout.",
    };
  }

  if (event.type === "payout.paid") {
    return refreshPayout(scope, payoutId);
  }

  if (event.type === "payout.failed" || event.type === "payout.canceled") {
    const loaded = await getImportablePayout(scope, payoutId);
    if (loaded.skipped) {
      return loaded;
    }

    const status = event.type === "payout.failed" ? "error" : "excluded";
    const error =
      event.type === "payout.failed"
        ? payoutFailureReason(loaded.payout)
        : "Stripe payout was canceled.";
    const view = await upsertBlockedPayoutLedger(
      scope,
      loaded.payout,
      status,
      error,
    );
    return { skipped: false as const, payout: view };
  }

  return {
    skipped: true as const,
    reason: "Ignored Stripe event.",
  };
}

export async function confirmPayoutDeposit(
  scope: QuickbooksScope,
  stripePayoutId: string,
) {
  const { config, connection, settings, quickbooksService } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return {
      skipped: true,
      reason: "QuickBooks link not found or not connected.",
    };
  }

  const mappingReadiness = assertSaleMappingsReady(settings);
  if (!mappingReadiness.ok) {
    return {
      skipped: true,
      reason: `Required QuickBooks mappings are missing: ${mappingReadiness.missingMappings.join(", ")}.`,
    };
  }

  const stored = await getStoredPayout(scope, stripePayoutId);
  if (
    stored &&
    isPayoutConfirmBlocked({
      status: stored.status,
      stripeStatus: asString(stored.metadata?.stripe_status),
      automatic: asBoolean(stored.metadata?.automatic),
    })
  ) {
    return {
      skipped: true,
      reason:
        stored.error ||
        `Payout cannot be confirmed while status is "${stored.status}".`,
      payout: stored,
    };
  }

  const refresh = await refreshPayout(scope, stripePayoutId);
  if (refresh.skipped || !refresh.payout) {
    return refresh;
  }

  const payout = refresh.payout;

  if (payout.status === "posted" && payout.quickbooks_deposit_id) {
    return {
      skipped: true,
      reason: "Payout already posted as a QuickBooks deposit.",
      payout,
    };
  }

  if (
    isPayoutConfirmBlocked({
      status: payout.status,
      stripeStatus: asString(payout.metadata?.stripe_status),
      automatic: asBoolean(payout.metadata?.automatic),
    })
  ) {
    return {
      skipped: true,
      reason:
        payout.error ||
        `Payout cannot be confirmed while status is "${payout.status}".`,
      payout,
    };
  }

  if (!payout.summary.ready) {
    return {
      skipped: true,
      reason: `Payout is not ready: ${payout.summary.blockers.join(" ")}`,
      payout,
    };
  }

  const bankAccountId = asString(settings?.bank_account_id);
  const clearingAccountId = asString(settings?.clearing_account_id);
  const feesAccountId = asString(settings?.fees_account_id);

  if (!bankAccountId || !clearingAccountId) {
    return {
      skipped: true,
      reason: "Bank and clearing accounts are required to post a deposit.",
    };
  }

  const depositAmount = payout.amount;
  const existingBeforePost = (
    await quickbooksService.listQuickbooksSyncTransactions(
      { kind: "deposit", medusa_id: stripePayoutId },
      { take: 1 },
    )
  )[0];
  const payloadFeeTotal = asRecord(existingBeforePost?.payload)?.fee_total;
  const fees = typeof payloadFeeTotal === "number" ? payloadFeeTotal : 0;
  const docNumber = payout.doc_number || buildPayoutDocNumber(stripePayoutId);

  try {
    let feeExpenseId: string | null = null;

    if (fees > 0 && feesAccountId) {
      const feeExpense = await createQuickbooksFeeExpense(connection, config, {
        PaymentType: "Cash",
        AccountRef: { value: bankAccountId },
        TxnDate: payout.arrival_date || undefined,
        PrivateNote: `Stripe fees for payout ${stripePayoutId}`,
        DocNumber: `F-${docNumber}`.slice(0, DOC_NUMBER_MAX),
        Line: [
          {
            Amount: Math.round(fees * 100) / 100,
            DetailType: "AccountBasedExpenseLineDetail",
            AccountBasedExpenseLineDetail: {
              AccountRef: { value: feesAccountId },
            },
            Description: "Stripe processor fees",
          },
        ],
      });
      feeExpenseId = asString(feeExpense?.Id);
    }

    const deposit = await createQuickbooksDeposit(connection, config, {
      DepositToAccountRef: { value: bankAccountId },
      TxnDate: payout.arrival_date || undefined,
      DocNumber: docNumber,
      PrivateNote: `Stripe payout ${stripePayoutId}`,
      Line: [
        {
          Amount: Math.round(depositAmount * 100) / 100,
          DetailType: "DepositLineDetail",
          DepositLineDetail: {
            AccountRef: { value: clearingAccountId },
          },
          Description: `Stripe payout ${stripePayoutId}`,
        },
      ],
    });

    if (!deposit?.Id) {
      return {
        skipped: true,
        reason: "QuickBooks did not return a persisted deposit.",
      };
    }

    if (!existingBeforePost) {
      return {
        skipped: true,
        reason: "Payout ledger row missing after refresh.",
      };
    }

    const updated = await quickbooksService.updateQuickbooksSyncTransactions({
      id: existingBeforePost.id,
      status: "posted",
      quickbooks_id: String(deposit.Id),
      doc_number: asString(deposit.DocNumber) || docNumber,
      error: null,
      locked_at: null,
      metadata: {
        ...(asRecord(existingBeforePost.metadata) || {}),
        quickbooks_fee_expense_id: feeExpenseId,
        posted_at: new Date().toISOString(),
        deposit_amount: depositAmount,
      },
    });

    logger.debug(
      `[quickbooks-payout-sync] deposit posted ${JSON.stringify({
        stripe_payout_id: stripePayoutId,
        quickbooks_deposit_id: deposit.Id,
        amount: depositAmount,
      })}`,
    );

    return {
      skipped: false,
      payout: toLedgerView(updated),
      quickbooks_deposit_id: asString(deposit.Id),
      quickbooks_fee_expense_id: feeExpenseId,
      deposit_amount: depositAmount,
    };
  } catch (error) {
    const errorMessage = extractQuickbooksErrorMessage(error);
    const existing = (
      await quickbooksService.listQuickbooksSyncTransactions(
        { kind: "deposit", medusa_id: stripePayoutId },
        { take: 1 },
      )
    )[0];

    if (existing) {
      await quickbooksService.updateQuickbooksSyncTransactions({
        id: existing.id,
        status: "error",
        error: errorMessage.slice(0, 2000),
      });
    }

    logger.error(
      `[quickbooks-payout-sync] failed to post deposit ${JSON.stringify({
        stripe_payout_id: stripePayoutId,
        error: errorMessage,
      })}`,
    );

    return {
      skipped: true,
      reason: `Failed to post deposit: ${errorMessage}`,
    };
  }
}
