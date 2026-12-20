import type { MedusaContainer } from "@medusajs/framework/types";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";
import { getQuickbooksConfig } from "./quickbooks";

export async function getReadyQuickbooksConnection(
  scope: MedusaContainer,
  actorId?: string | null,
  config: ReturnType<typeof getQuickbooksConfig> = getQuickbooksConfig(),
) {
  const quickbooksService: QuickbooksModuleService =
    scope.resolve(QUICKBOOKS_MODULE);

  if (!config.configured) {
    return {
      quickbooksService,
      config,
      connection: null,
      settings: null,
    };
  }

  const connection = await quickbooksService.getValidAccessToken(actorId);
  const settings = connection
    ? ((await quickbooksService.getSettings()) ?? null)
    : null;

  if (
    !connection?.access_token ||
    !connection.refresh_token ||
    !connection.realm_id
  ) {
    return {
      quickbooksService,
      config,
      connection: null,
      settings: null,
    };
  }

  return { quickbooksService, config, connection, settings };
}
