import type { MedusaContainer } from "@medusajs/framework/types"

import syncQueuedQuickbooksCustomerWorkflow from "../workflows/sync-queued-quickbooks-customer"
import { QUICKBOOKS_MODULE } from "../modules/quickbooks"
import type QuickbooksModuleService from "../modules/quickbooks/service"

let running = false

const maxCustomersPerRun = 10
const customerIntervalMs = Number(
  process.env.QUICKBOOKS_SYNC_CUSTOMER_INTERVAL_MS || 3000,
)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export default async function processQuickbooksCustomerSyncQueue(
  container: MedusaContainer,
) {
  if (running) return
  running = true

  try {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE)
    await quickbooks.releaseStaleCustomerSyncQueueItems()

    for (let index = 0; index < maxCustomersPerRun; index += 1) {
      const item = await quickbooks.getNextCustomerSyncQueueItem()
      if (!item) break

      try {
        await syncQueuedQuickbooksCustomerWorkflow(container).run({
          input: {
            queueId: item.id,
            customerId: item.product_id,
          },
        })
      } catch (error) {
        await quickbooks.retryCustomerSyncQueueItem(
          item.id,
          error instanceof Error ? error.message : String(error),
          5 * 60 * 1000,
        )
      }

      if (index < maxCustomersPerRun - 1) {
        await sleep(customerIntervalMs)
      }
    }
  } finally {
    running = false
  }
}

export const config = {
  name: "process-quickbooks-customer-sync-queue",
  schedule: "* * * * *",
}
