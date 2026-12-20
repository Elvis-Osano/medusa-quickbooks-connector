import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { disconnectQuickbooksWorkflow } from "../../../../workflows/disconnect-quickbooks"

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const { result } = await disconnectQuickbooksWorkflow(req.scope).run({
    input: { actorId: req.auth_context?.actor_id },
  })

  return res.status(200).json({
    connected: false,
    revoked: result.revoked,
  })
}
