import { MedusaError } from "@medusajs/framework/utils";
import Stripe from "stripe";

export type StripePayoutRecord = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  arrival_date: number;
  created: number;
  automatic: boolean;
  description: string | null;
  failure_code: string | null;
  failure_message: string | null;
};

export type StripeBalanceTransactionRecord = {
  id: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  type: string;
  created: number;
  description: string | null;
  source_id: string | null;
  payment_intent_id: string | null;
  charge_id: string | null;
  refund_id: string | null;
};

const centsToMajor = (cents: number) => Math.round(cents) / 100;

export function stripeAmountToMajor(cents: number) {
  return centsToMajor(cents);
}

function getStripeClient(apiKey = process.env.STRIPE_API_KEY?.trim()) {
  if (!apiKey) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "STRIPE_API_KEY is not configured. Set a Stripe secret key to import payouts.",
    );
  }

  return new Stripe(apiKey);
}

function toPayoutRecord(payout: Stripe.Payout): StripePayoutRecord {
  return {
    id: payout.id,
    amount: payout.amount,
    currency: payout.currency,
    status: payout.status,
    arrival_date: payout.arrival_date,
    created: payout.created,
    automatic: payout.automatic,
    description: payout.description,
    failure_code: payout.failure_code,
    failure_message: payout.failure_message,
  };
}

export function constructStripePayoutWebhookEvent(input: {
  rawBody: string | Buffer;
  signature: string;
  secret: string;
}): Stripe.Event {
  return Stripe.webhooks.constructEvent(
    input.rawBody,
    input.signature,
    input.secret,
  );
}

function extractExpandedIds(source: unknown) {
  let paymentIntentId: string | null = null;
  let chargeId: string | null = null;
  let refundId: string | null = null;
  let sourceId: string | null = null;

  if (!source) {
    return { paymentIntentId, chargeId, refundId, sourceId };
  }

  if (typeof source === "string") {
    sourceId = source;
    if (source.startsWith("ch_")) chargeId = source;
    if (source.startsWith("re_")) refundId = source;
    if (source.startsWith("pi_")) paymentIntentId = source;
    return { paymentIntentId, chargeId, refundId, sourceId };
  }

  if (typeof source !== "object") {
    return { paymentIntentId, chargeId, refundId, sourceId };
  }

  const record = source as {
    id?: string;
    object?: string;
    payment_intent?: string | { id?: string } | null;
    charge?: string | { id?: string; payment_intent?: string | { id?: string } | null } | null;
  };

  sourceId = record.id || null;

  if (record.object === "charge") {
    chargeId = record.id || null;
    const pi = record.payment_intent;
    paymentIntentId = typeof pi === "string" ? pi : pi?.id || null;
  } else if (record.object === "refund") {
    refundId = record.id || null;
    const charge = record.charge;
    chargeId = typeof charge === "string" ? charge : charge?.id || null;
    if (charge && typeof charge !== "string") {
      const pi = charge.payment_intent;
      paymentIntentId = typeof pi === "string" ? pi : pi?.id || null;
    }
  } else if (record.object === "payment_intent") {
    paymentIntentId = record.id || null;
  }

  return { paymentIntentId, chargeId, refundId, sourceId };
}

function toBalanceTransactionRecord(
  txn: Stripe.BalanceTransaction,
): StripeBalanceTransactionRecord {
  const expanded = extractExpandedIds(txn.source);

  return {
    id: txn.id,
    amount: txn.amount,
    fee: txn.fee,
    net: txn.net,
    currency: txn.currency,
    type: txn.type,
    created: txn.created,
    description: txn.description,
    source_id: expanded.sourceId,
    payment_intent_id: expanded.paymentIntentId,
    charge_id: expanded.chargeId,
    refund_id: expanded.refundId,
  };
}

export async function listPayouts(input?: {
  createdGte?: number;
  arrivalDateGte?: number;
  limit?: number;
  apiKey?: string;
}): Promise<StripePayoutRecord[]> {
  const stripe = getStripeClient(input?.apiKey);
  const limit = input?.limit ?? 100;
  const payouts: StripePayoutRecord[] = [];
  let startingAfter: string | undefined;

  for (;;) {
    const page = await stripe.payouts.list({
      limit: Math.min(limit, 100),
      starting_after: startingAfter,
      ...(input?.createdGte
        ? { created: { gte: input.createdGte } }
        : input?.arrivalDateGte
          ? { arrival_date: { gte: input.arrivalDateGte } }
          : {}),
    });

    for (const payout of page.data) {
      payouts.push(toPayoutRecord(payout));
    }

    if (!page.has_more || page.data.length === 0) {
      break;
    }

    startingAfter = page.data[page.data.length - 1]?.id;
    if (!startingAfter || payouts.length >= limit) {
      break;
    }
  }

  return payouts.slice(0, limit);
}

export async function listBalanceTransactions(input: {
  payoutId: string;
  limit?: number;
  apiKey?: string;
}): Promise<StripeBalanceTransactionRecord[]> {
  const stripe = getStripeClient(input.apiKey);
  const limit = input.limit ?? 100;
  const rows: StripeBalanceTransactionRecord[] = [];
  let startingAfter: string | undefined;

  for (;;) {
    const page = await stripe.balanceTransactions.list({
      payout: input.payoutId,
      limit: Math.min(limit, 100),
      starting_after: startingAfter,
      expand: ["data.source"],
    });

    for (const txn of page.data) {
      rows.push(toBalanceTransactionRecord(txn));
    }

    if (!page.has_more || page.data.length === 0) {
      break;
    }

    startingAfter = page.data[page.data.length - 1]?.id;
    if (!startingAfter || rows.length >= limit) {
      break;
    }
  }

  return rows.slice(0, limit);
}

export async function getPayout(
  payoutId: string,
  apiKey?: string,
): Promise<StripePayoutRecord | null> {
  const stripe = getStripeClient(apiKey);

  try {
    return toPayoutRecord(await stripe.payouts.retrieve(payoutId));
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      (error as { statusCode?: number }).statusCode === 404
    ) {
      return null;
    }

    throw error;
  }
}
