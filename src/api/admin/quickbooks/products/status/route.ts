import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";

import { Modules } from "@medusajs/framework/utils";

import type QuickbooksModuleService from "../../../../../modules/quickbooks/service";
import { getReadyQuickbooksConnection } from "../../../../../lib/connection";
import {
  asBoolean,
  asId,
  asNumber,
  asRecord,
  asString,
} from "../../../../../lib/qb-helpers";
import {
  findQuickbooksItems,
  getBaseUrl,
  getQuickbooksConfig,
} from "../../../../../lib/quickbooks";

type ProductVariantSummary = {
  id: string | null;
  title: string | null;
  sku: string | null;
  quickbooks_item_id: string | null;
  quickbooks_active: boolean | null;
  quickbooks_type: string | null;
  quickbooks_unit_price: number | null;
  availability: string[];
};

type UnifiedProductRow = {
  id: string;
  medusa_product_id: string | null;
  quickbooks_item_ids: string[];
  title: string | null;
  subtitle: string | null;
  handle: string | null;
  status: string | null;
  thumbnail: string | null;
  product_type: string | null;
  collection: string | null;
  source: "medusa" | "quickbooks";
  availability: string[];
  product_tags: string[];
  sales_channels: string[];
  variant_count: number;
  matched_variant_count: number;
  unmatched_variant_count: number;
  variants: ProductVariantSummary[];
  quickbooks_name: string | null;
  quickbooks_type: string | null;
  quickbooks_active: boolean | null;
  quickbooks_updated_at: string | null;
};

const DEFAULT_LIMIT = 50;

const uniqueStrings = (values: Array<string | null | undefined>) => [
  ...new Set(values.filter((value): value is string => !!value)),
];

const getQueryLimit = (req: AuthenticatedMedusaRequest) => {
  const raw = asString(req.query.limit);

  if (!raw) {
    return DEFAULT_LIMIT;
  }

  const parsed = Number.parseInt(raw, 10);

  if (Number.isNaN(parsed) || parsed <= 0) {
    return DEFAULT_LIMIT;
  }

  return Math.min(parsed, 100);
};

const buildVariantAvailability = (input: {
  sku: string | null;
  quickbooksItem: Record<string, unknown> | null;
}) => {
  const tags = ["Medusa Variant"];

  if (input.sku) {
    tags.push("Has SKU");
  } else {
    tags.push("Missing SKU");
  }

  if (input.quickbooksItem) {
    tags.push("QuickBooks");

    if (input.quickbooksItem.Active === false) {
      tags.push("QuickBooks Inactive");
    } else {
      tags.push("QuickBooks Active");
    }
  } else {
    tags.push(input.sku ? "Missing in QuickBooks" : "Needs SKU for Sync");
  }

  return tags;
};

const buildProductAvailability = (input: {
  status: string | null;
  variantCount: number;
  matchedVariantCount: number;
  salesChannels: string[];
}) => {
  const tags = ["Medusa"];

  if (input.status === "published") {
    tags.push("Published");
  } else if (input.status) {
    tags.push(String(input.status));
  }

  if (input.variantCount === 0) {
    tags.push("No Variants");
  } else if (input.matchedVariantCount === 0) {
    tags.push("Not in QuickBooks");
  } else if (input.matchedVariantCount === input.variantCount) {
    tags.push("Synced to QuickBooks");
  } else {
    tags.push("Partially in QuickBooks");
  }

  if (input.salesChannels.length > 0) {
    tags.push("Has Sales Channels");
  }

  return tags;
};

