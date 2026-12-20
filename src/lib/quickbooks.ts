import { createHmac, randomBytes, timingSafeEqual } from "crypto";

import { MedusaError } from "@medusajs/framework/utils";

import { QUICKBOOKS_MINOR_VERSION } from "../modules/quickbooks/types";
import { asRecord, asString } from "./qb-helpers";
import { withQuickbooksRetry } from "./quickbooks-retry";

const OAuthClient = require("intuit-oauth");
const QuickBooks = require("node-quickbooks");

type QuickbooksEnvironment = "sandbox" | "production";

type TokenPayload = {
  token_type?: string;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  x_refresh_token_expires_in?: number;
  realmId?: string;
  scope?: string | string[];
  createdAt?: number;
  [key: string]: unknown;
};

type CreateOauthClientInput = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  environment: QuickbooksEnvironment;
};

type SignedStatePayload = {
  nonce: string;
  actorId: string | null;
  returnTo: string;
  ts: number;
};

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const ALLOWED_OAUTH_RETURN_TO = new Set([
  "/app/quickbooks/settings",
  "/app/settings/quickbooks",
]);

type QuickbooksCriteria =
  | string
  | Record<string, unknown>
  | Array<Record<string, unknown>>
  | undefined;

export type QuickbooksConnectionRef = {
  realm_id?: string | null;
  access_token?: string | null;
  refresh_token?: string | null;
  environment?: string | null;
};

export function getBaseUrl(req: {
  protocol?: string;
  get?: (name: string) => string | undefined;
  headers?: Record<string, string | string[] | undefined>;
}) {
  const host =
    req.get?.("host") ||
    (typeof req.headers?.host === "string" ? req.headers.host : undefined);

  return `${req.protocol || "http"}://${host}`;
}

const getQuickbooksEnvironment = (): QuickbooksEnvironment =>
  process.env.QUICKBOOKS_ENVIRONMENT?.trim() === "production"
    ? "production"
    : "sandbox";

export function getQuickbooksConfig(baseUrl?: string) {
  const clientId = process.env.QUICKBOOKS_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.QUICKBOOKS_CLIENT_SECRET?.trim() || "";
  const environment = getQuickbooksEnvironment();
  const backendUrl = process.env.MEDUSA_BACKEND_URL?.trim().replace(/\/$/, "");
  const redirectUri =
    process.env.QUICKBOOKS_REDIRECT_URI?.trim() ||
    (backendUrl ? `${backendUrl}/admin/quickbooks/callback` : "") ||
    (baseUrl ? `${baseUrl}/admin/quickbooks/callback` : "");

  const missingKeys = [
    "QUICKBOOKS_CLIENT_ID",
    "QUICKBOOKS_CLIENT_SECRET",
  ].filter((key) => !process.env[key]?.trim());

  return {
    clientId,
    clientSecret,
    environment,
    redirectUri,
    configured: missingKeys.length === 0 && !!redirectUri,
    missingKeys,
  };
}

export function createOauthClient(input: CreateOauthClientInput) {
  return new OAuthClient({
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    environment: input.environment,
    redirectUri: input.redirectUri,
    logging: process.env.QUICKBOOKS_LOGGING === "true",
  });
}

export function createAuthorizationUrl(
  client: typeof OAuthClient.prototype,
  state: string,
) {
  return client.authorizeUri({
    scope: [
      OAuthClient.scopes.Accounting,
      OAuthClient.scopes.OpenId,
      OAuthClient.scopes.Profile,
      OAuthClient.scopes.Email,
    ],
    state,
  });
}

export function getStateSecret() {
  const secret =
    process.env.QUICKBOOKS_STATE_SECRET ||
    process.env.COOKIE_SECRET ||
    process.env.JWT_SECRET ||
    process.env.QUICKBOOKS_CLIENT_SECRET;

  if (!secret) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Missing QUICKBOOKS_STATE_SECRET, COOKIE_SECRET, JWT_SECRET, or QUICKBOOKS_CLIENT_SECRET.",
    );
  }

  return secret;
}

