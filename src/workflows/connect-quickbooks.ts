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
  companyDisplayName,
  getCompanyInfo,
  getQuickbooksConfig,
  toStoredConnection,
} from "../lib/quickbooks"

type ConnectQuickbooksInput = {
  token: Parameters<typeof toStoredConnection>[0]
  actorId?: string | null
}

const connectQuickbooksStep = createStep(
  "connect-quickbooks",
  async (
    input: ConnectQuickbooksInput,
    { container }: { container: MedusaContainer },
  ) => {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE)
    const stored = toStoredConnection(input.token, input.actorId)
    let connection = await quickbooks.upsertConnection({
      ...stored,
      oauth_state: null,
      oauth_state_expires_at: null,
    })

    try {
      const company = await getCompanyInfo(connection, getQuickbooksConfig())
      const companyName = companyDisplayName(company)

      if (companyName) {
        connection = await quickbooks.upsertConnection({
          environment: connection.environment,
          realm_id: connection.realm_id,
          access_token: connection.access_token,
          refresh_token: connection.refresh_token,
          expires_at: connection.expires_at
            ? new Date(connection.expires_at)
            : null,
          company_name: companyName,
          status: "connected",
          connected_at: connection.connected_at
            ? new Date(connection.connected_at)
            : stored.connected_at,
          updated_by: input.actorId ?? null,
        })
      }
    } catch (error) {
      const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
      logger.warn(
        `[quickbooks-connect] connected but CompanyInfo fetch failed ${JSON.stringify(
          {
            message:
              error instanceof Error ? error.message : "Unknown company error",
          },
        )}`,
      )
    }

    return new StepResponse(connection)
  },
)

export const connectQuickbooksWorkflow = createWorkflow(
  "connect-quickbooks",
  (input: ConnectQuickbooksInput) => {
    const connection = connectQuickbooksStep(input)
    return new WorkflowResponse(connection)
  },
)

export default connectQuickbooksWorkflow
