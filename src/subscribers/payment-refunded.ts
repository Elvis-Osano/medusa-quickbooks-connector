import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { enqueueRefundsForPayment } from "../lib/refund-sync-service";

export default async function paymentRefundedHandler({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const result = await enqueueRefundsForPayment(container, data.id);

  const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
  logger.debug(
    `[quickbooks-refund-sync] queued from payment.refunded ${JSON.stringify(result)}`,
  );
}

export const config: SubscriberConfig = {
  event: "payment.refunded",
  context: {
    subscriberId: "quickbooks-payment-refunded",
  },
};
