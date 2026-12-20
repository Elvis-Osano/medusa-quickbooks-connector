import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";

import { QUICKBOOKS_MODULE } from "../../../../modules/quickbooks";
import type QuickbooksModuleService from "../../../../modules/quickbooks/service";
import type { ConnectionStatus } from "../../../../modules/quickbooks/types";
import {
  asId,
  asRecord,
  asString,
  isUnauthorizedQuickbooksError,
  resolveQuery,
} from "../../../../lib/qb-helpers";
import {
  assertSaleMappingsReady,
  mapQuickbooksEntityOption,
  serializeSettingsMappings,
} from "../../../../lib/quickbooks-mappings";
import {
  companyDisplayName,
  findQuickbooksAccounts,
  findQuickbooksCustomers,
  findQuickbooksItems,
  findQuickbooksTaxCodes,
  findQuickbooksTaxRates,
  getBaseUrl,
  getCompanyInfo,
  getQuickbooksConfig,
} from "../../../../lib/quickbooks";
import {
  listMedusaTaxCombinations,
  parseQuickbooksTaxCodeMappings,
} from "../../../../lib/tax-mapping";
import type { QuickbooksSettingsType } from "../../../../modules/quickbooks/models/quickbooks-settings";

const asList = (value: unknown): Record<string, unknown>[] => {
  if (Array.isArray(value)) {
    return value
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => !!item);
  }

  const record = asRecord(value);
  return record ? [record] : [];
};

/**
 * Sales tax rates that make up a QuickBooks tax code
 * (TaxCode.SalesTaxRateList.TaxRateDetail[].TaxRateRef -> TaxRate.RateValue).
 */
function describeTaxCodeSalesRates(
  code: Record<string, unknown>,
  ratesById: Map<string, Record<string, unknown>>,
) {
  const salesRateList = asRecord(code.SalesTaxRateList);
  const rates = asList(salesRateList?.TaxRateDetail).map((detail) => {
    const ref = asRecord(detail.TaxRateRef);
    const id = asId(ref?.value) || asString(ref?.value) || "";
    const rate = ratesById.get(id);
    const value = Number(rate?.RateValue);

    return {
      id,
      name: asString(rate?.Name) || asString(ref?.name) || id,
      rate: Number.isFinite(value) ? value : null,
    };
  });
  const knownRates = rates.filter((rate) => rate.rate !== null);

  return {
    salesRates: rates,
    salesRate:
      rates.length && knownRates.length === rates.length
        ? Math.round(
            knownRates.reduce((total, rate) => total + (rate.rate ?? 0), 0) *
              10000,
          ) / 10000
        : rates.length
          ? null
          : 0,
  };
}

async function listStoreCurrencies(scope: AuthenticatedMedusaRequest["scope"]) {
  try {
    const query = resolveQuery(scope);

    const response = await query.graph({
      entity: "store",
      fields: [
        "supported_currencies.currency_code",
        "supported_currencies.is_default",
      ],
    });

    const store = asRecord(response.data?.[0]);
    const supported = Array.isArray(store?.supported_currencies)
      ? store.supported_currencies
      : [];

    return supported
      .map((currency) => asRecord(currency))
      .filter((currency): currency is Record<string, unknown> => !!currency)
      .map((currency) => ({
        code: asString(currency.currency_code),
        isDefault: currency.is_default === true,
      }))
      .filter((currency): currency is { code: string; isDefault: boolean } =>
        Boolean(currency.code),
      );
  } catch {
    return [];
  }
}

const connectionStatusOf = (
  status: string | null | undefined,
): ConnectionStatus => {
  if (status === "connected" || status === "error") {
    return status;
  }

  return "disconnected";
};

const toEntityOptions = (entities: Record<string, unknown>[]) =>
  entities
    .filter((entity) => entity.Active !== false)
    .map(mapQuickbooksEntityOption)
    .filter((entity) => !!entity.id);

