import type { MedusaContainer } from "@medusajs/framework/types";
import {
  createStep,
  createWorkflow,
  StepResponse,
  WorkflowResponse,
} from "@medusajs/framework/workflows-sdk";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import { asRecord, asString } from "../lib/qb-helpers";
import { syncMedusaRefundToQuickbooks } from "../lib/refund-sync-service";
import {
  settleQueuedSyncResult,
  type SyncReviewOutcome,
} from "../lib/review-queue-service";

type SyncQueuedRefundInput = {
  queueId: string;
  refundId: string;
};

const RETRY_DELAY_MS = 5 * 60 * 1000;

const syncQueuedRefundStep = createStep(
  "sync-queued-refund",
  async (
    input: SyncQueuedRefundInput,
    { container }: { container: MedusaContainer },
  ) => {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
    const queueItem = await quickbooks.retrieveQuickbooksSyncTransaction(
      input.queueId,
    );
    const paymentId = asString(
      asRecord(queueItem.metadata)?.medusa_payment_id,
    );

    const result = (await syncMedusaRefundToQuickbooks(
      container,
      input.refundId,
      paymentId,
    )) as SyncReviewOutcome;

    if (
      result.skipped &&
      result.reason?.startsWith("Failed to sync refund:")
    ) {
      await quickbooks.retryRefundSyncQueueItem(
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

export const syncQueuedQuickbooksRefundWorkflow = createWorkflow(
  "sync-queued-quickbooks-refund",
  (input: SyncQueuedRefundInput) => {
    const result = syncQueuedRefundStep(input);
    return new WorkflowResponse(result);
  },
);

export default syncQueuedQuickbooksRefundWorkflow;
