import type { MedusaContainer } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { importStripePayouts } from "../lib/payout-sync-service";

export default async function importStripePayoutsJob(
  container: MedusaContainer,
) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
  const result = await importStripePayouts(container);
  logger.debug(
    `[quickbooks-payout-sync] daily import ${JSON.stringify({
      skipped: result.skipped,
      reason: result.skipped ? result.reason : null,
      imported: result.imported,
    })}`,
  );
}

export const config = {
  name: "import-stripe-payouts",
  // Daily at 06:00 UTC — pulls new payouts without waiting for order events.
  schedule: "0 6 * * *",
};
