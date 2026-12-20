import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { QUICKBOOKS_MODULE } from "../../../../modules/quickbooks"
import type QuickbooksModuleService from "../../../../modules/quickbooks/service"
import { connectQuickbooksWorkflow } from "../../../../workflows/connect-quickbooks"
import {
  createOauthClient,
  getBaseUrl,
  getQuickbooksConfig,
  verifyState,
} from "../../../../lib/quickbooks"

export const AUTHENTICATE = false

const SETTINGS_PATH = "/app/quickbooks/settings"

const redirectWithError = (res: MedusaResponse, message: string) =>
  res.redirect(
    `${SETTINGS_PATH}?quickbooks=error&message=${encodeURIComponent(message)}`,
  )

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const config = getQuickbooksConfig(getBaseUrl(req))

  if (!config.configured) {
    return redirectWithError(
      res,
      "QuickBooks is not configured on the backend.",
    )
  }

  const error = typeof req.query.error === "string" ? req.query.error : null
  const errorDescription =
    typeof req.query.error_description === "string"
      ? req.query.error_description
      : null

  if (error) {
    return redirectWithError(res, errorDescription || error)
  }

  const quickbooks = req.scope.resolve<QuickbooksModuleService>(
    QUICKBOOKS_MODULE,
  )

  try {
    const state = typeof req.query.state === "string" ? req.query.state : ""
    const payload = verifyState(state)
    await quickbooks.consumeOAuthState(payload.nonce)

    const oauthClient = createOauthClient(config)
    const callbackUrl = `${getBaseUrl(req)}${req.originalUrl || req.url}`
    const authResponse = await oauthClient.createToken(callbackUrl)
    const token = authResponse.getToken()

    await connectQuickbooksWorkflow(req.scope).run({
      input: {
        token,
        actorId: payload.actorId,
      },
    })

    return res.redirect(`${payload.returnTo}?quickbooks=connected`)
  } catch (e) {
    const message =
      e instanceof Error ? e.message : "QuickBooks connection failed."

    return redirectWithError(res, message)
  }
}
