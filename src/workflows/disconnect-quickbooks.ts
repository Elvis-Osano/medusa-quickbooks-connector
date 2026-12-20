import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  createStep,
  createWorkflow,
  StepResponse,
  WorkflowResponse,
} from "@medusajs/framework/workflows-sdk"

import { QUICKBOOKS_MODULE } from "../modules/quickbooks"
import type QuickbooksModuleService from "../modules/quickbooks/service"
import {
  createOauthClient,
  getQuickbooksConfig,
} from "../lib/quickbooks"

type DisconnectQuickbooksInput = {
  actorId?: string | null
}

const disconnectQuickbooksStep = createStep(
  "disconnect-quickbooks",
  async (
    input: DisconnectQuickbooksInput,
    { container }: { container: MedusaContainer },
  ) => {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE)
    const connection = await quickbooks.getConnection()
    let revoked = false

    if (
      connection &&
      (connection.access_token || connection.refresh_token)
    ) {
      const config = getQuickbooksConfig()

      if (config.configured) {
        try {
          const oauthClient = createOauthClient(config)
          oauthClient.setToken({
            access_token: connection.access_token || undefined,
            refresh_token: connection.refresh_token || undefined,
          })
          await oauthClient.revoke()
          revoked = true
        } catch (error) {
          const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
          logger.warn(
            `[quickbooks-disconnect] token revoke failed ${JSON.stringify({
              message:
                error instanceof Error ? error.message : "Unknown revoke error",
            })}`,
          )
        }
      }
    }

    await quickbooks.clearConnection(input.actorId)

    return new StepResponse({ connected: false as const, revoked })
  },
)

export const disconnectQuickbooksWorkflow = createWorkflow(
  "disconnect-quickbooks",
  (input: DisconnectQuickbooksInput) => {
    const result = disconnectQuickbooksStep(input)
    return new WorkflowResponse(result)
  },
)

export default disconnectQuickbooksWorkflow
