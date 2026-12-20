/// <reference types="jest" />

import {
  buildPayoutDocNumber,
  classifyBalanceTransactionType,
  computePayoutFeeTotal,
  getPayoutImportBlock,
  isManualStripePayout,
  isPayoutBeforeImportStart,
  isPayoutConfirmBlocked,
  summarizePayoutTransactions,
  type PayoutIncludedTransaction,
} from "../payout-sync-service";
import type { StripePayoutRecord } from "../stripe-payouts-adapter";
import { stripeAmountToMajor } from "../stripe-payouts-adapter";

describe("Stripe payout helpers", () => {
  it("classifies balance transaction types", () => {
    expect(classifyBalanceTransactionType("charge")).toBe("sale");
    expect(classifyBalanceTransactionType("refund")).toBe("refund");
    expect(classifyBalanceTransactionType("stripe_fee")).toBe("fee");
    expect(classifyBalanceTransactionType("adjustment")).toBe("adjustment");
  });

  it("builds a DocNumber within QuickBooks length", () => {
    const doc = buildPayoutDocNumber("po_1a2b3c4d5e6f7g8h9i0j");
    expect(doc.startsWith("PO-")).toBe(true);
    expect(doc.length).toBeLessThanOrEqual(21);
  });

  it("converts Stripe cents to major units", () => {
    expect(stripeAmountToMajor(12345)).toBe(123.45);
  });

  it("sums processor fees from fee rows and per-txn fee fields", () => {
    const total = computePayoutFeeTotal([
      {
        id: "txn_1",
        amount: 10000,
        fee: 320,
        net: 9680,
        currency: "usd",
        type: "charge",
        created: 1,
        description: null,
        source_id: "ch_1",
        payment_intent_id: "pi_1",
        charge_id: "ch_1",
        refund_id: null,
      },
      {
        id: "txn_2",
        amount: -50,
        fee: 0,
        net: -50,
        currency: "usd",
        type: "stripe_fee",
        created: 1,
        description: "Stripe fee",
        source_id: null,
        payment_intent_id: null,
        charge_id: null,
        refund_id: null,
      },
    ]);

    expect(total).toBe(370);
  });

  it("marks payout not ready when a sale is uncategorized", () => {
    const included: PayoutIncludedTransaction[] = [
      {
        balance_transaction_id: "txn_1",
        kind: "sale",
        amount: 50,
        fee: 1.5,
        net: 48.5,
        type: "charge",
        description: null,
        payment_intent_id: "pi_1",
        charge_id: "ch_1",
        refund_id: null,
        medusa_order_id: null,
        categorized: false,
        blocker: "No Medusa order matched Stripe sale (pi_1).",
      },
      {
        balance_transaction_id: "txn_2",
        kind: "fee",
        amount: -0.5,
        fee: 0,
        net: -0.5,
        type: "stripe_fee",
        description: null,
        payment_intent_id: null,
        charge_id: null,
        refund_id: null,
        medusa_order_id: null,
        categorized: true,
        blocker: null,
      },
    ];

    const summary = summarizePayoutTransactions(included);
    expect(summary.ready).toBe(false);
    expect(summary.uncategorized).toBe(1);
    expect(summary.sales).toBe(1);
    expect(summary.fees).toBe(1);
    expect(summary.blockers[0]).toContain("No Medusa order matched");
  });

  it("is ready when all sales and refunds are categorized", () => {
    const included: PayoutIncludedTransaction[] = [
      {
        balance_transaction_id: "txn_1",
        kind: "sale",
        amount: 50,
        fee: 1.5,
        net: 48.5,
        type: "charge",
        description: null,
        payment_intent_id: "pi_1",
        charge_id: "ch_1",
        refund_id: null,
        medusa_order_id: "order_1",
        categorized: true,
        blocker: null,
      },
    ];

    expect(summarizePayoutTransactions(included).ready).toBe(true);
  });
});

function payoutFixture(
  overrides: Partial<StripePayoutRecord> = {},
): StripePayoutRecord {
  return {
    id: "po_1",
    amount: 2000,
    currency: "eur",
    status: "paid",
    arrival_date: 1,
    created: 1,
    automatic: true,
    description: null,
    failure_code: null,
    failure_message: null,
    ...overrides,
  };
}

describe("Stripe payout import guards", () => {
  it("skips manual payouts without listing balance transactions", () => {
    const payout = payoutFixture({ automatic: false });
    expect(isManualStripePayout(payout)).toBe(true);
    expect(getPayoutImportBlock(payout)).toEqual({
      skipTransactions: true,
      status: "excluded",
      error: "Manual Stripe payouts cannot be reconciled automatically.",
    });
  });

  it("marks failed payouts as error and canceled payouts as excluded", () => {
    expect(
      getPayoutImportBlock(
        payoutFixture({
          status: "failed",
          failure_message: "insufficient_funds",
        }),
      ),
    ).toEqual({
      skipTransactions: true,
      status: "error",
      error: "insufficient_funds",
    });

    expect(
      getPayoutImportBlock(payoutFixture({ status: "canceled" })),
    ).toEqual({
      skipTransactions: true,
      status: "excluded",
      error: "Stripe payout was canceled.",
    });
  });

  it("blocks confirm for posted, excluded, failed, canceled, and manual payouts", () => {
    expect(isPayoutConfirmBlocked({ status: "posted" })).toBe(true);
    expect(isPayoutConfirmBlocked({ status: "excluded" })).toBe(true);
    expect(
      isPayoutConfirmBlocked({ status: "error", stripeStatus: "failed" }),
    ).toBe(true);
    expect(
      isPayoutConfirmBlocked({ status: "pending", automatic: false }),
    ).toBe(true);
    expect(
      isPayoutConfirmBlocked({
        status: "error",
        stripeStatus: "paid",
        automatic: true,
      }),
    ).toBe(false);
  });

  it("honors the import start date", () => {
    expect(isPayoutBeforeImportStart(100, new Date(200_000))).toBe(true);
    expect(isPayoutBeforeImportStart(300, new Date(200_000))).toBe(false);
    expect(isPayoutBeforeImportStart(100, null)).toBe(false);
  });

  it("reuses one ledger identity per Stripe payout id", () => {
    const first = buildPayoutDocNumber("po_1UnoxiGz1awdNJ8lcvzkuME2");
    const second = buildPayoutDocNumber("po_1UnoxiGz1awdNJ8lcvzkuME2");
    expect(first).toBe(second);
  });
});
