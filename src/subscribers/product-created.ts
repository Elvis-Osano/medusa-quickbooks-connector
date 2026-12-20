import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { QUICKBOOKS_MODULE } from "../modules/quickbooks"
import type QuickbooksModuleService from "../modules/quickbooks/service"

export default async function productCreatedHandler({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const quickbooks =
    container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE)
  await quickbooks.enqueueProductSync(data.id)
  logger.debug(
    `[quickbooks-product-sync] Queued product ${data.id} for background sync`,
  )
}

export const config: SubscriberConfig = {
  event: "product.created",
  context: {
    subscriberId: "quickbooks-product-created",
  },
}