const emptyMedusaVariant = (
  variant: Record<string, unknown>,
): ProductVariantSummary => ({
  id: asString(variant.id),
  title: asString(variant.title),
  sku: asString(variant.sku),
  quickbooks_item_id: null,
  quickbooks_active: null,
  quickbooks_type: null,
  quickbooks_unit_price: null,
  availability: buildVariantAvailability({
    sku: asString(variant.sku),
    quickbooksItem: null,
  }),
});

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const limit = getQueryLimit(req);
  const config = getQuickbooksConfig(getBaseUrl(req));
  const productModuleService = req.scope.resolve(Modules.PRODUCT);

  const [medusaProducts, medusaCount] =
    await productModuleService.listAndCountProducts(
      {},
      {
        take: limit,
        order: { created_at: "DESC" },
        relations: ["variants", "images", "tags", "type", "collection"],
      },
    );

  const medusaRowsBase = medusaProducts.map((product) => {
    const productRecord = asRecord(product) || {};
    const variants = (
      Array.isArray(productRecord.variants) ? productRecord.variants : []
    )
      .map((variant) => asRecord(variant))
      .filter((variant): variant is Record<string, unknown> => !!variant);
    const images = Array.isArray(productRecord.images)
      ? productRecord.images
      : [];
    const tags = Array.isArray(productRecord.tags) ? productRecord.tags : [];
    const salesChannels = Array.isArray(productRecord.sales_channels)
      ? productRecord.sales_channels
      : [];

    return {
      product: productRecord,
      variants,
      images,
      medusaTags: uniqueStrings(
        tags.map(
          (tag) =>
            asString(asRecord(tag)?.value) || asString(asRecord(tag)?.name),
        ),
      ),
      salesChannelNames: uniqueStrings(
        salesChannels.map((channel) => asString(asRecord(channel)?.name)),
      ),
    };
  });

  if (!config.configured) {
    const rows: UnifiedProductRow[] = medusaRowsBase.map((entry) => {
      const variants: ProductVariantSummary[] = entry.variants.map((variant) =>
        emptyMedusaVariant(variant),
      );

      return {
        id: asString(entry.product.id) || crypto.randomUUID(),
        medusa_product_id: asString(entry.product.id),
        quickbooks_item_ids: [],
        title: asString(entry.product.title),
        subtitle: asString(entry.product.subtitle),
        handle: asString(entry.product.handle),
        status: asString(entry.product.status),
        thumbnail:
          asString(entry.product.thumbnail) ||
          asString(asRecord(entry.images[0])?.url),
        product_type: asString(asRecord(entry.product.type)?.value),
        collection: asString(asRecord(entry.product.collection)?.title),
        source: "medusa",
        availability: buildProductAvailability({
          status: asString(entry.product.status),
          variantCount: variants.length,
          matchedVariantCount: 0,
          salesChannels: entry.salesChannelNames,
        }),
        product_tags: entry.medusaTags,
        sales_channels: entry.salesChannelNames,
        variant_count: variants.length,
        matched_variant_count: 0,
        unmatched_variant_count: variants.length,
        variants,
        quickbooks_name: null,
        quickbooks_type: null,
        quickbooks_active: null,
        quickbooks_updated_at: null,
      };
    });

    return res.status(200).json({
      configured: false,
      connected: false,
      missingKeys: config.missingKeys,
      environment: config.environment,
      limit,
      summary: {
        medusa_products: medusaCount,
        quickbooks_items: 0,
        matched_variants: 0,
        missing_variants: rows.reduce(
          (sum, row) => sum + row.unmatched_variant_count,
          0,
        ),
        quickbooks_only_items: 0,
      },
      rows,
    });
  }

  let connection: Awaited<
    ReturnType<QuickbooksModuleService["getConnection"]>
  > | null = null;

  try {
    ({ connection } = await getReadyQuickbooksConnection(
      req.scope,
      req.auth_context?.actor_id,
      config,
    ));
  } catch (e) {
    return res.status(200).json({
      configured: true,
      connected: false,
      environment: config.environment,
      limit,
      summary: {
        medusa_products: medusaCount,
        quickbooks_items: 0,
        matched_variants: 0,
        missing_variants: medusaRowsBase.reduce(
          (sum, row) => sum + row.variants.length,
          0,
        ),
        quickbooks_only_items: 0,
      },
      rows: [],
      quickbooks: {
        error:
          e instanceof Error
            ? e.message
            : "Unable to refresh QuickBooks token for products.",
      },
    });
  }

  if (!connection?.access_token || !connection?.realm_id) {
    return res.status(200).json({
      configured: true,
      connected: false,
      environment: config.environment,
      limit,
      summary: {
        medusa_products: medusaCount,
        quickbooks_items: 0,
        matched_variants: 0,
        missing_variants: medusaRowsBase.reduce(
          (sum, row) => sum + row.variants.length,
          0,
        ),
        quickbooks_only_items: 0,
      },
      rows: [],
    });
  }

  try {
    const quickbooksItems = await findQuickbooksItems(connection, config);

    const quickbooksItemsBySku = new Map<string, Record<string, unknown>>();
    const matchedQuickbooksItemIds = new Set<string>();

    for (const item of quickbooksItems) {
      const sku = asString(item.Sku)?.trim();

      if (!sku || quickbooksItemsBySku.has(sku)) {
        continue;
      }

      quickbooksItemsBySku.set(sku, item);
    }

    const rows: UnifiedProductRow[] = medusaRowsBase.map((entry) => {
      const variants: ProductVariantSummary[] = entry.variants.map(
        (variant) => {
          const sku = asString(variant.sku)?.trim() || null;
          const quickbooksItem = sku
            ? quickbooksItemsBySku.get(sku) || null
            : null;
          const quickbooksItemId = asId(quickbooksItem?.Id);

          if (quickbooksItemId) {
            matchedQuickbooksItemIds.add(quickbooksItemId);
          }

          return {
            id: asString(variant.id),
            title: asString(variant.title),
            sku,
            quickbooks_item_id: quickbooksItemId,
            quickbooks_active: asBoolean(quickbooksItem?.Active),
            quickbooks_type: asString(quickbooksItem?.Type),
            quickbooks_unit_price: asNumber(quickbooksItem?.UnitPrice),
            availability: buildVariantAvailability({
              sku,
              quickbooksItem,
            }),
          };
        },
      );

      const matchedVariants = variants.filter(
        (variant) => !!variant.quickbooks_item_id,
      );
      const quickbooksItemsForProduct = matchedVariants
        .map((variant) => variant.quickbooks_item_id)
        .filter((id): id is string => !!id);

      const firstQuickbooksItem =
        matchedVariants.length > 0 && matchedVariants[0].quickbooks_item_id
          ? quickbooksItems.find(
              (item) =>
                asId(item.Id) === matchedVariants[0].quickbooks_item_id,
            ) || null
          : null;

      return {
        id: asString(entry.product.id) || crypto.randomUUID(),
        medusa_product_id: asString(entry.product.id),
        quickbooks_item_ids: quickbooksItemsForProduct,
        title: asString(entry.product.title),
        subtitle: asString(entry.product.subtitle),
        handle: asString(entry.product.handle),
        status: asString(entry.product.status),
        thumbnail:
          asString(entry.product.thumbnail) ||
          asString(asRecord(entry.images[0])?.url),
        product_type: asString(asRecord(entry.product.type)?.value),
        collection: asString(asRecord(entry.product.collection)?.title),
        source: "medusa",
        availability: buildProductAvailability({
          status: asString(entry.product.status),
          variantCount: variants.length,
          matchedVariantCount: matchedVariants.length,
          salesChannels: entry.salesChannelNames,
        }),
        product_tags: entry.medusaTags,
        sales_channels: entry.salesChannelNames,
        variant_count: variants.length,
        matched_variant_count: matchedVariants.length,
        unmatched_variant_count: variants.length - matchedVariants.length,
        variants,
        quickbooks_name: asString(firstQuickbooksItem?.Name),
        quickbooks_type: asString(firstQuickbooksItem?.Type),
        quickbooks_active: asBoolean(firstQuickbooksItem?.Active),
        quickbooks_updated_at: asString(
          asRecord(firstQuickbooksItem?.MetaData)?.LastUpdatedTime,
        ),
      };
    });

    const quickbooksOnlyRows: UnifiedProductRow[] = quickbooksItems
      .filter((item) => {
        const id = asId(item.Id);
        return !!id && !matchedQuickbooksItemIds.has(id);
      })
      .map((item) => {
        const quickbooksItemId = asId(item.Id);

        return {
          id: `quickbooks-only-${quickbooksItemId || crypto.randomUUID()}`,
          medusa_product_id: null,
          quickbooks_item_ids: quickbooksItemId ? [quickbooksItemId] : [],
          title: asString(item.Name),
          subtitle: null,
          handle: null,
          status: null,
          thumbnail: null,
          product_type: null,
          collection: null,
          source: "quickbooks",
          availability: [
            "QuickBooks Only",
            item.Active === false ? "QuickBooks Inactive" : "QuickBooks Active",
          ],
          product_tags: [],
          sales_channels: [],
          variant_count: 1,
          matched_variant_count: 0,
          unmatched_variant_count: 0,
          variants: [
            {
              id: null,
              title: asString(item.Name),
              sku: asString(item.Sku),
              quickbooks_item_id: quickbooksItemId,
              quickbooks_active: asBoolean(item.Active),
              quickbooks_type: asString(item.Type),
              quickbooks_unit_price: asNumber(item.UnitPrice),
              availability: [
                "QuickBooks",
                asString(item.Sku) ? "Has SKU" : "Missing SKU",
              ],
            },
          ],
          quickbooks_name: asString(item.Name),
          quickbooks_type: asString(item.Type),
          quickbooks_active: asBoolean(item.Active),
          quickbooks_updated_at: asString(
            asRecord(item.MetaData)?.LastUpdatedTime,
          ),
        };
      });

    const combinedRows = [...rows, ...quickbooksOnlyRows];
    const matchedVariants = rows.reduce(
      (sum, row) => sum + row.matched_variant_count,
      0,
    );
    const missingVariants = rows.reduce(
      (sum, row) => sum + row.unmatched_variant_count,
      0,
    );

    return res.status(200).json({
      configured: true,
      connected: true,
      environment: connection.environment,
      realmId: connection.realm_id,
      limit,
      summary: {
        medusa_products: medusaCount,
        quickbooks_items: quickbooksItems.length,
        matched_variants: matchedVariants,
        missing_variants: missingVariants,
        quickbooks_only_items: quickbooksOnlyRows.length,
      },
      rows: combinedRows,
    });
  } catch (e) {
    return res.status(200).json({
      configured: true,
      connected: true,
      environment: connection.environment,
      realmId: connection.realm_id,
      limit,
      summary: {
        medusa_products: medusaCount,
        quickbooks_items: 0,
        matched_variants: 0,
        missing_variants: medusaRowsBase.reduce(
          (sum, row) => sum + row.variants.length,
          0,
        ),
        quickbooks_only_items: 0,
      },
      rows: [],
      quickbooks: {
        error:
          e instanceof Error
            ? e.message
            : "Unable to load QuickBooks products.",
      },
    });
  }
}
