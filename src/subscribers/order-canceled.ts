import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { voidUnpaidQuickbooksInvoiceForCanceledOrder } from "../lib/order-sync-service";

export default async function orderCanceledHandler({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const result = await voidUnpaidQuickbooksInvoiceForCanceledOrder(
    container,
    data.id,
  );

  const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
  logger.debug(
    `[quickbooks-order-sync] medusa->quickbooks canceled ${JSON.stringify(result)}`,
  );
}

export const config: SubscriberConfig = {
  event: "order.canceled",
  context: {
    subscriberId: "quickbooks-order-canceled",
  },
};
