import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { syncMedusaCustomerToQuickbooks } from "../../../../../../lib/customer-sync-service"

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const customerId = req.params.customerId
  const result = await syncMedusaCustomerToQuickbooks(req.scope, customerId)

  return res.status(200).json(result)
}
