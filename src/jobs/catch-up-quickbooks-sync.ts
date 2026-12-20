import type { MedusaContainer } from "@medusajs/framework/types";

import { runQuickbooksCatchUpSync } from "../lib/catch-up-sync-service";

export default async function catchUpQuickbooksSyncJob(
  container: MedusaContainer,
) {
  await runQuickbooksCatchUpSync(container);
}

export const config = {
  name: "catch-up-quickbooks-sync",
  schedule: "15 * * * *",
};