export function createOAuthNonce() {
  return randomBytes(32).toString("base64url");
}

export function oauthStateExpiresAt(now = Date.now()) {
  return new Date(now + OAUTH_STATE_TTL_MS);
}

export function isAllowedOAuthReturnTo(returnTo: string) {
  return ALLOWED_OAUTH_RETURN_TO.has(returnTo);
}

export function signState(payload: SignedStatePayload) {
  if (!payload.nonce) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "QuickBooks OAuth state is missing a nonce.",
    );
  }

  if (!isAllowedOAuthReturnTo(payload.returnTo)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "QuickBooks OAuth return path is not allowed.",
    );
  }

  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
    "base64url",
  );
  const signature = createHmac("sha256", getStateSecret())
    .update(encodedPayload)
    .digest("base64url");

  return `${encodedPayload}.${signature}`;
}

export function verifyState(state: string): SignedStatePayload {
  const [encodedPayload, providedSignature] = state.split(".");

  if (!encodedPayload || !providedSignature) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Invalid QuickBooks state.",
    );
  }

  const expectedSignature = createHmac("sha256", getStateSecret())
    .update(encodedPayload)
    .digest("base64url");

  const expectedBuffer = Buffer.from(expectedSignature);
  const providedBuffer = Buffer.from(providedSignature);

  if (
    expectedBuffer.length !== providedBuffer.length ||
    !timingSafeEqual(expectedBuffer, providedBuffer)
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Invalid QuickBooks state signature.",
    );
  }

  const payload = JSON.parse(
    Buffer.from(encodedPayload, "base64url").toString("utf8"),
  ) as SignedStatePayload;

  if (!payload.nonce || typeof payload.nonce !== "string") {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Invalid QuickBooks state nonce.",
    );
  }

  if (!isAllowedOAuthReturnTo(payload.returnTo)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "QuickBooks OAuth return path is not allowed.",
    );
  }

  if (Date.now() - payload.ts > OAUTH_STATE_TTL_MS) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "QuickBooks state has expired.",
    );
  }

  return payload;
}

export function companyDisplayName(
  company: Record<string, unknown> | null | undefined,
) {
  return (
    asString(company?.CompanyName) || asString(company?.LegalName) || null
  );
}

export function tokenDates(token: TokenPayload) {
  const createdAt = token.createdAt || Date.now();

  return {
    expiresAt:
      typeof token.expires_in === "number"
        ? new Date(createdAt + token.expires_in * 1000)
        : null,
  };
}

export function toStoredConnection(
  token: TokenPayload,
  actorId?: string | null,
) {
  const dates = tokenDates(token);

  return {
    environment: getQuickbooksEnvironment(),
    realm_id: token.realmId || null,
    access_token: token.access_token || null,
    refresh_token: token.refresh_token || null,
    expires_at: dates.expiresAt,
    status: "connected" as const,
    connected_at: new Date(),
    disconnected_at: null,
    updated_by: actorId ?? null,
  };
}

export function toRefreshedConnection(
  current: {
    environment?: string | null;
    realm_id?: string | null;
    refresh_token?: string | null;
    company_name?: string | null;
    connected_at?: Date | string | null;
  },
  token: TokenPayload,
  actorId?: string | null,
) {
  const dates = tokenDates(token);

  return {
    environment:
      current.environment === "production" || current.environment === "sandbox"
        ? current.environment
        : getQuickbooksEnvironment(),
    realm_id: token.realmId || current.realm_id || null,
    access_token: token.access_token || null,
    refresh_token: token.refresh_token || current.refresh_token || null,
    expires_at: dates.expiresAt,
    company_name: current.company_name ?? null,
    connected_at: current.connected_at
      ? new Date(current.connected_at)
      : new Date(),
    status: "connected" as const,
    disconnected_at: null,
    oauth_state: null,
    oauth_state_expires_at: null,
    updated_by: actorId ?? null,
  };
}

export function isConnectionExpired(connection: {
  expires_at?: Date | string | null;
}) {
  if (!connection.expires_at) {
    return true;
  }

  return new Date(connection.expires_at).getTime() <= Date.now() + 60 * 1000;
}

