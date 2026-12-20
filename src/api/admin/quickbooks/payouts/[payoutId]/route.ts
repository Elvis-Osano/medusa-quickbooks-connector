import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import {
  getStoredPayout,
  refreshPayout,
} from "../../../../../lib/payout-sync-service";

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const payoutId = req.params.payoutId;
  const payout = await getStoredPayout(req.scope, payoutId);
  if (!payout) {
    return res.status(404).json({ message: "Payout not found in ledger." });
  }

  return res.status(200).json({ payout });
}

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const payoutId = req.params.payoutId;
  const result = await refreshPayout(req.scope, payoutId);
  return res.status(200).json(result);
}
