import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";

export default async function orderCompletedHandler({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const quickbooks =
    container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
  await quickbooks.enqueueOrderSync(data.id);

  const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
  logger.debug(
    `[quickbooks-order-sync] queued sale from order.completed ${JSON.stringify({
      medusa_order_id: data.id,
    })}`,
  );
}

export const config: SubscriberConfig = {
  event: "order.completed",
  context: {
    subscriberId: "quickbooks-order-completed",
  },
};
