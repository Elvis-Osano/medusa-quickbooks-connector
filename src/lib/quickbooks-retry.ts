import { logger } from "@medusajs/framework/logger";

import { asNumber, asRecord, asString, getQuickbooksFaultError } from "./qb-helpers";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function extractIntuitTid(error: unknown): string | null {
  const record = asRecord(error);
  const response = asRecord(record?.response);
  const headers = asRecord(response?.headers) || asRecord(record?.headers);

  if (!headers) {
    return asString(record?.intuit_tid);
  }

  const candidates = [
    headers.intuit_tid,
    headers["intuit_tid"],
    headers["Intuit-Tid"],
    headers["intuit-tid"],
  ];

  for (const value of candidates) {
    const tid = asString(value);
    if (tid) {
      return tid;
    }
  }

  if (Array.isArray(headers.intuit_tid)) {
    return asString(headers.intuit_tid[0]);
  }

  return asString(record?.intuit_tid);
}

export function getQuickbooksHttpStatus(error: unknown): number | null {
  const record = asRecord(error);
  const response = asRecord(record?.response);

  return (
    asNumber(record?.statusCode) ??
    asNumber(record?.status) ??
    asNumber(response?.status) ??
    asNumber(response?.statusCode)
  );
}

export function isRetriableQuickbooksError(error: unknown): boolean {
  const status = getQuickbooksHttpStatus(error);

  if (status === 429) {
    return true;
  }

  if (status != null && status >= 500 && status < 600) {
    return true;
  }

  const message = [
    error instanceof Error ? error.message : "",
    asString(asRecord(error)?.message),
    asString(getQuickbooksFaultError(error)?.Message),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return (
    message.includes("429") ||
    message.includes("throttle") ||
    message.includes("rate limit") ||
    message.includes("timeout") ||
    message.includes("econnreset") ||
    message.includes("socket hang up") ||
    message.includes("503") ||
    message.includes("502") ||
    message.includes("504")
  );
}

export function getQuickbooksRetryDelayMs(
  error: unknown,
  attempt: number,
): number {
  const record = asRecord(error);
  const response = asRecord(record?.response);
  const headers = asRecord(response?.headers);
  const retryAfter = Number(headers?.["retry-after"] ?? headers?.["Retry-After"]);

  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, DEFAULT_MAX_DELAY_MS);
  }

  const exponential = DEFAULT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1);
  const jitter = Math.floor(Math.random() * 250);
  return Math.min(exponential + jitter, DEFAULT_MAX_DELAY_MS);
}

export function enrichQuickbooksError(error: unknown): unknown {
  const tid = extractIntuitTid(error);
  if (!tid) {
    return error;
  }

  if (error instanceof Error) {
    if (!error.message.includes(tid)) {
      error.message = `${error.message} [intuit_tid=${tid}]`;
    }
    const withTid = error as Error & { intuit_tid?: string };
    withTid.intuit_tid = tid;
    return withTid;
  }

  if (error && typeof error === "object") {
    return { ...asRecord(error), intuit_tid: tid };
  }

  return error;
}

export function formatQuickbooksErrorForStorage(error: unknown): string {
  const enriched = enrichQuickbooksError(error);
  const tid = extractIntuitTid(enriched);
  const fault = getQuickbooksFaultError(enriched);
  const base =
    (fault
      ? `${asString(fault.Message) || "QuickBooks request failed"}${
          asString(fault.Detail) ? `: ${asString(fault.Detail)}` : ""
        }`
      : null) ||
    (enriched instanceof Error ? enriched.message : null) ||
    "Unknown QuickBooks error";

  if (tid && !base.includes(tid)) {
    return `${base} [intuit_tid=${tid}]`.slice(0, 2000);
  }

  return base.slice(0, 2000);
}

export async function withQuickbooksRetry<T>(
  operation: () => Promise<T>,
  options?: {
    maxAttempts?: number;
    label?: string;
  },
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  let attempt = 0;

  while (true) {
    try {
      return await operation();
    } catch (error) {
      attempt += 1;

      if (!isRetriableQuickbooksError(error) || attempt >= maxAttempts) {
        throw enrichQuickbooksError(error);
      }

      const delayMs = getQuickbooksRetryDelayMs(error, attempt);
      logger.warn(
        `[quickbooks] retriable error; backing off ${JSON.stringify({
          label: options?.label,
          attempt,
          max_attempts: maxAttempts,
          delay_ms: delayMs,
          status: getQuickbooksHttpStatus(error),
          intuit_tid: extractIntuitTid(error),
        })}`,
      );
      await sleep(delayMs);
    }
  }
}
