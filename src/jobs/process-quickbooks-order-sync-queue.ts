import type { MedusaContainer } from "@medusajs/framework/types";

import syncQueuedQuickbooksOrderWorkflow from "../workflows/sync-queued-quickbooks-order";
import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";

let running = false;

const maxOrdersPerRun = 10;
const orderIntervalMs = Number(
  process.env.QUICKBOOKS_SYNC_ORDER_INTERVAL_MS || 3000,
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function processQuickbooksOrderSyncQueue(
  container: MedusaContainer,
) {
  if (running) return;
  running = true;

  try {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
    await quickbooks.releaseStaleOrderSyncQueueItems();

    for (let index = 0; index < maxOrdersPerRun; index += 1) {
      const item = await quickbooks.getNextOrderSyncQueueItem();
      if (!item) break;

      try {
        await syncQueuedQuickbooksOrderWorkflow(container).run({
          input: {
            queueId: item.id,
            orderId: item.order_id,
          },
        });
      } catch (error) {
        await quickbooks.retryOrderSyncQueueItem(
          item.id,
          error instanceof Error ? error.message : String(error),
          5 * 60 * 1000,
        );
      }

      if (index < maxOrdersPerRun - 1) {
        await sleep(orderIntervalMs);
      }
    }
  } finally {
    running = false;
  }
}

export const config = {
  name: "process-quickbooks-order-sync-queue",
  schedule: "* * * * *",
};
