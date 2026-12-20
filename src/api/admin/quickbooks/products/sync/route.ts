import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import { asRecord } from "../../../../../lib/qb-helpers";
import {
  isFullProductSyncRunning,
  syncAllMedusaProductsToQuickbooks,
  syncMedusaProductsToQuickbooks,
} from "../../../../../lib/product-sync-service";

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const body = asRecord(req.body) || {};
  const syncAll = body.sync_all === true;
  const productIds = Array.isArray(body.product_ids)
    ? body.product_ids.filter(
        (value): value is string => typeof value === "string",
      )
    : [];

  if (!syncAll && !productIds.length) {
    return res.status(400).json({
      message: "product_ids is required unless sync_all is true.",
    });
  }

  if (syncAll) {
    if (isFullProductSyncRunning()) {
      return res.status(409).json({
        message: "A full product sync is already running.",
      });
    }

    // A paced full-catalog sync can take 15+ minutes — far longer than an
    // HTTP request should live. Kick it off and report progress via logs and
    // the products status endpoint.
    void syncAllMedusaProductsToQuickbooks(req.scope);

    return res.status(202).json({
      started: true,
      message:
        "Full product sync started in the background. Progress is logged on the server; refresh the products page to see results.",
    });
  }

  const result = await syncMedusaProductsToQuickbooks(req.scope, productIds);

  res.status(200).json(result);
}
