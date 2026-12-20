import { asRecord } from "./qb-helpers";

export const normalizeEmail = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

export const normalizePhone = (value: unknown) =>
  typeof value === "string" ? value.replace(/\D/g, "") : "";

export const formatPhoneForQuickbooks = (value: unknown) => {
  const digits = normalizePhone(value);

  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }

  return digits || null;
};

export const parseQuickbooksNotes = (value: unknown) => {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
};

export const buildQuickbooksNotes = (medusaCustomer: Record<string, unknown>) =>
  JSON.stringify({
    medusa_id: medusaCustomer.id || null,
    has_account: medusaCustomer.has_account ?? false,
    created_at: medusaCustomer.created_at || null,
    updated_at: medusaCustomer.updated_at || null,
    metadata: medusaCustomer.metadata || {},
  });

export const toQuickbooksCustomerPayload = (
  medusaCustomer: Record<string, unknown>,
  existingQuickbooksCustomer?: Record<string, unknown> | null,
) => {
  const payload: Record<string, unknown> = {
    Notes: buildQuickbooksNotes(medusaCustomer),
  };

  const formattedPhone = formatPhoneForQuickbooks(medusaCustomer.phone);

  payload.GivenName = medusaCustomer.first_name || undefined;
  payload.FamilyName = medusaCustomer.last_name || undefined;
  payload.CompanyName = medusaCustomer.company_name || undefined;
  payload.DisplayName =
    [medusaCustomer.first_name, medusaCustomer.last_name]
      .filter(Boolean)
      .join(" ") || medusaCustomer.email;
  payload.PrimaryEmailAddr = medusaCustomer.email
    ? { Address: medusaCustomer.email }
    : undefined;
  payload.PrimaryPhone = formattedPhone
    ? { FreeFormNumber: formattedPhone }
    : undefined;

  if (existingQuickbooksCustomer?.Id) {
    payload.Id = existingQuickbooksCustomer.Id;
    payload.SyncToken = existingQuickbooksCustomer.SyncToken;
    payload.sparse = true;
  }

  return payload;
};
