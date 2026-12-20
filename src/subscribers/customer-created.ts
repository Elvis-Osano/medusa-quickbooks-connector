import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { QUICKBOOKS_MODULE } from "../modules/quickbooks"
import type QuickbooksModuleService from "../modules/quickbooks/service"

export default async function customerCreatedHandler({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const quickbooks =
    container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE)
  await quickbooks.enqueueCustomerSync(data.id)
  logger.debug(
    `[quickbooks-customer-sync] Queued customer ${data.id} for background sync`,
  )
}

export const config: SubscriberConfig = {
  event: "customer.created",
  context: {
    subscriberId: "quickbooks-customer-created",
  },
}
