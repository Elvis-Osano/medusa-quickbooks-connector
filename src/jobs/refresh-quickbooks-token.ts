import type { MedusaContainer } from "@medusajs/framework/types";

import { keepQuickbooksTokenAlive } from "../lib/catch-up-sync-service";

export default async function refreshQuickbooksTokenJob(
  container: MedusaContainer,
) {
  await keepQuickbooksTokenAlive(container);
}

export const config = {
  name: "refresh-quickbooks-token",
  schedule: "0 */12 * * *",
};
