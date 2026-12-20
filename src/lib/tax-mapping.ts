import type { MedusaContainer } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { asRecord, asString, resolveQuery } from "./qb-helpers";

/**
 * Maps the tax Medusa charged on a line (its set of tax lines) to a
 * QuickBooks sales tax code.
 *
 * A line's tax is identified by a "tax key": its tax lines as `code@rate`,
 * sorted and joined with "+" — e.g. `gst@5+hst@8` for Ontario. Lines with no
 * tax lines use `none`.
 */

export const NO_TAX_KEY = "none";

/** Tax line code used when an order is marked tax exempt. */
const EXEMPT_TAX_CODE = "exempt";

export type QuickbooksTaxCodeMapping = { id: string; name?: string | null };
export type QuickbooksTaxCodeMappings = Record<string, QuickbooksTaxCodeMapping>;

export type MedusaTaxCombination = {
  key: string;
  label: string;
  rate: number;
  source: "tax_region" | "exempt" | "none" | "order";
};

type TaxLineLike = {
  code?: unknown;
  rate?: unknown;
  description?: unknown;
  name?: unknown;
  is_default?: unknown;
  is_combinable?: unknown;
};

type TaxRegionRecord = {
  id: string;
  parent_id?: string | null;
  tax_rates?: TaxLineLike[] | null;
};

const toRate = (value: unknown) => {
  const rate = typeof value === "number" ? value : Number(value);
  return Number.isFinite(rate) ? rate : 0;
};

/** Rounds away float noise without dropping real precision (e.g. 9.975). */
const formatRate = (rate: number) => String(Math.round(rate * 10000) / 10000);

const normalizeCode = (value: unknown) =>
  (typeof value === "string" ? value : "").trim().toLowerCase() || "tax";

export function getMedusaTaxKey(taxLines: unknown): string {
  const lines = (Array.isArray(taxLines) ? taxLines : []).filter(
    (line): line is TaxLineLike => !!line && typeof line === "object",
  );

  if (!lines.length) {
    return NO_TAX_KEY;
  }

  const parts = Array.from(
    new Set(
      lines.map(
        (line) => `${normalizeCode(line.code)}@${formatRate(toRate(line.rate))}`,
      ),
    ),
  );

  return parts.sort().join("+");
}

export function getMedusaTaxKeyRate(key: string): number {
  if (key === NO_TAX_KEY) {
    return 0;
  }

  return key
    .split("+")
    .reduce((total, part) => total + toRate(part.split("@")[1]), 0);
}

export function describeMedusaTaxKey(key: string): string {
  if (key === NO_TAX_KEY) {
    return "No tax";
  }

  const parts = key.split("+").map((part) => {
    const [code, rate] = part.split("@");
    return code === EXEMPT_TAX_CODE
      ? "Tax exempt"
      : `${code.toUpperCase()} ${rate}%`;
  });
  const total = getMedusaTaxKeyRate(key);

  return parts.length > 1
    ? `${parts.join(" + ")} (${formatRate(total)}%)`
    : parts[0];
}

/**
 * Resolves the QuickBooks tax code for a Medusa tax key: the mapped code,
 * otherwise the default code (if any).
 */
export function resolveQuickbooksTaxCode(
  key: string,
  mappings: QuickbooksTaxCodeMappings | null | undefined,
  defaultTaxCodeId: string | null | undefined,
): string | null {
  return mappings?.[key]?.id || defaultTaxCodeId || null;
}

export function parseQuickbooksTaxCodeMappings(
  value: unknown,
): QuickbooksTaxCodeMappings {
  const record = asRecord(value);

  if (!record) {
    return {};
  }

  const mappings: QuickbooksTaxCodeMappings = {};
  for (const [key, entry] of Object.entries(record)) {
    const mapping = asRecord(entry);
    const id = asString(mapping?.id)?.trim() || "";
    if (key && id) {
      mappings[key] = {
        id,
        name: asString(mapping?.name),
      };
    }
  }

  return mappings;
}

