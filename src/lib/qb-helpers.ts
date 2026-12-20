import type { MedusaContainer } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

export type QuickbooksScope = MedusaContainer;

export const asRecord = (value: unknown) => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return null;
};

export const asString = (value: unknown) =>
  typeof value === "string" ? value : null;

export const asNumber = (value: unknown) =>
  typeof value === "number" ? value : null;

export const asBoolean = (value: unknown) =>
  typeof value === "boolean" ? value : null;

export const asId = (value: unknown) => {
  if (typeof value === "string" && value) {
    return value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return null;
};

export const resolveQuery = (scope: QuickbooksScope) =>
  scope.resolve(ContainerRegistrationKeys.QUERY);

export const getQuickbooksFaultError = (value: unknown) => {
  const record = asRecord(value);
  const payload =
    asRecord(record?.Fault) != null
      ? record
      : asRecord(asRecord(record?.response)?.data) ??
        asRecord(record?.data) ??
        record;
  const fault = asRecord(payload?.Fault);
  const errors = Array.isArray(fault?.Error) ? fault.Error : [];

  return asRecord(errors[0]);
};

export const isUnauthorizedQuickbooksError = (value: unknown) => {
  const record = asRecord(value);
  const response = asRecord(record?.response);
  const status =
    asNumber(record?.statusCode) ??
    asNumber(record?.status) ??
    asNumber(response?.status) ??
    asNumber(response?.statusCode);

  if (status === 401) {
    return true;
  }

  const fault = getQuickbooksFaultError(value);
  const code = asString(fault?.code) || String(asNumber(fault?.code) ?? "");
  if (code === "3200" || code === "3100") {
    return true;
  }

  const message = [
    asString(record?.message),
    asString(fault?.Message),
    asString(fault?.Detail),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return (
    message.includes("unauthorized") ||
    message.includes("authenticationfailed") ||
    message.includes("invalid_grant") ||
    message.includes("token expired")
  );
};
