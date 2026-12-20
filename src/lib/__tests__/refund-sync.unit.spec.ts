/// <reference types="jest" />

import {
  buildRefundDocNumber,
  buildRefundLinePayload,
} from "../refund-sync-service";

describe("QuickBooks refund payload helpers", () => {
  it("builds a DocNumber within QuickBooks length and unique per refund", () => {
    const a = buildRefundDocNumber({
      prefix: "M-",
      displayId: 42,
      refundId: "refu_01ABCDEFGHIJKLMNOP",
    });
    const b = buildRefundDocNumber({
      prefix: "M-",
      displayId: 42,
      refundId: "refu_01ZYXWVUTSRQPONMLK",
    });

    expect(a.length).toBeLessThanOrEqual(21);
    expect(b.length).toBeLessThanOrEqual(21);
    expect(a).not.toBe(b);
    expect(a.startsWith("M-42R")).toBe(true);
  });

  it("builds a single refund line for the refunded amount only", () => {
    const line = buildRefundLinePayload({
      amount: 12.5,
      itemId: "item-1",
      itemName: "Default Sales",
      description: "Partial refund",
    });

    expect(line.Amount).toBe(12.5);
    expect(line.SalesItemLineDetail.Qty).toBe(1);
    expect(line.SalesItemLineDetail.UnitPrice).toBe(12.5);
    expect(line.SalesItemLineDetail.ItemRef.value).toBe("item-1");
  });
});