export function canReuseRefreshedConnection(
  attemptedRefreshToken: string,
  latest: {
    access_token?: string | null;
    refresh_token?: string | null;
    realm_id?: string | null;
    status?: string | null;
    expires_at?: Date | string | null;
  } | null,
) {
  return !!(
    latest?.access_token &&
    latest.refresh_token &&
    latest.refresh_token !== attemptedRefreshToken &&
    latest.realm_id &&
    latest.status !== "disconnected" &&
    latest.status !== "error" &&
    !isConnectionExpired(latest)
  );
}

export async function refreshOauthToken(
  connection: {
    access_token?: string | null;
    refresh_token?: string | null;
  },
  config: ReturnType<typeof getQuickbooksConfig>,
) {
  if (!connection.refresh_token) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "QuickBooks is not connected.",
    );
  }

  const oauthClient = createOauthClient(config);

  // refresh() rejects locally when x_refresh_token_expires_in is absent.
  // Stored connections only keep the token strings, so refresh the stored
  // refresh token directly and let Intuit decide whether it is valid.
  const authResponse = await oauthClient.refreshUsingToken(
    connection.refresh_token,
  );

  return authResponse.getToken() as TokenPayload;
}

export function resolveQuickbooksEnvironment(
  connection: QuickbooksConnectionRef,
  config: { environment: QuickbooksEnvironment },
): QuickbooksEnvironment {
  if (
    connection.environment === "sandbox" ||
    connection.environment === "production"
  ) {
    return connection.environment;
  }

  return config.environment;
}

export function createQuickbooksClient(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
) {
  const environment = resolveQuickbooksEnvironment(connection, config);

  return new QuickBooks(
    config.clientId,
    config.clientSecret,
    connection.access_token,
    false,
    connection.realm_id,
    environment === "sandbox",
    process.env.QUICKBOOKS_DEBUG === "true",
    QUICKBOOKS_MINOR_VERSION,
    "2.0",
    null,
  );
}

const promisifyEntityCall = (
  invoke: (callback: (error: Error, entity: unknown) => void) => void,
) =>
  new Promise<Record<string, unknown> | null>((resolve, reject) => {
    invoke((error, entity) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(asRecord(entity));
    });
  });

const asArray = <T>(value: T | T[] | null | undefined): T[] => {
  if (Array.isArray(value)) {
    return value;
  }

  if (value === null || value === undefined) {
    return [];
  }

  return [value];
};

const extractQueryItems = <T>(payload: unknown, key: string): T[] => {
  const record = asRecord(payload);
  const queryResponse = asRecord(record?.QueryResponse);
  const items = queryResponse?.[key];

  return asArray(items as T | T[] | null | undefined);
};

const findAllPaged = async (
  fetchPage: (
    offset: number,
    limit: number,
  ) => Promise<Record<string, unknown>[]>,
) => {
  const allItems: Record<string, unknown>[] = [];
  let startPosition = 1;
  const maxResults = 100;

  while (true) {
    const batch = await fetchPage(startPosition, maxResults);

    if (!batch.length) {
      return allItems;
    }

    allItems.push(...batch);

    if (batch.length < maxResults) {
      return allItems;
    }

    startPosition += batch.length;
  }
};

const qbEntity = (
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  invoke: (
    client: ReturnType<typeof createQuickbooksClient>,
    callback: (error: Error, entity: unknown) => void,
  ) => void,
) =>
  withQuickbooksRetry(
    () => {
      const client = createQuickbooksClient(connection, config);
      return promisifyEntityCall((callback) => invoke(client, callback));
    },
    { label: "qbEntity" },
  );

const findQueryItems = (
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  method: string,
  key: string,
  criteria?: QuickbooksCriteria,
) =>
  withQuickbooksRetry(
    () =>
      new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const client = createQuickbooksClient(connection, config);
        const callback = (error: Error, response: unknown) => {
          if (error) {
            reject(error);
            return;
          }

          resolve(extractQueryItems<Record<string, unknown>>(response, key));
        };

        if (criteria === undefined) {
          client[method](callback);
          return;
        }

        client[method](criteria, callback);
      }),
    { label: `findQueryItems:${method}` },
  );

