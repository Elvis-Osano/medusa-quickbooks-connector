import type { MedusaContainer } from "@medusajs/framework/types";
import {
  createStep,
  createWorkflow,
  StepResponse,
  WorkflowResponse,
} from "@medusajs/framework/workflows-sdk";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import { syncMedusaOrderToQuickbooks } from "../lib/order-sync-service";
import {
  settleQueuedSyncResult,
  type SyncReviewOutcome,
} from "../lib/review-queue-service";

type SyncQueuedOrderInput = {
  queueId: string;
  orderId: string;
};

const RETRY_DELAY_MS = 5 * 60 * 1000;

const syncQueuedOrderStep = createStep(
  "sync-queued-order",
  async (
    input: SyncQueuedOrderInput,
    { container }: { container: MedusaContainer },
  ) => {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
    const result = (await syncMedusaOrderToQuickbooks(
      container,
      input.orderId,
    )) as SyncReviewOutcome;

    if (
      result.skipped &&
      result.reason?.startsWith("Failed to sync order:")
    ) {
      await quickbooks.retryOrderSyncQueueItem(
        input.queueId,
        result.reason,
        RETRY_DELAY_MS,
      );

      return new StepResponse({ queuedForRetry: true, result });
    }

    await settleQueuedSyncResult(container, input.queueId, result);
    return new StepResponse({ queuedForRetry: false, result });
  },
);

export const syncQueuedQuickbooksOrderWorkflow = createWorkflow(
  "sync-queued-quickbooks-order",
  (input: SyncQueuedOrderInput) => {
    const result = syncQueuedOrderStep(input);
    return new WorkflowResponse(result);
  },
);

export default syncQueuedQuickbooksOrderWorkflow;
