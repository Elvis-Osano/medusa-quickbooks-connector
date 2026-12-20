import type { QuickbooksSettingsType } from "../modules/quickbooks/models/quickbooks-settings"

export type MappingGap = {
  key: string
  label: string
}

type MappingSource = Partial<
  Pick<
    QuickbooksSettingsType,
    | "quickbooks_product_income_account_id"
    | "clearing_account_id"
    | "bank_account_id"
    | "undeposited_funds_account_id"
    | "fees_account_id"
    | "refunds_account_id"
    | "adjustments_account_id"
    | "shipping_item_id"
    | "discount_item_id"
    | "default_sales_item_id"
    | "default_customer_id"
    | "quickbooks_order_tax_treatment"
    | "quickbooks_order_tax_code_id"
    | "import_start_date"
  >
> | null

const REQUIRED_MAPPINGS: Array<{
  key: keyof NonNullable<MappingSource>
  label: string
}> = [
  {
    key: "quickbooks_product_income_account_id",
    label: "Income account",
  },
  { key: "clearing_account_id", label: "Payments clearing account" },
  { key: "bank_account_id", label: "Deposit / bank account" },
  {
    key: "undeposited_funds_account_id",
    label: "Undeposited funds account",
  },
  { key: "fees_account_id", label: "Fees account" },
  { key: "refunds_account_id", label: "Refunds account" },
  { key: "adjustments_account_id", label: "Adjustments account" },
  { key: "shipping_item_id", label: "Shipping item" },
  { key: "discount_item_id", label: "Discount item" },
  { key: "default_sales_item_id", label: "Default sales item" },
  { key: "default_customer_id", label: "Default customer" },
  { key: "quickbooks_order_tax_treatment", label: "Order tax treatment" },
  { key: "import_start_date", label: "Import start date" },
]

const hasValue = (value: unknown) => {
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime())
  }

  if (typeof value === "string") {
    return value.trim().length > 0
  }

  return value != null
}

export function getSaleMappingGaps(
  settings: MappingSource,
): MappingGap[] {
  const gaps: MappingGap[] = []

  for (const field of REQUIRED_MAPPINGS) {
    if (!hasValue(settings?.[field.key])) {
      gaps.push({ key: field.key, label: field.label })
    }
  }

  if (
    settings?.quickbooks_order_tax_treatment === "exclusive" &&
    !hasValue(settings.quickbooks_order_tax_code_id)
  ) {
    gaps.push({
      key: "quickbooks_order_tax_code_id",
      label: "Default sales tax code",
    })
  }

  return gaps
}

export function assertSaleMappingsReady(settings: MappingSource) {
  const missing = getSaleMappingGaps(settings)

  return {
    ok: missing.length === 0,
    missing,
    mappingsReady: missing.length === 0,
    missingMappings: missing.map((gap) => gap.label),
  }
}

export function serializeSettingsMappings(
  settings: QuickbooksSettingsType | null,
) {
  if (!settings) {
    return {
      selectedIncomeAccountId: null,
      selectedIncomeAccountName: null,
      selectedClearingAccountId: null,
      selectedClearingAccountName: null,
      selectedBankAccountId: null,
      selectedBankAccountName: null,
      selectedUndepositedFundsAccountId: null,
      selectedUndepositedFundsAccountName: null,
      selectedFeesAccountId: null,
      selectedFeesAccountName: null,
      selectedRefundsAccountId: null,
      selectedRefundsAccountName: null,
      selectedAdjustmentsAccountId: null,
      selectedAdjustmentsAccountName: null,
      selectedShippingItemId: null,
      selectedShippingItemName: null,
      selectedDiscountItemId: null,
      selectedDiscountItemName: null,
      selectedDefaultSalesItemId: null,
      selectedDefaultSalesItemName: null,
      selectedDefaultCustomerId: null,
      selectedDefaultCustomerName: null,
      selectedImportStartDate: null,
      autoPost: true,
    }
  }

  return {
    selectedIncomeAccountId: settings.quickbooks_product_income_account_id,
    selectedIncomeAccountName: settings.quickbooks_product_income_account_name,
    selectedClearingAccountId: settings.clearing_account_id,
    selectedClearingAccountName: settings.clearing_account_name,
    selectedBankAccountId: settings.bank_account_id,
    selectedBankAccountName: settings.bank_account_name,
    selectedUndepositedFundsAccountId: settings.undeposited_funds_account_id,
    selectedUndepositedFundsAccountName:
      settings.undeposited_funds_account_name,
    selectedFeesAccountId: settings.fees_account_id,
    selectedFeesAccountName: settings.fees_account_name,
    selectedRefundsAccountId: settings.refunds_account_id,
    selectedRefundsAccountName: settings.refunds_account_name,
    selectedAdjustmentsAccountId: settings.adjustments_account_id,
    selectedAdjustmentsAccountName: settings.adjustments_account_name,
    selectedShippingItemId: settings.shipping_item_id,
    selectedShippingItemName: settings.shipping_item_name,
    selectedDiscountItemId: settings.discount_item_id,
    selectedDiscountItemName: settings.discount_item_name,
    selectedDefaultSalesItemId: settings.default_sales_item_id,
    selectedDefaultSalesItemName: settings.default_sales_item_name,
    selectedDefaultCustomerId: settings.default_customer_id,
    selectedDefaultCustomerName: settings.default_customer_name,
    selectedImportStartDate: settings.import_start_date
      ? new Date(settings.import_start_date).toISOString().slice(0, 10)
      : null,
    autoPost: settings.auto_post !== false,
  }
}

export function mapQuickbooksEntityOption(
  entity: Record<string, unknown>,
) {
  return {
    id: typeof entity.Id === "string" || typeof entity.Id === "number"
      ? String(entity.Id)
      : null,
    name: typeof entity.Name === "string" ? entity.Name : null,
    fullyQualifiedName:
      typeof entity.FullyQualifiedName === "string"
        ? entity.FullyQualifiedName
        : null,
    accountType:
      typeof entity.AccountType === "string" ? entity.AccountType : null,
    accountSubType:
      typeof entity.AccountSubType === "string" ? entity.AccountSubType : null,
    type: typeof entity.Type === "string" ? entity.Type : null,
    displayName:
      typeof entity.DisplayName === "string" ? entity.DisplayName : null,
    companyName:
      typeof entity.CompanyName === "string" ? entity.CompanyName : null,
    active: entity.Active !== false,
  }
}
