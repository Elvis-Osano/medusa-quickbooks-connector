import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import { resolveOrderIdFromPayment } from "../lib/order-sync-service";

export default async function paymentCapturedHandler({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
  const orderId = await resolveOrderIdFromPayment(container, data.id);

  if (!orderId) {
    logger.debug(
      `[quickbooks-order-sync] payment.captured with no linked order ${JSON.stringify(
        { payment_id: data.id },
      )}`,
    );
    return;
  }

  const quickbooks =
    container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  await quickbooks.enqueueOrderSync(orderId);

  logger.debug(
    `[quickbooks-order-sync] queued sale from payment.captured ${JSON.stringify({
      payment_id: data.id,
      medusa_order_id: orderId,
    })}`,
  );
}

export const config: SubscriberConfig = {
  event: "payment.captured",
  context: {
    subscriberId: "quickbooks-payment-captured",
  },
};