export async function getCompanyInfo(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
) {
  if (!connection.realm_id) {
    return null;
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.getCompanyInfo(connection.realm_id, callback),
  );
}

const sanitizeQuickbooksItemForUpdate = (item: Record<string, unknown>) => {
  const payload = {
    ...item,
  };

  delete payload.MetaData;
  delete payload.domain;
  delete payload.sparse;
  delete payload.FullyQualifiedName;
  delete payload.SubItem;
  delete payload.Level;
  delete payload.PrintGroupedItems;
  delete payload.PrefVendorRef;
  delete payload.PurchaseTaxIncluded;
  delete payload.SalesTaxIncluded;

  return payload;
};

export async function updateCompanyInfo(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.updateCompanyInfo(payload, callback),
  );
}

export async function findQuickbooksCustomers(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  criteria?: QuickbooksCriteria,
) {
  if (criteria !== undefined) {
    return await findQueryItems(
      connection,
      config,
      "findCustomers",
      "Customer",
      criteria,
    );
  }

  return await findAllPaged((offset, limit) =>
    findQueryItems(connection, config, "findCustomers", "Customer", {
      offset,
      limit,
    }),
  );
}

export async function getQuickbooksCustomer(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  customerId: string,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.getCustomer(customerId, callback),
  );
}

export async function createQuickbooksCustomer(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.createCustomer(payload, callback),
  );
}

export async function updateQuickbooksCustomer(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.updateCustomer(payload, callback),
  );
}

export async function findQuickbooksItems(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  criteria?: QuickbooksCriteria,
) {
  if (criteria !== undefined) {
    return await findQueryItems(
      connection,
      config,
      "findItems",
      "Item",
      criteria,
    );
  }

  return await findAllPaged((offset, limit) =>
    findQueryItems(connection, config, "findItems", "Item", {
      offset,
      limit,
    }),
  );
}

export async function findQuickbooksAccounts(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findAccounts",
    "Account",
    criteria,
  );
}

export async function getQuickbooksAccount(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  accountId: string,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.getAccount(accountId, callback),
  );
}

export async function createQuickbooksItem(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.createItem(payload, callback),
  );
}

export async function updateQuickbooksItem(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.updateItem(payload, callback),
  );
}

export async function safeUpdateQuickbooksItem(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  existingItem: Record<string, unknown>,
  payload: Record<string, unknown>,
) {
  try {
    return await updateQuickbooksItem(connection, config, payload);
  } catch {
    const fallbackPayload = {
      ...sanitizeQuickbooksItemForUpdate(existingItem),
      ...payload,
    };

    return await updateQuickbooksItem(connection, config, fallbackPayload);
  }
}

export async function getQuickbooksSalesReceipt(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  id: string,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.getSalesReceipt(id, callback),
  );
}

export async function findQuickbooksTaxRates(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findTaxRates",
    "TaxRate",
    criteria,
  );
}

export async function findQuickbooksTaxCodes(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findTaxCodes",
    "TaxCode",
    criteria,
  );
}

export async function createQuickbooksSalesReceipt(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : "";

  if (docNumber) {
    const existing = await findQueryItems(
      connection,
      config,
      "findSalesReceipts",
      "SalesReceipt",
      { DocNumber: docNumber },
    );
    const match = existing[0];

    if (match?.Id && match.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateSalesReceipt(
          {
            ...payload,
            Id: match.Id,
            SyncToken: match.SyncToken,
            sparse: true,
          },
          callback,
        ),
      );
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createSalesReceipt(payload, callback),
  );
}

export async function updateQuickbooksSalesReceipt(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.updateSalesReceipt(payload, callback),
  );
}

export async function getQuickbooksInvoice(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  id: string,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.getInvoice(id, callback),
  );
}

