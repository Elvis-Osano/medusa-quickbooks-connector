import type { MedusaContainer } from "@medusajs/framework/types"
import {
  createStep,
  createWorkflow,
  StepResponse,
  WorkflowResponse,
} from "@medusajs/framework/workflows-sdk"

import { QUICKBOOKS_MODULE } from "../modules/quickbooks"
import type QuickbooksModuleService from "../modules/quickbooks/service"
import { syncMedusaCustomerToQuickbooks } from "../lib/customer-sync-service"

type SyncQueuedCustomerInput = {
  queueId: string
  customerId: string
}

const RETRY_DELAY_MS = 5 * 60 * 1000

const syncQueuedCustomerStep = createStep(
  "sync-queued-customer",
  async (
    input: SyncQueuedCustomerInput,
    { container }: { container: MedusaContainer },
  ) => {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE)

    try {
      const result = await syncMedusaCustomerToQuickbooks(
        container,
        input.customerId,
      )

      await quickbooks.completeCustomerSyncQueueItem(input.queueId)
      return new StepResponse({ queuedForRetry: false, result })
    } catch (error) {
      await quickbooks.retryCustomerSyncQueueItem(
        input.queueId,
        error instanceof Error ? error.message : String(error),
        RETRY_DELAY_MS,
      )
      return new StepResponse({
        queuedForRetry: true,
        result: {
          skipped: true,
          reason: error instanceof Error ? error.message : String(error),
        },
      })
    }
  },
)

export const syncQueuedQuickbooksCustomerWorkflow = createWorkflow(
  "sync-queued-quickbooks-customer",
  (input: SyncQueuedCustomerInput) => {
    const result = syncQueuedCustomerStep(input)
    return new WorkflowResponse(result)
  },
)

export default syncQueuedQuickbooksCustomerWorkflow
