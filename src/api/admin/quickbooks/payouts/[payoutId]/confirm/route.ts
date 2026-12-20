import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import { confirmPayoutDeposit } from "../../../../../../lib/payout-sync-service";

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const payoutId = req.params.payoutId;
  const result = await confirmPayoutDeposit(req.scope, payoutId);

  if (result.skipped) {
    return res.status(400).json(result);
  }

  return res.status(200).json(result);
}
