/// <reference types="jest" />

import {
  buildQuickbooksTransactionPayload,
  sumQuickbooksSalesLineAmounts,
} from "../order-sync-service";

describe("QuickBooks order payload totals", () => {
  const defaultSalesItem = { id: "item-default", name: "Default Sales" };
  const shippingItem = { id: "item-ship", name: "Shipping" };
  const discountItem = { id: "item-disc", name: "Discount" };

  it("matches Medusa total for out_of_scope tax with shipping and discount", () => {
    const order = {
      id: "order_fixture_1",
      display_id: 1001,
      email: "buyer@example.com",
      tax_total: 5,
      discount_total: 2,
      shipping_subtotal: 8,
      total: 51,
      items: [
        {
          id: "li_1",
          variant_id: "variant_a",
          variant_sku: "SKU-A",
          title: "Widget",
          quantity: 2,
          unit_price: 20,
          subtotal: 40,
          total: 40,
          tax_lines: [],
        },
      ],
      shipping_methods: [
        {
          id: "sm_1",
          subtotal: 8,
          amount: 8,
          tax_lines: [],
        },
      ],
      summary: {
        tax_total: 5,
        discount_total: 2,
        shipping_total: 8,
        total: 51,
      },
    };

    const payload = buildQuickbooksTransactionPayload({
      order,
      quickbooksCustomerId: "cust_1",
      quickbooksItems: [{ Id: "qb_item_a", Sku: "SKU-A", Name: "Widget" }],
      taxSettings: {
        treatment: "out_of_scope",
        taxCodeId: null,
        taxCodeMappings: {},
      },
      docNumberPrefix: "M-",
      shippingItem,
      discountItem,
      defaultSalesItem,
      variantItemIds: new Map([["variant_a", "qb_item_a"]]),
    });

    expect(payload.DocNumber).toBe("M-1001");
    expect(sumQuickbooksSalesLineAmounts(payload)).toBe(51);
    expect(sumQuickbooksSalesLineAmounts(payload)).toBe(order.total);
  });

  it("uses inclusive line totals so QB lines equal Medusa total", () => {
    const order = {
      id: "order_fixture_2",
      display_id: 1002,
      tax_total: 4,
      discount_total: 0,
      shipping_subtotal: 10,
      shipping_total: 11,
      total: 55,
      items: [
        {
          id: "li_1",
          variant_id: "variant_b",
          variant_sku: "SKU-B",
          title: "Gadget",
          quantity: 1,
          unit_price: 40,
          subtotal: 40,
          total: 44,
          tax_lines: [{ code: "VAT", rate: 0.1 }],
        },
      ],
      shipping_methods: [
        {
          id: "sm_1",
          subtotal: 10,
          total: 11,
          amount: 10,
          tax_lines: [{ code: "VAT", rate: 0.1 }],
        },
      ],
      summary: {
        tax_total: 4,
        shipping_total: 11,
        total: 55,
      },
    };

    const payload = buildQuickbooksTransactionPayload({
      order,
      quickbooksCustomerId: "cust_1",
      quickbooksItems: [{ Id: "qb_item_b", Sku: "SKU-B", Name: "Gadget" }],
      taxSettings: {
        treatment: "inclusive",
        taxCodeId: null,
        taxCodeMappings: {},
      },
      shippingItem,
      discountItem,
      defaultSalesItem,
      variantItemIds: new Map([["variant_b", "qb_item_b"]]),
    });

    expect(sumQuickbooksSalesLineAmounts(payload)).toBe(55);
    expect(sumQuickbooksSalesLineAmounts(payload)).toBe(order.total);
  });
});
