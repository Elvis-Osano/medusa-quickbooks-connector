/// <reference types="jest" />

import {
  REVIEW_TAB_STATUSES,
  classifySyncReviewOutcome,
} from "../review-queue-service";

describe("QuickBooks review queue", () => {
  it("maps tabs to the merchant-facing statuses", () => {
    expect(REVIEW_TAB_STATUSES.for_review).toEqual([
      "needs_mapping",
      "ready_to_confirm",
      "error",
    ]);
    expect(REVIEW_TAB_STATUSES.categorized).toEqual(["posted"]);
    expect(REVIEW_TAB_STATUSES.excluded).toEqual(["excluded"]);
  });

  it("classifies sync outcomes for review settlement", () => {
    expect(
      classifySyncReviewOutcome({
        skipped: false,
        quickbooks_id: "1",
      }),
    ).toBe("posted");

    expect(
      classifySyncReviewOutcome({
        skipped: true,
        reason: "Ready to confirm. Auto-post is off.",
      }),
    ).toBe("ready_to_confirm");

    expect(
      classifySyncReviewOutcome({
        skipped: true,
        reason: "Required QuickBooks mappings are missing: Income account.",
      }),
    ).toBe("needs_mapping");

    expect(
      classifySyncReviewOutcome({
        skipped: true,
        reason: "Failed to sync order: throttle [intuit_tid=abc]",
      }),
    ).toBe("error");

    expect(
      classifySyncReviewOutcome({
        skipped: true,
        reason: "Order is before the import start date (2024-01-01).",
        review_status: "excluded",
      }),
    ).toBe("excluded");
  });
});
