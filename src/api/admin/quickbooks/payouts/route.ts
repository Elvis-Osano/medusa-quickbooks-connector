import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import {
  importStripePayouts,
  listStoredPayouts,
} from "../../../../lib/payout-sync-service";
import { asRecord, asString } from "../../../../lib/qb-helpers";

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const page = asRecord(req.query?.page) || {};
  const limit = Number(page?.limit) || 20;
  const offset = Number(page?.offset) || 0;
  const status = asString(asRecord(req.query)?.status);

  const { payouts, count } = await listStoredPayouts(req.scope, {
    take: limit,
    skip: offset,
    status: status || undefined,
  });

  return res.status(200).json({
    payouts,
    count,
    limit,
    offset,
    has_more: offset + payouts.length < count,
    stripe_configured: Boolean(process.env.STRIPE_API_KEY?.trim()),
  });
}

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const result = await importStripePayouts(req.scope);
  return res.status(200).json(result);
}
