import { InferTypeOf } from "@medusajs/framework/types"
import { model } from "@medusajs/framework/utils"

const QuickbooksSettings = model.define("quickbooks_settings", {
  id: model.id().primaryKey(),
  quickbooks_product_income_account_id: model.text().nullable(),
  quickbooks_product_income_account_name: model.text().nullable(),
  quickbooks_price_currency: model.text().nullable(),
  quickbooks_order_tax_treatment: model.text().nullable(),
  quickbooks_order_tax_code_id: model.text().nullable(),
  quickbooks_order_tax_code_name: model.text().nullable(),
  quickbooks_order_tax_code_mappings: model.json().nullable(),
  quickbooks_order_doc_number_prefix: model.text().nullable(),
  clearing_account_id: model.text().nullable(),
  clearing_account_name: model.text().nullable(),
  bank_account_id: model.text().nullable(),
  bank_account_name: model.text().nullable(),
  undeposited_funds_account_id: model.text().nullable(),
  undeposited_funds_account_name: model.text().nullable(),
  fees_account_id: model.text().nullable(),
  fees_account_name: model.text().nullable(),
  refunds_account_id: model.text().nullable(),
  refunds_account_name: model.text().nullable(),
  adjustments_account_id: model.text().nullable(),
  adjustments_account_name: model.text().nullable(),
  shipping_item_id: model.text().nullable(),
  shipping_item_name: model.text().nullable(),
  discount_item_id: model.text().nullable(),
  discount_item_name: model.text().nullable(),
  default_sales_item_id: model.text().nullable(),
  default_sales_item_name: model.text().nullable(),
  default_customer_id: model.text().nullable(),
  default_customer_name: model.text().nullable(),
  import_start_date: model.dateTime().nullable(),
  auto_post: model.boolean().default(true),
})

export default QuickbooksSettings

export type QuickbooksSettingsType = InferTypeOf<typeof QuickbooksSettings>
