import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { syncMedusaCustomersToQuickbooks } from "../../../../../lib/customer-sync-service"

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) {
  const result = await syncMedusaCustomersToQuickbooks(req.scope)

  res.status(200).json(result)
}
