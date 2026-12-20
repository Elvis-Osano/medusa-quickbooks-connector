import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import { QUICKBOOKS_MODULE } from "../../../../../modules/quickbooks";
import type QuickbooksModuleService from "../../../../../modules/quickbooks/service";
import { asRecord, asString } from "../../../../../lib/qb-helpers";

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const quickbooksService: QuickbooksModuleService =
    req.scope.resolve(QUICKBOOKS_MODULE);

  const page = asRecord(req.query?.page) || {};
  const limit = Number(page?.limit) || 20;
  const offset = Number(page?.offset) || 0;

  const filters: { medusa_order_id?: string } = {};
  const medusaOrderId = asString(asRecord(req.query)?.medusa_order_id);
  if (medusaOrderId) {
    filters.medusa_order_id = medusaOrderId;
  }

  const [links, count] = await quickbooksService.listOrderLinks(filters, {
    take: limit,
    skip: offset,
    order: { last_synced_at: "DESC" },
  });

  return res.status(200).json({
    order_links: links,
    count,
    limit,
    offset,
    has_more: offset + links.length < count,
  });
}
