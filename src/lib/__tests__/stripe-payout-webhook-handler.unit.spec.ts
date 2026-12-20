/// <reference types="jest" />

import { getReadyQuickbooksConnection } from "../connection";
import {
  handleStripePayoutWebhookEvent,
  importStripePayouts,
} from "../payout-sync-service";
import {
  getPayout,
  listBalanceTransactions,
  listPayouts,
  type StripePayoutRecord,
} from "../stripe-payouts-adapter";

jest.mock("../connection", () => ({
  getReadyQuickbooksConnection: jest.fn(),
}));

jest.mock("../stripe-payouts-adapter", () => ({
  getPayout: jest.fn(),
  listBalanceTransactions: jest.fn(),
  listPayouts: jest.fn(),
  stripeAmountToMajor: (cents: number) => Math.round(cents) / 100,
}));

type LedgerRow = {
  id: string;
  kind: "deposit";
  medusa_id: string;
  status: string;
  quickbooks_id: string | null;
  doc_number: string | null;
  payload: Record<string, unknown>;
  error: string | null;
  metadata: Record<string, unknown>;
  updated_at: string;
};

const getReadyQuickbooksConnectionMock = jest.mocked(
  getReadyQuickbooksConnection,
);
const getPayoutMock = jest.mocked(getPayout);
const listBalanceTransactionsMock = jest.mocked(listBalanceTransactions);
const listPayoutsMock = jest.mocked(listPayouts);

function payoutFixture(
  overrides: Partial<StripePayoutRecord> = {},
): StripePayoutRecord {
  return {
    id: "po_auto_1",
    amount: 2000,
    currency: "eur",
    status: "paid",
    arrival_date: 1_766_000_000,
    created: 1_766_000_000,
    automatic: true,
    description: null,
    failure_code: null,
    failure_message: null,
    ...overrides,
  };
}

const scope = {
  resolve: () => ({
    graph: async () => ({ data: [] }),
  }),
} as never;

function createLedger() {
  const rows: LedgerRow[] = [];
  let nextId = 1;

  const service = {
    listQuickbooksSyncTransactions: jest.fn(
      async (filters: { kind?: string; medusa_id?: string }) =>
        rows.filter(
          (row) =>
            (!filters.kind || row.kind === filters.kind) &&
            (!filters.medusa_id || row.medusa_id === filters.medusa_id),
        ),
    ),
    createQuickbooksSyncTransactions: jest.fn(
      async (input: Omit<LedgerRow, "id" | "updated_at" | "quickbooks_id">) => {
        const row: LedgerRow = {
          id: `txn_${nextId++}`,
          quickbooks_id: null,
          updated_at: new Date().toISOString(),
          ...input,
        };
        rows.push(row);
        return row;
      },
    ),
    updateQuickbooksSyncTransactions: jest.fn(
      async (input: Partial<LedgerRow> & { id: string }) => {
        const index = rows.findIndex((row) => row.id === input.id);
        rows[index] = {
          ...rows[index],
          ...input,
          updated_at: new Date().toISOString(),
        };
        return rows[index];
      },
    ),
    getOrderLinkByMedusaOrderId: jest.fn(async () => null),
  };

  getReadyQuickbooksConnectionMock.mockResolvedValue({
    quickbooksService: service,
    settings: { import_start_date: null },
  } as never);

  return { rows, service };
}

describe("Stripe payout webhook handling", () => {
  const originalStripeKey = process.env.STRIPE_API_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_API_KEY = "sk_test_mock";
    listBalanceTransactionsMock.mockResolvedValue([]);
  });

  afterAll(() => {
    process.env.STRIPE_API_KEY = originalStripeKey;
  });

  it("ignores unrelated Stripe events", async () => {
    await expect(
      handleStripePayoutWebhookEvent(scope, {
        type: "balance.available",
        data: { object: { id: "txn_1" } },
      }),
    ).resolves.toEqual({
      skipped: true,
      reason: "Stripe event is not a payout.",
    });
  });

  it("upserts one deposit row for duplicate payout.paid deliveries", async () => {
    const { rows, service } = createLedger();
    getPayoutMock.mockResolvedValue(payoutFixture());

    const event = {
      type: "payout.paid",
      data: { object: { id: "po_auto_1" } },
    };

    const first = await handleStripePayoutWebhookEvent(scope, event);
    const second = await handleStripePayoutWebhookEvent(scope, event);

    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.medusa_id).toBe("po_auto_1");
    expect(service.createQuickbooksSyncTransactions).toHaveBeenCalledTimes(1);
    expect(service.updateQuickbooksSyncTransactions).toHaveBeenCalledTimes(1);
  });

  it("marks failed payouts as error and canceled payouts as excluded", async () => {
    const { rows } = createLedger();
    getPayoutMock.mockResolvedValue(
      payoutFixture({
        id: "po_failed_1",
        status: "failed",
        failure_message: "insufficient_funds",
      }),
    );

    await handleStripePayoutWebhookEvent(scope, {
      type: "payout.failed",
      data: { object: { id: "po_failed_1" } },
    });

    expect(rows[0]).toMatchObject({
      medusa_id: "po_failed_1",
      status: "error",
      error: "insufficient_funds",
    });

    getPayoutMock.mockResolvedValue(
      payoutFixture({
        id: "po_canceled_1",
        status: "canceled",
      }),
    );

    await handleStripePayoutWebhookEvent(scope, {
      type: "payout.canceled",
      data: { object: { id: "po_canceled_1" } },
    });

    expect(rows[1]).toMatchObject({
      medusa_id: "po_canceled_1",
      status: "excluded",
      error: "Stripe payout was canceled.",
    });
    expect(listBalanceTransactionsMock).not.toHaveBeenCalled();
  });

  it("does not revive posted rows", async () => {
    const { rows } = createLedger();
    rows.push({
      id: "txn_posted",
      kind: "deposit",
      medusa_id: "po_auto_1",
      status: "posted",
      quickbooks_id: "qb_1",
      doc_number: "PO-auto1",
      payload: { amount: 20, currency: "eur" },
      error: null,
      metadata: {},
      updated_at: new Date().toISOString(),
    });
    getPayoutMock.mockResolvedValue(payoutFixture());

    const result = await handleStripePayoutWebhookEvent(scope, {
      type: "payout.paid",
      data: { object: { id: "po_auto_1" } },
    });

    expect(result).toMatchObject({
      skipped: false,
      payout: { status: "posted", quickbooks_deposit_id: "qb_1" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("posted");
  });

  it("skips manual payouts during import so catch-up can continue", async () => {
    const { rows } = createLedger();
    listPayoutsMock.mockResolvedValue([
      payoutFixture({ id: "po_manual_1", automatic: false }),
      payoutFixture({ id: "po_auto_1", automatic: true }),
    ]);

    const result = await importStripePayouts(scope);

    expect(result.skipped).toBe(false);
    expect(result.imported).toBe(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          medusa_id: "po_manual_1",
          status: "excluded",
          error: "Manual Stripe payouts cannot be reconciled automatically.",
        }),
        expect.objectContaining({
          medusa_id: "po_auto_1",
        }),
      ]),
    );
    expect(listBalanceTransactionsMock).toHaveBeenCalledTimes(1);
    expect(listBalanceTransactionsMock).toHaveBeenCalledWith({
      payoutId: "po_auto_1",
    });
  });
});
