import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import type Stripe from "stripe";

import { handleStripePayoutWebhookEvent } from "../../../../lib/payout-sync-service";
import { constructStripePayoutWebhookEvent } from "../../../../lib/stripe-payouts-adapter";

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const secret = process.env.STRIPE_PAYOUT_WEBHOOK_SECRET?.trim();
  const signature = req.headers["stripe-signature"];
  const rawBody = req.rawBody;
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER);

  if (!secret || typeof signature !== "string" || !rawBody) {
    return res.sendStatus(401);
  }

  let event: Stripe.Event;

  try {
    event = constructStripePayoutWebhookEvent({
      rawBody,
      signature,
      secret,
    });
  } catch (error) {
    logger.warn(
      `[quickbooks-payout-webhook] signature verification failed ${JSON.stringify(
        {
          error: error instanceof Error ? error.message : error,
        },
      )}`,
    );
    return res.sendStatus(401);
  }

  const result = await handleStripePayoutWebhookEvent(req.scope, event);
  logger.debug(
    `[quickbooks-payout-webhook] handled ${JSON.stringify({
      type: event.type,
      skipped: result.skipped,
      reason: result.skipped ? result.reason : null,
      stripe_payout_id: result.skipped
        ? null
        : result.payout.stripe_payout_id,
    })}`,
  );
  return res.status(200).json({ received: true, ...result });
}
