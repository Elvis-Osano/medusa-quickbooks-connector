import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import {
  getReviewQueueCounts,
  listReviewTransactions,
  retryAllFailedReviewTransactions,
  type ReviewTab,
} from "../../../../lib/review-queue-service";

const asTab = (value: unknown): ReviewTab => {
  if (
    value === "for_review" ||
    value === "categorized" ||
    value === "excluded"
  ) {
    return value;
  }

  return "for_review";
};

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const tab = asTab(req.query?.tab);
  const limit = Number(req.query?.limit ?? 50);
  const offset = Number(req.query?.offset ?? 0);

  const [list, counts] = await Promise.all([
    listReviewTransactions(req.scope, {
      tab,
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    }),
    getReviewQueueCounts(req.scope),
  ]);

  return res.status(200).json({
    ...list,
    counts,
  });
}

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  if (body.action === "retry_failed") {
    const result = await retryAllFailedReviewTransactions(req.scope);
    return res.status(200).json(result);
  }

  return res.status(400).json({
    message: 'Unsupported action. Use action: "retry_failed".',
  });
}
