import { asRecord } from "../../../lib/qb-helpers"
import { withQuickbooksRetry } from "../../../lib/quickbooks-retry"
import { QUICKBOOKS_MINOR_VERSION } from "../types"

const QuickBooks = require("node-quickbooks")

export type QuickbooksClientConfig = {
  clientId: string
  clientSecret: string
  environment: "sandbox" | "production"
}

export type QuickbooksTokenRef = {
  realm_id?: string | null
  access_token?: string | null
  refresh_token?: string | null
  environment?: string | null
}

type QuickbooksCriteria =
  | string
  | Record<string, unknown>
  | Array<Record<string, unknown>>
  | undefined

function resolveEnvironment(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
) {
  if (
    connection.environment === "sandbox" ||
    connection.environment === "production"
  ) {
    return connection.environment
  }

  return config.environment
}

export function createPinnedQuickbooksClient(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
) {
  const environment = resolveEnvironment(connection, config)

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
  )
}

const promisifyEntityCall = (
  invoke: (callback: (error: Error, entity: unknown) => void) => void,
) =>
  new Promise<Record<string, unknown> | null>((resolve, reject) => {
    invoke((error, entity) => {
      if (error) {
        reject(error)
        return
      }

      resolve(asRecord(entity))
    })
  })

const asArray = <T>(value: T | T[] | null | undefined): T[] => {
  if (Array.isArray(value)) {
    return value
  }

  if (value === null || value === undefined) {
    return []
  }

  return [value]
}

const extractQueryItems = <T>(payload: unknown, key: string): T[] => {
  const record = asRecord(payload)
  const queryResponse = asRecord(record?.QueryResponse)
  const items = queryResponse?.[key]

  return asArray(items as T | T[] | null | undefined)
}

const findAllPaged = async (
  fetchPage: (
    offset: number,
    limit: number,
  ) => Promise<Record<string, unknown>[]>,
) => {
  const allItems: Record<string, unknown>[] = []
  let startPosition = 1
  const maxResults = 100

  while (true) {
    const batch = await fetchPage(startPosition, maxResults)

    if (!batch.length) {
      return allItems
    }

    allItems.push(...batch)

    if (batch.length < maxResults) {
      return allItems
    }

    startPosition += batch.length
  }
}

const qbEntity = (
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  invoke: (
    client: ReturnType<typeof createPinnedQuickbooksClient>,
    callback: (error: Error, entity: unknown) => void,
  ) => void,
) =>
  withQuickbooksRetry(
    () => {
      const client = createPinnedQuickbooksClient(connection, config)
      return promisifyEntityCall((callback) => invoke(client, callback))
    },
    { label: "qbEntity" },
  )

const findQueryItems = (
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  method: string,
  key: string,
  criteria?: QuickbooksCriteria,
) =>
  withQuickbooksRetry(
    () =>
      new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const client = createPinnedQuickbooksClient(connection, config)
        const callback = (error: Error, response: unknown) => {
          if (error) {
            reject(error)
            return
          }

          resolve(extractQueryItems<Record<string, unknown>>(response, key))
        }

        if (criteria === undefined) {
          client[method](callback)
          return
        }

        client[method](criteria, callback)
      }),
    { label: `findQueryItems:${method}` },
  )

const findByDocNumber = async (
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  method: string,
  key: string,
  docNumber: string,
) => {
  const items = await findQueryItems(connection, config, method, key, {
    DocNumber: docNumber,
  })

  return items[0] ?? null
}

export async function queryAccounts(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findAccounts",
    "Account",
    criteria,
  )
}

export async function queryItems(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  criteria?: QuickbooksCriteria,
) {
  if (criteria !== undefined) {
    return await findQueryItems(connection, config, "findItems", "Item", criteria)
  }

  return await findAllPaged((offset, limit) =>
    findQueryItems(connection, config, "findItems", "Item", { offset, limit }),
  )
}

export async function queryCustomers(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  criteria?: QuickbooksCriteria,
) {
  if (criteria !== undefined) {
    return await findQueryItems(
      connection,
      config,
      "findCustomers",
      "Customer",
      criteria,
    )
  }

  return await findAllPaged((offset, limit) =>
    findQueryItems(connection, config, "findCustomers", "Customer", {
      offset,
      limit,
    }),
  )
}

export async function queryTaxCodes(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findTaxCodes",
    "TaxCode",
    criteria,
  )
}

export async function queryTaxRates(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  criteria?: QuickbooksCriteria,
) {
  return await findQueryItems(
    connection,
    config,
    "findTaxRates",
    "TaxRate",
    criteria,
  )
}

export async function createSalesReceipt(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : ""

  if (docNumber) {
    const existing = await findByDocNumber(
      connection,
      config,
      "findSalesReceipts",
      "SalesReceipt",
      docNumber,
    )

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateSalesReceipt(
          {
            ...payload,
            Id: existing.Id,
            SyncToken: existing.SyncToken,
            sparse: true,
          },
          callback,
        ),
      )
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createSalesReceipt(payload, callback),
  )
}

export async function createInvoice(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : ""

  if (docNumber) {
    const existing = await findByDocNumber(
      connection,
      config,
      "findInvoices",
      "Invoice",
      docNumber,
    )

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateInvoice(
          {
            ...payload,
            Id: existing.Id,
            SyncToken: existing.SyncToken,
            sparse: true,
          },
          callback,
        ),
      )
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createInvoice(payload, callback),
  )
}

export async function createPayment(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.createPayment(payload, callback),
  )
}

export async function createRefundReceipt(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : ""

  if (docNumber) {
    const existing = await findByDocNumber(
      connection,
      config,
      "findRefundReceipts",
      "RefundReceipt",
      docNumber,
    )

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateRefundReceipt(
          {
            ...payload,
            Id: existing.Id,
            SyncToken: existing.SyncToken,
            sparse: true,
          },
          callback,
        ),
      )
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createRefundReceipt(payload, callback),
  )
}

export async function createCreditMemo(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : ""

  if (docNumber) {
    const existing = await findByDocNumber(
      connection,
      config,
      "findCreditMemos",
      "CreditMemo",
      docNumber,
    )

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateCreditMemo(
          {
            ...payload,
            Id: existing.Id,
            SyncToken: existing.SyncToken,
            sparse: true,
          },
          callback,
        ),
      )
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createCreditMemo(payload, callback),
  )
}

export async function createDeposit(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  const docNumber =
    typeof payload.DocNumber === "string" ? payload.DocNumber.trim() : ""

  if (docNumber) {
    const existing = await findByDocNumber(
      connection,
      config,
      "findDeposits",
      "Deposit",
      docNumber,
    )

    if (existing?.Id && existing.SyncToken !== undefined) {
      return await qbEntity(connection, config, (client, callback) =>
        client.updateDeposit(
          {
            ...payload,
            Id: existing.Id,
            SyncToken: existing.SyncToken,
            sparse: true,
          },
          callback,
        ),
      )
    }
  }

  return await qbEntity(connection, config, (client, callback) =>
    client.createDeposit(payload, callback),
  )
}

export async function createFeeExpense(
  connection: QuickbooksTokenRef,
  config: QuickbooksClientConfig,
  payload: Record<string, unknown>,
) {
  return await qbEntity(connection, config, (client, callback) =>
    client.createPurchase(payload, callback),
  )
}