/**
 * Every Medusa tax combination an order line can carry: one per tax region
 * with a default rate (combinable rates stack the parent region's default
 * rate, as Medusa's tax provider does), plus "Tax exempt" and "No tax", plus
 * any combination found on recent orders.
 */
export async function listMedusaTaxCombinations(
  scope: MedusaContainer,
): Promise<MedusaTaxCombination[]> {
  const query = resolveQuery(scope);
  const combinations = new Map<string, MedusaTaxCombination>();

  const add = (key: string, source: MedusaTaxCombination["source"]) => {
    if (!combinations.has(key)) {
      combinations.set(key, {
        key,
        label: describeMedusaTaxKey(key),
        rate: getMedusaTaxKeyRate(key),
        source,
      });
    }
  };

  try {
    const { data: regions } = await query.graph({
      entity: "tax_region",
      fields: [
        "id",
        "parent_id",
        "tax_rates.code",
        "tax_rates.name",
        "tax_rates.rate",
        "tax_rates.is_default",
        "tax_rates.is_combinable",
      ],
    });

    const typedRegions = (regions || [])
      .map((region) => asRecord(region))
      .flatMap((region) => {
        const id = asString(region?.id);
        if (!id) {
          return [];
        }

        return [
          {
            id,
            parent_id: asString(region?.parent_id),
            tax_rates: Array.isArray(region?.tax_rates)
              ? region.tax_rates.filter(
                  (rate): rate is TaxLineLike =>
                    !!rate && typeof rate === "object",
                )
              : [],
          } satisfies TaxRegionRecord,
        ];
      });
    const byId = new Map(typedRegions.map((region) => [region.id, region]));
    const defaultRate = (region?: TaxRegionRecord) =>
      (region?.tax_rates || []).find(
        (rate) =>
          rate.is_default && rate.rate !== null && rate.rate !== undefined,
      );

    for (const region of typedRegions) {
      const rate = defaultRate(region);
      if (!rate) {
        continue;
      }

      const lines: TaxLineLike[] = [rate];
      if (rate.is_combinable && region.parent_id) {
        const parentRate = defaultRate(byId.get(region.parent_id));
        if (parentRate) {
          lines.push(parentRate);
        }
      }
      add(getMedusaTaxKey(lines), "tax_region");
    }
  } catch (error) {
    scope
      .resolve(ContainerRegistrationKeys.LOGGER)
      .error(
        `[quickbooks-tax-mapping] failed to list Medusa tax regions ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
  }

  add(getMedusaTaxKey([{ code: EXEMPT_TAX_CODE, rate: 0 }]), "exempt");
  add(NO_TAX_KEY, "none");

  // Pick up combinations that exist on real orders but not (or no longer) in
  // the tax regions, e.g. a rate that was edited after orders were placed.
  try {
    const { data: orders } = await query.graph({
      entity: "order",
      fields: [
        "id",
        "items.tax_lines.code",
        "items.tax_lines.rate",
        "shipping_methods.tax_lines.code",
        "shipping_methods.tax_lines.rate",
      ],
      pagination: { take: 100, order: { created_at: "DESC" } },
    });

    for (const order of orders || []) {
      const record = asRecord(order);
      const lines = [
        ...(Array.isArray(record?.items) ? record.items : []),
        ...(Array.isArray(record?.shipping_methods)
          ? record.shipping_methods
          : []),
      ];

      for (const line of lines) {
        const lineRecord = asRecord(line);
        if (lineRecord) {
          add(getMedusaTaxKey(lineRecord.tax_lines), "order");
        }
      }
    }
  } catch (error) {
    scope
      .resolve(ContainerRegistrationKeys.LOGGER)
      .error(
        `[quickbooks-tax-mapping] failed to scan recent order taxes ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
  }

  const sourceOrder = { tax_region: 0, order: 1, exempt: 2, none: 3 };
  return Array.from(combinations.values()).sort(
    (a, b) =>
      sourceOrder[a.source] - sourceOrder[b.source] ||
      a.rate - b.rate ||
      a.label.localeCompare(b.label),
  );
}