export async function createQuickbooksInvoice(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : "";

  if (docNumber) {
    const existing = await findQueryItems(
      connection,
      config,
      "findInvoices",
      "Invoice",
      { DocNumber: docNumber },
    );
    const match = existing[0];

    if (match?.Id && match.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateInvoice(
          {
            ...payload,
            Id: match.Id,
            SyncToken: match.SyncToken,
            sparse: true,
          },
          callback,
        ),
      );
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createInvoice(payload, callback),
  );
}

export async function createQuickbooksDeposit(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : "";

  if (docNumber) {
    const existing = await findQueryItems(
      connection,
      config,
      "findDeposits",
      "Deposit",
      { DocNumber: docNumber },
    );
    const match = existing[0];

    if (match?.Id && match.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateDeposit(
          {
            ...payload,
            Id: match.Id,
            SyncToken: match.SyncToken,
            sparse: true,
          },
          callback,
        ),
      );
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createDeposit(payload, callback),
  );
}

export async function createQuickbooksRefundReceipt(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : "";

  if (docNumber) {
    const existing = await findQueryItems(
      connection,
      config,
      "findRefundReceipts",
      "RefundReceipt",
      { DocNumber: docNumber },
    );
    const match = existing[0];

    if (match?.Id && match.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateRefundReceipt(
          {
            ...payload,
            Id: match.Id,
            SyncToken: match.SyncToken,
            sparse: true,
          },
          callback,
        ),
      );
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createRefundReceipt(payload, callback),
  );
}

export async function createQuickbooksCreditMemo(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : "";

  if (docNumber) {
    const existing = await findQueryItems(
      connection,
      config,
      "findCreditMemos",
      "CreditMemo",
      { DocNumber: docNumber },
    );
    const match = existing[0];

    if (match?.Id && match.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateCreditMemo(
          {
            ...payload,
            Id: match.Id,
            SyncToken: match.SyncToken,
            sparse: true,
          },
          callback,
        ),
      );
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createCreditMemo(payload, callback),
  );
}

export async function createQuickbooksFeeExpense(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.createPurchase(payload, callback),
  );
}

export async function findQuickbooksPayments(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findPayments",
    "Payment",
    criteria,
  );
}

export async function createQuickbooksPayment(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  const paymentRefNum =
    typeof payload.PaymentRefNum === "string"
      ? payload.PaymentRefNum.trim()
      : "";

  if (paymentRefNum) {
    const existing = await findQuickbooksPayments(connection, config, {
      PaymentRefNum: paymentRefNum,
    });
    const match = existing[0];

    if (match?.Id && match.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updatePayment(
          {
            ...payload,
            Id: match.Id,
            SyncToken: match.SyncToken,
            sparse: true,
          },
          callback,
        ),
      );
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createPayment(payload, callback),
  );
}

export async function getQuickbooksPayment(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  id: string,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.getPayment(id, callback),
  );
}

export async function updateQuickbooksPayment(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.updatePayment(payload, callback),
  );
}

export async function voidQuickbooksInvoice(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  invoice: { Id: string; SyncToken: string | number },
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.voidInvoice(invoice, callback),
  );
}

// QuickBooks Batch API: up to 30 operations per request. Entries follow the
// BatchItemRequest shape, e.g. { bId: "1", operation: "create", Item: {...} }.
export async function batchQuickbooksRequests(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  requests: Record<string, unknown>[],
) {
  const client = createQuickbooksClient(connection, config);

  return await new Promise<Record<string, unknown>[]>((resolve, reject) => {
    client.batch(requests, (error: Error, response: unknown) => {
      if (error) {
        reject(error);
        return;
      }

      const items = asRecord(response)?.BatchItemResponse;

      resolve(
        Array.isArray(items)
          ? items
              .map((item) => asRecord(item))
              .filter((item): item is Record<string, unknown> => !!item)
          : [],
      );
    });
  });
}

export async function updateQuickbooksInvoice(
  connection: QuickbooksConnectionRef,
  config: ReturnType<typeof getQuickbooksConfig>,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.updateInvoice(payload, callback),
  );
}