const settingsPayload = (settings: QuickbooksSettingsType | null) => {
  const readiness = assertSaleMappingsReady(settings);

  return {
    ...serializeSettingsMappings(settings),
    selectedPriceCurrency: settings?.quickbooks_price_currency || null,
    selectedOrderTaxTreatment: settings?.quickbooks_order_tax_treatment || null,
    selectedOrderTaxCodeId: settings?.quickbooks_order_tax_code_id || null,
    selectedOrderTaxCodeName: settings?.quickbooks_order_tax_code_name || null,
    selectedOrderDocNumberPrefix:
      settings?.quickbooks_order_doc_number_prefix || null,
    selectedOrderTaxCodeMappings: parseQuickbooksTaxCodeMappings(
      settings?.quickbooks_order_tax_code_mappings,
    ),
    mappingsReady: readiness.mappingsReady,
    missingMappings: readiness.missingMappings,
  };
};

export async function GET(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const config = getQuickbooksConfig(getBaseUrl(req));
  const actorId = req.auth_context?.actor_id;

  if (!config.configured) {
    return res.status(200).json({
      configured: false,
      connected: false,
      needsReconnect: false,
      connectionStatus: "disconnected" as const,
      missingKeys: config.missingKeys,
      environment: config.environment,
      redirectUri: config.redirectUri,
    });
  }

  const quickbooks = req.scope.resolve<QuickbooksModuleService>(
    QUICKBOOKS_MODULE,
  );
  const storedConnection = await quickbooks.getConnection();
  const settings = (await quickbooks.getSettings()) ?? null;

  const base = {
    configured: true,
    environment: storedConnection?.environment || config.environment,
    redirectUri: config.redirectUri,
    companyName: storedConnection?.company_name || null,
    realmId: storedConnection?.realm_id || null,
    expiresAt: storedConnection?.expires_at || null,
    connectedAt: storedConnection?.connected_at || null,
  };

  if (!storedConnection) {
    return res.status(200).json({
      ...base,
      ...settingsPayload(settings),
      connected: false,
      needsReconnect: false,
      connectionStatus: "disconnected" as const,
    });
  }

  const connectionStatus = connectionStatusOf(storedConnection.status);
  const hasTokens = !!(
    storedConnection.refresh_token || storedConnection.access_token
  );

  if (
    connectionStatus === "disconnected" ||
    (connectionStatus === "error" && !hasTokens)
  ) {
    return res.status(200).json({
      ...base,
      ...settingsPayload(settings),
      connected: false,
      needsReconnect: false,
      connectionStatus,
    });
  }

  let connection = await quickbooks.getValidAccessToken(actorId);

  if (!connection?.access_token || !connection.realm_id) {
    const latest = await quickbooks.getConnection();
    const latestStatus = connectionStatusOf(latest?.status);

    return res.status(200).json({
      ...base,
      ...settingsPayload(settings),
      companyName: latest?.company_name || base.companyName,
      realmId: latest?.realm_id || base.realmId,
      connected: false,
      needsReconnect: latestStatus === "error",
      connectionStatus: latestStatus,
      error:
        latestStatus === "error"
          ? "QuickBooks needs reconnect. Refresh token is no longer valid."
          : "Unable to refresh QuickBooks token.",
    });
  }

  let company: Record<string, unknown> | null = null;
  let incomeAccounts: Record<string, unknown>[] = [];
  let bankAccounts: Record<string, unknown>[] = [];
  let otherCurrentAssetAccounts: Record<string, unknown>[] = [];
  let expenseAccounts: Record<string, unknown>[] = [];
  let items: Record<string, unknown>[] = [];
  let customers: Record<string, unknown>[] = [];
  let taxCodes: Record<string, unknown>[] = [];

  try {
    const live = await quickbooks.withAuthorizedCall(actorId, async (ready) => {
      connection = ready;
      const [
        nextCompany,
        nextIncome,
        nextBank,
        nextOtherAsset,
        nextExpense,
        nextItems,
        nextCustomers,
        nextTaxCodes,
      ] = await Promise.all([
        getCompanyInfo(ready, config),
        findQuickbooksAccounts(ready, config, {
          AccountType: "Income",
          Active: true,
        }),
        findQuickbooksAccounts(ready, config, {
          AccountType: "Bank",
          Active: true,
        }),
        findQuickbooksAccounts(ready, config, {
          AccountType: "Other Current Asset",
          Active: true,
        }),
        findQuickbooksAccounts(ready, config, {
          AccountType: "Expense",
          Active: true,
        }),
        findQuickbooksItems(ready, config, { Active: true }),
        findQuickbooksCustomers(ready, config, { Active: true }),
        findQuickbooksTaxCodes(ready, config),
      ]);

      return {
        company: nextCompany,
        incomeAccounts: nextIncome,
        bankAccounts: nextBank,
        otherCurrentAssetAccounts: nextOtherAsset,
        expenseAccounts: nextExpense,
        items: nextItems,
        customers: nextCustomers,
        taxCodes: nextTaxCodes,
      };
    });

    company = live.company;
    incomeAccounts = live.incomeAccounts;
    bankAccounts = live.bankAccounts;
    otherCurrentAssetAccounts = live.otherCurrentAssetAccounts;
    expenseAccounts = live.expenseAccounts;
    items = live.items;
    customers = live.customers;
    taxCodes = live.taxCodes;
  } catch (e) {
    const needsReconnect =
      isUnauthorizedQuickbooksError(e) ||
      (e instanceof Error && e.message.includes("needs reconnect"));
    const latest = needsReconnect ? await quickbooks.getConnection() : null;

    return res.status(200).json({
      ...base,
      ...settingsPayload(settings),
      companyName:
        latest?.company_name || connection.company_name || base.companyName,
      realmId: latest?.realm_id || connection.realm_id,
      expiresAt: latest?.expires_at || connection.expires_at,
      connectedAt: latest?.connected_at || connection.connected_at,
      connected: !needsReconnect,
      needsReconnect,
      connectionStatus: needsReconnect
        ? ("error" as const)
        : ("connected" as const),
      company: null,
      incomeAccounts: [],
      bankAccounts: [],
      otherCurrentAssetAccounts: [],
      expenseAccounts: [],
      items: [],
      customers: [],
      companyError:
        e instanceof Error
          ? e.message
          : "Unable to fetch QuickBooks company information.",
      error: needsReconnect
        ? "QuickBooks needs reconnect. Refresh token is no longer valid."
        : undefined,
    });
  }

  const ratesById = new Map<string, Record<string, unknown>>();
  try {
    const taxRates = await findQuickbooksTaxRates(connection, config);
    for (const rate of taxRates) {
      const id = asId(rate.Id);
      if (id) ratesById.set(id, rate);
    }
  } catch (error) {
    req.scope
      .resolve(ContainerRegistrationKeys.LOGGER)
      .error(
        `[quickbooks-status] failed to load QuickBooks tax rates ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
  }

  return res.status(200).json({
    ...base,
    ...settingsPayload(settings),
    companyName:
      companyDisplayName(company) ||
      connection.company_name ||
      base.companyName,
    realmId: connection.realm_id,
    expiresAt: connection.expires_at,
    connectedAt: connection.connected_at,
    connected: true,
    needsReconnect: false,
    connectionStatus: "connected" as const,
    company,
    incomeAccounts: toEntityOptions(incomeAccounts),
    bankAccounts: toEntityOptions(bankAccounts),
    otherCurrentAssetAccounts: toEntityOptions(otherCurrentAssetAccounts),
    expenseAccounts: toEntityOptions(expenseAccounts),
    items: toEntityOptions(items),
    customers: toEntityOptions(customers),
    availableCurrencies: await listStoreCurrencies(req.scope),
    medusaTaxCombinations: await listMedusaTaxCombinations(req.scope),
    taxCodes: taxCodes
      .filter((code) => code.Active !== false)
      .map((code) => ({
        id: asId(code.Id),
        name: asString(code.Name),
        description: asString(code.Description),
        taxable: code.Taxable !== false,
        ...describeTaxCodeSalesRates(code, ratesById),
      })),
  });
}
