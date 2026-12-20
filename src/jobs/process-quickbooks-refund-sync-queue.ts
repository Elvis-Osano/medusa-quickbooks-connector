import type { MedusaContainer } from "@medusajs/framework/types";

import syncQueuedQuickbooksRefundWorkflow from "../workflows/sync-queued-quickbooks-refund";
import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";

let running = false;

const maxRefundsPerRun = 10;
const refundIntervalMs = Number(
  process.env.QUICKBOOKS_SYNC_REFUND_INTERVAL_MS || 3000,
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function processQuickbooksRefundSyncQueue(
  container: MedusaContainer,
) {
  if (running) return;
  running = true;

  try {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
    await quickbooks.releaseStaleRefundSyncQueueItems();

    for (let index = 0; index < maxRefundsPerRun; index += 1) {
      const item = await quickbooks.getNextRefundSyncQueueItem();
      if (!item) break;

      try {
        await syncQueuedQuickbooksRefundWorkflow(container).run({
          input: {
            queueId: item.id,
            refundId: item.refund_id,
          },
        });
      } catch (error) {
        await quickbooks.retryRefundSyncQueueItem(
          item.id,
          error instanceof Error ? error.message : String(error),
          5 * 60 * 1000,
        );
      }

      if (index < maxRefundsPerRun - 1) {
        await sleep(refundIntervalMs);
      }
    }
  } finally {
    running = false;
  }
}

export const config = {
  name: "process-quickbooks-refund-sync-queue",
  schedule: "* * * * *",
};
