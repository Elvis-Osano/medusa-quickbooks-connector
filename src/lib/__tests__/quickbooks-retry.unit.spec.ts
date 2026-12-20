/// <reference types="jest" />

import {
  enrichQuickbooksError,
  extractIntuitTid,
  formatQuickbooksErrorForStorage,
  getQuickbooksRetryDelayMs,
  isRetriableQuickbooksError,
} from "../quickbooks-retry";
import { resolveQuickbooksEnvironment } from "../quickbooks";

describe("QuickBooks retry helpers", () => {
  it("treats 429 and 5xx as retriable", () => {
    expect(
      isRetriableQuickbooksError({ response: { status: 429 } }),
    ).toBe(true);
    expect(
      isRetriableQuickbooksError({ response: { status: 503 } }),
    ).toBe(true);
    expect(
      isRetriableQuickbooksError({ response: { status: 400 } }),
    ).toBe(false);
  });

  it("extracts intuit_tid from response headers", () => {
    expect(
      extractIntuitTid({
        response: { headers: { intuit_tid: "tid-abc-123" } },
      }),
    ).toBe("tid-abc-123");
  });

  it("stores intuit_tid on enriched error messages", () => {
    const error = new Error("Throttle exceeded");
    const enriched = enrichQuickbooksError({
      ...error,
      message: error.message,
      response: { headers: { intuit_tid: "tid-9" }, status: 429 },
    });

    const stored = formatQuickbooksErrorForStorage({
      message: "Throttle exceeded",
      response: { headers: { intuit_tid: "tid-9" }, status: 429 },
    });

    expect(stored).toContain("intuit_tid=tid-9");
    expect(String((enriched as { intuit_tid?: string }).intuit_tid)).toBe(
      "tid-9",
    );
  });

  it("honors Retry-After when present", () => {
    expect(
      getQuickbooksRetryDelayMs(
        { response: { headers: { "retry-after": "12" } } },
        1,
      ),
    ).toBe(12_000);
  });

  it("uses connection environment over config for API host selection", () => {
    expect(
      resolveQuickbooksEnvironment(
        { environment: "production" },
        { environment: "sandbox" },
      ),
    ).toBe("production");
    expect(
      resolveQuickbooksEnvironment(
        { environment: "sandbox" },
        { environment: "production" },
      ),
    ).toBe("sandbox");
    expect(
      resolveQuickbooksEnvironment({}, { environment: "sandbox" }),
    ).toBe("sandbox");
  });
});
