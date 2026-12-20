import { logger } from "@medusajs/framework/logger";

import { getReadyQuickbooksConnection } from "./connection";
import {
  buildQuickbooksNotes,
  normalizeEmail,
  parseQuickbooksNotes,
  toQuickbooksCustomerPayload,
} from "./customer-sync";
import {
  asRecord,
  asString,
  getQuickbooksFaultError,
  resolveQuery,
  type QuickbooksScope,
} from "./qb-helpers";
import {
  createQuickbooksCustomer,
  findQuickbooksCustomers,
  getQuickbooksCustomer,
  updateQuickbooksCustomer,
} from "./quickbooks";
import { formatQuickbooksErrorForStorage } from "./quickbooks-retry";

export async function getMedusaCustomerById(
  scope: QuickbooksScope,
  customerId: string,
) {
  const query = resolveQuery(scope);
  const response = await query.graph({
    entity: "customer",
    fields: [
      "id",
      "email",
      "first_name",
      "last_name",
      "company_name",
      "phone",
      "has_account",
      "metadata",
      "created_at",
      "updated_at",
    ],
    filters: {
      id: customerId,
    },
  });

  return asRecord(response.data?.[0]);
}

export async function listMedusaCustomers(scope: QuickbooksScope) {
  const query = resolveQuery(scope);
  const response = await query.graph({
    entity: "customer",
    fields: [
      "id",
      "email",
      "first_name",
      "last_name",
      "company_name",
      "phone",
      "has_account",
      "metadata",
      "created_at",
      "updated_at",
    ],
  });

  return (response.data ?? [])
    .map((customer) => asRecord(customer))
    .filter((customer): customer is Record<string, unknown> => !!customer);
}

export const extractQuickbooksErrorMessage = (error: unknown) =>
  formatQuickbooksErrorForStorage(error);

// QuickBooks error 6240: "Duplicate Name Exists" — DisplayName must be unique
// across all customers, but different Medusa customers can share a name.
const isDuplicateNameError = (error: unknown) => {
  const faultError = getQuickbooksFaultError(error);

  if (String(faultError?.code) === "6240") {
    return true;
  }

  return extractQuickbooksErrorMessage(error)
    .toLowerCase()
    .includes("duplicate name");
};

const buildDisplayName = (medusaCustomer: Record<string, unknown>) =>
  String(
    [medusaCustomer.first_name, medusaCustomer.last_name]
      .filter(Boolean)
      .join(" ") ||
      medusaCustomer.email ||
      "",
  ).trim();

type QuickbooksMatchContext = {
  byMedusaId: Map<string, Record<string, unknown>>;
  byEmail: Map<string, Record<string, unknown>>;
  byDisplayName: Map<string, Record<string, unknown>>;
};

const registerInMatchContext = (
  context: QuickbooksMatchContext,
  quickbooksCustomer: Record<string, unknown>,
) => {
  const notes = parseQuickbooksNotes(quickbooksCustomer.Notes);

  if (typeof notes?.medusa_id === "string") {
    context.byMedusaId.set(notes.medusa_id, quickbooksCustomer);
  }

  const email = normalizeEmail(
    asRecord(quickbooksCustomer.PrimaryEmailAddr)?.Address,
  );

  if (email && !context.byEmail.has(email)) {
    context.byEmail.set(email, quickbooksCustomer);
  }

  const displayName = asString(quickbooksCustomer.DisplayName)?.trim() || "";

  if (displayName && !context.byDisplayName.has(displayName)) {
    context.byDisplayName.set(displayName, quickbooksCustomer);
  }
};

const buildQuickbooksMatchContext = (
  quickbooksCustomers: Record<string, unknown>[],
): QuickbooksMatchContext => {
  const context: QuickbooksMatchContext = {
    byMedusaId: new Map(),
    byEmail: new Map(),
    byDisplayName: new Map(),
  };

  for (const quickbooksCustomer of quickbooksCustomers) {
    registerInMatchContext(context, quickbooksCustomer);
  }

  return context;
};

