import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import { retryReviewTransaction } from "../../../../../../lib/review-queue-service";

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const transactionId = req.params.transactionId;
  const result = await retryReviewTransaction(req.scope, transactionId);
  return res.status(200).json(result);
}
