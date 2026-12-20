import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { QUICKBOOKS_MODULE } from "../../../../modules/quickbooks"
import type QuickbooksModuleService from "../../../../modules/quickbooks/service"
import {
  createAuthorizationUrl,
  createOauthClient,
  createOAuthNonce,
  getBaseUrl,
  getQuickbooksConfig,
  oauthStateExpiresAt,
  signState,
} from "../../../../lib/quickbooks"

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const config = getQuickbooksConfig(getBaseUrl(req))

  if (!config.configured) {
    return res.status(400).json({
      configured: false,
      missingKeys: config.missingKeys,
      redirectUri: config.redirectUri,
      environment: config.environment,
    })
  }

  const quickbooks = req.scope.resolve<QuickbooksModuleService>(
    QUICKBOOKS_MODULE,
  )
  const nonce = createOAuthNonce()
  await quickbooks.beginOAuthState(nonce, oauthStateExpiresAt())

  const state = signState({
    nonce,
    actorId: req.auth_context?.actor_id || null,
    returnTo: "/app/quickbooks/settings",
    ts: Date.now(),
  })

  const oauthClient = createOauthClient(config)
  const url = createAuthorizationUrl(oauthClient, state)

  return res.status(200).json({
    configured: true,
    url,
    redirectUri: config.redirectUri,
    environment: config.environment,
  })
}
