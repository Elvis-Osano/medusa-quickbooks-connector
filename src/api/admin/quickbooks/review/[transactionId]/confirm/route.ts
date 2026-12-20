import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import { confirmReviewTransaction } from "../../../../../../lib/review-queue-service";

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const transactionId = req.params.transactionId;
  const result = await confirmReviewTransaction(req.scope, transactionId);
  return res.status(200).json(result);
}
