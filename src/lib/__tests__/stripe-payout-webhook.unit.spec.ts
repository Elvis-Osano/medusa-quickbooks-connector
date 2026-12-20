/// <reference types="jest" />

import Stripe from "stripe";

import { asRecord, asString } from "../qb-helpers";
import { constructStripePayoutWebhookEvent } from "../stripe-payouts-adapter";

describe("Stripe payout webhook signatures", () => {
  const secret = "whsec_test_payout_secret";
  const payload = JSON.stringify({
    id: "evt_1",
    object: "event",
    type: "payout.paid",
    data: { object: { id: "po_1", object: "payout" } },
  });

  it("accepts a valid Stripe signature", () => {
    const stripe = new Stripe("sk_test_webhook_verification");
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret,
    });

    const event = constructStripePayoutWebhookEvent({
      rawBody: payload,
      signature,
      secret,
    });

    expect(event.type).toBe("payout.paid");
    expect(asString(asRecord(event.data.object)?.id)).toBe("po_1");
  });

  it("rejects an invalid Stripe signature", () => {
    expect(() =>
      constructStripePayoutWebhookEvent({
        rawBody: payload,
        signature: "t=1,v1=deadbeef",
        secret,
      }),
    ).toThrow();
  });
});