export async function syncMedusaCustomerToQuickbooks(
  scope: QuickbooksScope,
  medusaCustomerId: string,
  matchContext?: QuickbooksMatchContext,
) {
  const medusaCustomer = await getMedusaCustomerById(scope, medusaCustomerId);

  if (!medusaCustomer) {
    return { skipped: true, reason: "Customer not found in Medusa." };
  }

  const email = normalizeEmail(medusaCustomer.email);

  const { quickbooksService, config, connection } =
    await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return { skipped: true, reason: "QuickBooks is not connected." };
  }

  if (!email) {
    const reason = "Customer email is required for QuickBooks sync.";
    await quickbooksService.recordNeedsMapping({
      kind: "customer_sync",
      medusaId: String(medusaCustomer.id),
      reason,
      metadata: { reason_code: "missing_email" },
    });
    return {
      skipped: true,
      needs_mapping: true,
      reason,
    };
  }

  const existingLink =
    await quickbooksService.getCustomerLinkByMedusaCustomerId(
      String(medusaCustomer.id),
    );

  const displayName = buildDisplayName(medusaCustomer);
  let quickbooksCustomer: Record<string, unknown> | null = null;

  if (existingLink?.quickbooks_customer_id) {
    quickbooksCustomer = await getQuickbooksCustomer(
      connection,
      config,
      existingLink.quickbooks_customer_id,
    );
  }

  if (!quickbooksCustomer && matchContext) {
    quickbooksCustomer =
      matchContext.byMedusaId.get(String(medusaCustomer.id)) ||
      matchContext.byEmail.get(email) ||
      null;
  } else if (!quickbooksCustomer) {
    const byEmail = await findQuickbooksCustomers(connection, config, {
      PrimaryEmailAddr: email,
    });

    quickbooksCustomer = byEmail[0] || null;
  }

  const payload = toQuickbooksCustomerPayload(
    medusaCustomer,
    quickbooksCustomer,
  );
  let syncedCustomer: Record<string, unknown> | null = null;
  let action: "created" | "updated" = quickbooksCustomer
    ? "updated"
    : "created";

  if (quickbooksCustomer) {
    syncedCustomer = await updateQuickbooksCustomer(
      connection,
      config,
      payload,
    );
  } else {
    try {
      syncedCustomer = await createQuickbooksCustomer(
        connection,
        config,
        payload,
      );
    } catch (error) {
      if (!isDuplicateNameError(error)) {
        throw error;
      }

      const reason = `QuickBooks already has a customer named "${displayName}". Review before creating a duplicate.`;
      await quickbooksService.recordNeedsMapping({
        kind: "customer_sync",
        medusaId: String(medusaCustomer.id),
        reason,
        metadata: {
          reason_code: "name_conflict",
          email,
          proposed_display_name: displayName,
        },
      });
      return {
        skipped: true,
        needs_mapping: true,
        reason,
      };
    }
  }

  if (!syncedCustomer?.Id) {
    return {
      skipped: true,
      reason: "QuickBooks did not return a persisted customer.",
    };
  }

  if (matchContext) {
    registerInMatchContext(matchContext, syncedCustomer);
  }

  await quickbooksService.upsertCustomerLink({
    medusa_customer_id: String(medusaCustomer.id),
    quickbooks_customer_id: String(syncedCustomer.Id),
    last_synced_at: new Date(),
    metadata: {
      quickbooks_display_name: syncedCustomer.DisplayName || null,
      notes: buildQuickbooksNotes(medusaCustomer),
    },
  });

  return {
    skipped: false,
    action,
    medusa_customer_id: medusaCustomer.id,
    quickbooks_customer_id: syncedCustomer.Id,
    direction: "medusa_to_quickbooks",
  };
}

export async function syncMedusaCustomersToQuickbooks(scope: QuickbooksScope) {
  const { config, connection } = await getReadyQuickbooksConnection(scope);

  if (!connection) {
    return {
      connected: false,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      items: [] as Record<string, unknown>[],
    };
  }

  const medusaCustomers = await listMedusaCustomers(scope);

  // Fetch the QuickBooks customer list once and match in memory — fetching it
  // per customer makes bulk syncs O(n²) API calls.
  let quickbooksCustomers: Record<string, unknown>[] = [];
  try {
    quickbooksCustomers = await findQuickbooksCustomers(connection, config);
  } catch (error) {
    logger.error(
      `[quickbooks-customer-sync] failed to list QuickBooks customers ${extractQuickbooksErrorMessage(error)}`,
    );
  }

  const matchContext = buildQuickbooksMatchContext(quickbooksCustomers);

  let created = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  const items: Record<string, unknown>[] = [];

  for (const medusaCustomer of medusaCustomers) {
    const medusaCustomerId = String(medusaCustomer.id);

    try {
      const result = await syncMedusaCustomerToQuickbooks(
        scope,
        medusaCustomerId,
        matchContext,
      );

      if (result.skipped) {
        skipped++;
      } else if (result.action === "created") {
        created++;
      } else {
        updated++;
      }

      items.push(result);
    } catch (error) {
      failed++;
      const reason = extractQuickbooksErrorMessage(error);

      logger.error(
        `[quickbooks-customer-sync] failed to sync customer ${JSON.stringify({
          medusa_customer_id: medusaCustomerId,
          reason,
        })}`,
      );

      items.push({
        medusa_customer_id: medusaCustomerId,
        skipped: true,
        error: true,
        reason,
      });
    }
  }

  return {
    connected: true,
    created,
    updated,
    skipped,
    failed,
    items,
  };
}
