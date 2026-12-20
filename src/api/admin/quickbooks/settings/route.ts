import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { getReadyQuickbooksConnection } from "../../../../lib/connection"
import { asId, asRecord, asString } from "../../../../lib/qb-helpers"
import {
  findQuickbooksAccounts,
  findQuickbooksCustomers,
  findQuickbooksItems,
  findQuickbooksTaxCodes,
  getBaseUrl,
  getQuickbooksConfig,
} from "../../../../lib/quickbooks"
import {
  parseQuickbooksTaxCodeMappings,
  type QuickbooksTaxCodeMappings,
} from "../../../../lib/tax-mapping"
import { updateQuickbooksSettingsWorkflow } from "../../../../workflows/update-quickbooks-settings"
import type { QuickbooksSettingsType } from "../../../../modules/quickbooks/models/quickbooks-settings"

const asTrimmedString = (value: unknown) =>
  typeof value === "string" ? value.trim() : ""

const hasOwn = (body: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(body, key)

type ResolvedRef = { id: string; name: string | null }

const resolveAccount = async (
  connection: NonNullable<
    Awaited<ReturnType<typeof getReadyQuickbooksConnection>>["connection"]
  >,
  config: ReturnType<typeof getQuickbooksConfig>,
  id: string,
  accountTypes: string[],
) => {
  for (const accountType of accountTypes) {
    const accounts = await findQuickbooksAccounts(connection, config, {
      Id: id,
      AccountType: accountType,
      Active: true,
    })
    const account = accounts[0]
    const resolvedId = asId(account?.Id)

    if (resolvedId) {
      return {
        id: resolvedId,
        name: asString(account?.Name),
      } satisfies ResolvedRef
    }
  }

  return null
}

const resolveItem = async (
  connection: NonNullable<
    Awaited<ReturnType<typeof getReadyQuickbooksConnection>>["connection"]
  >,
  config: ReturnType<typeof getQuickbooksConfig>,
  id: string,
) => {
  const items = await findQuickbooksItems(connection, config, {
    Id: id,
    Active: true,
  })
  const item = items[0]
  const resolvedId = asId(item?.Id)

  if (!resolvedId) {
    return null
  }

  return {
    id: resolvedId,
    name: asString(item?.Name),
  } satisfies ResolvedRef
}

const resolveCustomer = async (
  connection: NonNullable<
    Awaited<ReturnType<typeof getReadyQuickbooksConnection>>["connection"]
  >,
  config: ReturnType<typeof getQuickbooksConfig>,
  id: string,
) => {
  const customers = await findQuickbooksCustomers(connection, config, {
    Id: id,
    Active: true,
  })
  const customer = customers[0]
  const resolvedId = asId(customer?.Id)

  if (!resolvedId) {
    return null
  }

  return {
    id: resolvedId,
    name:
      asString(customer?.DisplayName) ||
      asString(customer?.CompanyName) ||
      asString(customer?.FullyQualifiedName),
  } satisfies ResolvedRef
}

const keepOrSet = <T>(
  provided: boolean,
  next: T,
  previous: T,
): T => (provided ? next : previous)

export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const config = getQuickbooksConfig(getBaseUrl(req))

  if (!config.configured) {
    return res.status(400).json({
      message: "QuickBooks backend is not configured.",
      missingKeys: config.missingKeys,
    })
  }

  const { connection, settings } = await getReadyQuickbooksConnection(
    req.scope,
    req.auth_context?.actor_id,
    config,
  )

  if (!connection?.access_token || !connection?.realm_id) {
    return res.status(400).json({
      message: "QuickBooks is not connected.",
    })
  }

  const body = asRecord(req.body) || {}
  const incomeAccountId = asTrimmedString(
    body.quickbooks_product_income_account_id,
  )
  const clearingAccountId = asTrimmedString(body.clearing_account_id)
  const bankAccountId = asTrimmedString(body.bank_account_id)
  const undepositedFundsAccountId = asTrimmedString(
    body.undeposited_funds_account_id,
  )
  const feesAccountId = asTrimmedString(body.fees_account_id)
  const refundsAccountId = asTrimmedString(body.refunds_account_id)
  const adjustmentsAccountId = asTrimmedString(body.adjustments_account_id)
  const shippingItemId = asTrimmedString(body.shipping_item_id)
  const discountItemId = asTrimmedString(body.discount_item_id)
  const defaultSalesItemId = asTrimmedString(body.default_sales_item_id)
  const defaultCustomerId = asTrimmedString(body.default_customer_id)
  const priceCurrency = asTrimmedString(
    body.quickbooks_price_currency,
  ).toLowerCase()
  const orderTaxTreatment = asTrimmedString(
    body.quickbooks_order_tax_treatment,
  ).toLowerCase()
  const orderTaxCodeId = asTrimmedString(body.quickbooks_order_tax_code_id)
  const rawTaxCodeMappings = asRecord(body.quickbooks_order_tax_code_mappings)
  const hasDocNumberPrefix = hasOwn(body, "quickbooks_order_doc_number_prefix")
  const docNumberPrefix = asTrimmedString(
    body.quickbooks_order_doc_number_prefix,
  )
  const hasImportStartDate = hasOwn(body, "import_start_date")
  const importStartDateRaw = asTrimmedString(body.import_start_date)
  const hasAutoPost = hasOwn(body, "auto_post")
  const autoPostRaw = body.auto_post

  const mappingTouched =
    hasOwn(body, "quickbooks_product_income_account_id") ||
    hasOwn(body, "clearing_account_id") ||
    hasOwn(body, "bank_account_id") ||
    hasOwn(body, "undeposited_funds_account_id") ||
    hasOwn(body, "fees_account_id") ||
    hasOwn(body, "refunds_account_id") ||
    hasOwn(body, "adjustments_account_id") ||
    hasOwn(body, "shipping_item_id") ||
    hasOwn(body, "discount_item_id") ||
    hasOwn(body, "default_sales_item_id") ||
    hasOwn(body, "default_customer_id") ||
    hasOwn(body, "quickbooks_price_currency") ||
    hasOwn(body, "quickbooks_order_tax_treatment") ||
    hasOwn(body, "quickbooks_order_tax_code_id") ||
    !!rawTaxCodeMappings ||
    hasDocNumberPrefix ||
    hasImportStartDate ||
    hasAutoPost

  if (!mappingTouched) {
    return res.status(400).json({
      message: "Provide at least one QuickBooks setting to update.",
    })
  }

  if (priceCurrency && !/^[a-z]{3}$/.test(priceCurrency)) {
    return res.status(400).json({
      message: "quickbooks_price_currency must be a 3-letter currency code.",
    })
  }

  if (
    orderTaxTreatment &&
    !["out_of_scope", "inclusive", "exclusive"].includes(orderTaxTreatment)
  ) {
    return res.status(400).json({
      message:
        "quickbooks_order_tax_treatment must be one of: out_of_scope, inclusive, exclusive.",
    })
  }

  if (docNumberPrefix.length > 30) {
    return res.status(400).json({
      message:
        "quickbooks_order_doc_number_prefix must be 30 characters or fewer.",
    })
  }

  let importStartDate: Date | null = null
  if (hasImportStartDate && importStartDateRaw) {
    importStartDate = new Date(`${importStartDateRaw}T00:00:00.000Z`)
    if (Number.isNaN(importStartDate.getTime())) {
      return res.status(400).json({
        message: "import_start_date must be a valid YYYY-MM-DD date.",
      })
    }
  }

  let taxCodes: Record<string, unknown>[] | null = null
  const loadTaxCodes = async () =>
    (taxCodes ??= await findQuickbooksTaxCodes(connection, config))

  let taxCodeMappings: QuickbooksTaxCodeMappings | null = null
  if (rawTaxCodeMappings) {
    const requested = Object.entries(rawTaxCodeMappings)
      .map(([key, value]) => [key.trim(), asTrimmedString(value)] as const)
      .filter(([key, id]) => key && id)

    if (requested.some(([key]) => key.length > 200)) {
      return res.status(400).json({
        message: "quickbooks_order_tax_code_mappings has an invalid tax key.",
      })
    }

    const availableCodes = requested.length ? await loadTaxCodes() : []
    taxCodeMappings = {}

    for (const [key, id] of requested) {
      const code = availableCodes.find(
        (candidate) => String(candidate.Id) === id,
      )

      if (!code?.Id) {
        return res.status(400).json({
          message: `QuickBooks sales tax code ${id} (mapped to ${key}) was not found.`,
        })
      }

      taxCodeMappings[key] = {
        id: String(code.Id),
        name: asString(code.Name),
      }
    }
  }

  let taxCode: ResolvedRef | null = null
  if (orderTaxCodeId) {
    const availableTaxCodes = await loadTaxCodes()
    const match = availableTaxCodes.find(
      (code) => String(code.Id) === orderTaxCodeId,
    )
    const id = asId(match?.Id)

    if (!id) {
      return res.status(400).json({
        message: "Selected QuickBooks sales tax code was not found.",
      })
    }

    taxCode = { id, name: asString(match?.Name) }
  }

  const incomeAccount = incomeAccountId
    ? await resolveAccount(connection, config, incomeAccountId, ["Income"])
    : null
  if (incomeAccountId && !incomeAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks income account was not found.",
    })
  }

  const clearingAccount = clearingAccountId
    ? await resolveAccount(connection, config, clearingAccountId, [
        "Other Current Asset",
        "Bank",
      ])
    : null
  if (clearingAccountId && !clearingAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks clearing account was not found.",
    })
  }

  const bankAccount = bankAccountId
    ? await resolveAccount(connection, config, bankAccountId, ["Bank"])
    : null
  if (bankAccountId && !bankAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks bank account was not found.",
    })
  }

  const undepositedFundsAccount = undepositedFundsAccountId
    ? await resolveAccount(connection, config, undepositedFundsAccountId, [
        "Other Current Asset",
        "Bank",
      ])
    : null
  if (undepositedFundsAccountId && !undepositedFundsAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks undeposited funds account was not found.",
    })
  }

  const feesAccount = feesAccountId
    ? await resolveAccount(connection, config, feesAccountId, [
        "Expense",
        "Cost of Goods Sold",
      ])
    : null
  if (feesAccountId && !feesAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks fees account was not found.",
    })
  }

  const refundsAccount = refundsAccountId
    ? await resolveAccount(connection, config, refundsAccountId, [
        "Income",
        "Expense",
      ])
    : null
  if (refundsAccountId && !refundsAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks refunds account was not found.",
    })
  }

  const adjustmentsAccount = adjustmentsAccountId
    ? await resolveAccount(connection, config, adjustmentsAccountId, [
        "Other Current Asset",
        "Expense",
        "Income",
      ])
    : null
  if (adjustmentsAccountId && !adjustmentsAccount) {
    return res.status(400).json({
      message: "Selected QuickBooks adjustments account was not found.",
    })
  }

  const shippingItem = shippingItemId
    ? await resolveItem(connection, config, shippingItemId)
    : null
  if (shippingItemId && !shippingItem) {
    return res.status(400).json({
      message: "Selected QuickBooks shipping item was not found.",
    })
  }

  const discountItem = discountItemId
    ? await resolveItem(connection, config, discountItemId)
    : null
  if (discountItemId && !discountItem) {
    return res.status(400).json({
      message: "Selected QuickBooks discount item was not found.",
    })
  }

  const defaultSalesItem = defaultSalesItemId
    ? await resolveItem(connection, config, defaultSalesItemId)
    : null
  if (defaultSalesItemId && !defaultSalesItem) {
    return res.status(400).json({
      message: "Selected QuickBooks default sales item was not found.",
    })
  }

  const defaultCustomer = defaultCustomerId
    ? await resolveCustomer(connection, config, defaultCustomerId)
    : null
  if (defaultCustomerId && !defaultCustomer) {
    return res.status(400).json({
      message: "Selected QuickBooks default customer was not found.",
    })
  }

  const previous = settings
  const input: Partial<QuickbooksSettingsType> = {
    quickbooks_product_income_account_id: keepOrSet(
      hasOwn(body, "quickbooks_product_income_account_id"),
      incomeAccount?.id || null,
      previous?.quickbooks_product_income_account_id || null,
    ),
    quickbooks_product_income_account_name: keepOrSet(
      hasOwn(body, "quickbooks_product_income_account_id"),
      incomeAccount?.name || null,
      previous?.quickbooks_product_income_account_name || null,
    ),
    clearing_account_id: keepOrSet(
      hasOwn(body, "clearing_account_id"),
      clearingAccount?.id || null,
      previous?.clearing_account_id || null,
    ),
    clearing_account_name: keepOrSet(
      hasOwn(body, "clearing_account_id"),
      clearingAccount?.name || null,
      previous?.clearing_account_name || null,
    ),
    bank_account_id: keepOrSet(
      hasOwn(body, "bank_account_id"),
      bankAccount?.id || null,
      previous?.bank_account_id || null,
    ),
    bank_account_name: keepOrSet(
      hasOwn(body, "bank_account_id"),
      bankAccount?.name || null,
      previous?.bank_account_name || null,
    ),
    undeposited_funds_account_id: keepOrSet(
      hasOwn(body, "undeposited_funds_account_id"),
      undepositedFundsAccount?.id || null,
      previous?.undeposited_funds_account_id || null,
    ),
    undeposited_funds_account_name: keepOrSet(
      hasOwn(body, "undeposited_funds_account_id"),
      undepositedFundsAccount?.name || null,
      previous?.undeposited_funds_account_name || null,
    ),
    fees_account_id: keepOrSet(
      hasOwn(body, "fees_account_id"),
      feesAccount?.id || null,
      previous?.fees_account_id || null,
    ),
    fees_account_name: keepOrSet(
      hasOwn(body, "fees_account_id"),
      feesAccount?.name || null,
      previous?.fees_account_name || null,
    ),
    refunds_account_id: keepOrSet(
      hasOwn(body, "refunds_account_id"),
      refundsAccount?.id || null,
      previous?.refunds_account_id || null,
    ),
    refunds_account_name: keepOrSet(
      hasOwn(body, "refunds_account_id"),
      refundsAccount?.name || null,
      previous?.refunds_account_name || null,
    ),
    adjustments_account_id: keepOrSet(
      hasOwn(body, "adjustments_account_id"),
      adjustmentsAccount?.id || null,
      previous?.adjustments_account_id || null,
    ),
    adjustments_account_name: keepOrSet(
      hasOwn(body, "adjustments_account_id"),
      adjustmentsAccount?.name || null,
      previous?.adjustments_account_name || null,
    ),
    shipping_item_id: keepOrSet(
      hasOwn(body, "shipping_item_id"),
      shippingItem?.id || null,
      previous?.shipping_item_id || null,
    ),
    shipping_item_name: keepOrSet(
      hasOwn(body, "shipping_item_id"),
      shippingItem?.name || null,
      previous?.shipping_item_name || null,
    ),
    discount_item_id: keepOrSet(
      hasOwn(body, "discount_item_id"),
      discountItem?.id || null,
      previous?.discount_item_id || null,
    ),
    discount_item_name: keepOrSet(
      hasOwn(body, "discount_item_id"),
      discountItem?.name || null,
      previous?.discount_item_name || null,
    ),
    default_sales_item_id: keepOrSet(
      hasOwn(body, "default_sales_item_id"),
      defaultSalesItem?.id || null,
      previous?.default_sales_item_id || null,
    ),
    default_sales_item_name: keepOrSet(
      hasOwn(body, "default_sales_item_id"),
      defaultSalesItem?.name || null,
      previous?.default_sales_item_name || null,
    ),
    default_customer_id: keepOrSet(
      hasOwn(body, "default_customer_id"),
      defaultCustomer?.id || null,
      previous?.default_customer_id || null,
    ),
    default_customer_name: keepOrSet(
      hasOwn(body, "default_customer_id"),
      defaultCustomer?.name || null,
      previous?.default_customer_name || null,
    ),
    quickbooks_price_currency: keepOrSet(
      hasOwn(body, "quickbooks_price_currency"),
      priceCurrency || null,
      previous?.quickbooks_price_currency || null,
    ),
    quickbooks_order_tax_treatment: keepOrSet(
      hasOwn(body, "quickbooks_order_tax_treatment"),
      orderTaxTreatment || null,
      previous?.quickbooks_order_tax_treatment || null,
    ),
    quickbooks_order_tax_code_id: keepOrSet(
      hasOwn(body, "quickbooks_order_tax_code_id"),
      taxCode?.id || null,
      previous?.quickbooks_order_tax_code_id || null,
    ),
    quickbooks_order_tax_code_name: keepOrSet(
      hasOwn(body, "quickbooks_order_tax_code_id"),
      taxCode?.name || null,
      previous?.quickbooks_order_tax_code_name || null,
    ),
    quickbooks_order_tax_code_mappings: taxCodeMappings
      ? taxCodeMappings
      : parseQuickbooksTaxCodeMappings(
          previous?.quickbooks_order_tax_code_mappings,
        ),
    quickbooks_order_doc_number_prefix: hasDocNumberPrefix
      ? docNumberPrefix || null
      : previous?.quickbooks_order_doc_number_prefix || null,
    import_start_date: hasImportStartDate
      ? importStartDate
      : previous?.import_start_date
        ? new Date(previous.import_start_date)
        : null,
    auto_post: hasAutoPost
      ? autoPostRaw === true || autoPostRaw === "true"
      : previous?.auto_post !== false,
  }

  const { result: updatedSettings } = await updateQuickbooksSettingsWorkflow(
    req.scope,
  ).run({
    input,
  })

  return res.status(200).json({
    ...updatedSettings,
    quickbooks_order_tax_code_mappings: parseQuickbooksTaxCodeMappings(
      updatedSettings.quickbooks_order_tax_code_mappings,
    ),
    import_start_date: updatedSettings.import_start_date
      ? new Date(updatedSettings.import_start_date).toISOString().slice(0, 10)
      : null,
    auto_post: updatedSettings.auto_post !== false,
  })
}
