import { timingSafeEqual } from "crypto"

import { logger } from "@medusajs/framework/logger"
import { MedusaError, MedusaService } from "@medusajs/framework/utils"

import {
  getQuickbooksFaultError,
  isUnauthorizedQuickbooksError,
} from "../../lib/qb-helpers"
import {
  canReuseRefreshedConnection,
  getQuickbooksConfig,
  isConnectionExpired,
  refreshOauthToken,
  toRefreshedConnection,
} from "../../lib/quickbooks"
import QuickbooksConnection, {
  type QuickbooksConnectionType,
} from "./models/quickbooks-connection"
import QuickbooksMapping, {
  type QuickbooksMappingType,
} from "./models/quickbooks-mapping"
import QuickbooksSettings, {
  type QuickbooksSettingsType,
} from "./models/quickbooks-settings"
import QuickbooksSyncTransaction, {
  type QuickbooksSyncTransactionType,
} from "./models/quickbooks-sync-transaction"
import type {
  ConnectionStatus,
  MappingEntityType,
  QuickbooksModuleOptions,
  SyncTransactionKind,
  SyncTransactionStatus,
} from "./types"
import * as qbClient from "./utils/qb-client"
import { decryptToken, encryptToken } from "./utils/token-crypto"

type PersistedFields = "id" | "created_at" | "updated_at" | "deleted_at"
type ModelWrite<T> = Partial<Omit<T, PersistedFields>>

type UpsertConnectionInput = ModelWrite<QuickbooksConnectionType> &
  Pick<
    QuickbooksConnectionType,
    "environment" | "realm_id" | "access_token" | "refresh_token"
  >

type UpsertSettingsInput = ModelWrite<QuickbooksSettingsType>

type UpsertMappingInput = ModelWrite<QuickbooksMappingType> &
  Pick<QuickbooksMappingType, "entity_type" | "medusa_id">

type CustomerLinkView = {
  id: string
  medusa_customer_id: string
  quickbooks_customer_id: string
  last_synced_at: QuickbooksMappingType["last_synced_at"]
  metadata: QuickbooksMappingType["metadata"]
}

type OrderLinkView = {
  id: string
  medusa_order_id: string
  quickbooks_sales_receipt_id: string | null
  quickbooks_invoice_id: string | null
  sync_type: string | null
  last_synced_hash: string | null
  last_synced_at: QuickbooksMappingType["last_synced_at"]
  metadata: QuickbooksMappingType["metadata"]
}

type UpsertCustomerLinkInput = {
  medusa_customer_id: string
  quickbooks_customer_id: string
  last_synced_at?: Date | null
  metadata?: Record<string, unknown> | null
}

type UpsertOrderLinkInput = {
  medusa_order_id: string
  quickbooks_sales_receipt_id?: string | null
  quickbooks_invoice_id?: string | null
  sync_type?: string | null
  last_synced_hash?: string | null
  last_synced_at?: Date | null
  metadata?: Record<string, unknown> | null
}

type ProductSyncQueueView = {
  id: string
  product_id: string
  status: string
  attempts: number
  available_at: Date | null
  locked_at: Date | null
  last_error: string | null
}

let refreshInFlight: Promise<QuickbooksConnectionType> | null = null

const getRefreshErrorCode = (error: unknown) => {
  const faultCode = getQuickbooksFaultError(error)?.code
  if (faultCode !== undefined && faultCode !== null) {
    return faultCode
  }

  if (error && typeof error === "object" && "code" in error) {
    return (error as { code?: unknown }).code ?? null
  }

  return null
}

const toCustomerLinkView = (
  mapping: QuickbooksMappingType,
): CustomerLinkView => ({
  id: mapping.id,
  medusa_customer_id: mapping.medusa_id,
  quickbooks_customer_id: mapping.quickbooks_id || "",
  last_synced_at: mapping.last_synced_at,
  metadata: mapping.metadata,
})

const toOrderLinkView = (mapping: QuickbooksMappingType): OrderLinkView => {
  const isInvoice = mapping.sync_type === "invoice"

  return {
    id: mapping.id,
    medusa_order_id: mapping.medusa_id,
    quickbooks_invoice_id: isInvoice
      ? mapping.quickbooks_id
      : mapping.secondary_quickbooks_id,
    quickbooks_sales_receipt_id: isInvoice
      ? mapping.secondary_quickbooks_id
      : mapping.quickbooks_id,
    sync_type: mapping.sync_type,
    last_synced_hash: mapping.last_synced_hash,
    last_synced_at: mapping.last_synced_at,
    metadata: mapping.metadata,
  }
}

const toProductSyncQueueView = (
  row: QuickbooksSyncTransactionType,
): ProductSyncQueueView => ({
  id: row.id,
  product_id: row.medusa_id || "",
  status: row.status,
  attempts: row.attempts,
  available_at: row.available_at,
  locked_at: row.locked_at,
  last_error: row.error,
})

type OrderSyncQueueView = {
  id: string
  order_id: string
  status: string
  attempts: number
  available_at: Date | string | null
  locked_at: Date | string | null
  last_error: string | null
}

const toOrderSyncQueueView = (
  row: QuickbooksSyncTransactionType,
): OrderSyncQueueView => ({
  id: row.id,
  order_id: row.medusa_id || "",
  status: row.status,
  attempts: row.attempts,
  available_at: row.available_at,
  locked_at: row.locked_at,
  last_error: row.error,
})

type RefundSyncQueueView = {
  id: string
  refund_id: string
  status: string
  attempts: number
  available_at: Date | string | null
  locked_at: Date | string | null
  last_error: string | null
  metadata: Record<string, unknown> | null
}

const toRefundSyncQueueView = (
  row: QuickbooksSyncTransactionType,
): RefundSyncQueueView => ({
  id: row.id,
  refund_id: row.medusa_id || "",
  status: row.status,
  attempts: row.attempts,
  available_at: row.available_at,
  locked_at: row.locked_at,
  last_error: row.error,
  metadata: (row.metadata as Record<string, unknown> | null) ?? null,
})

class QuickbooksModuleService extends MedusaService({
  QuickbooksConnection,
  QuickbooksSettings,
  QuickbooksMapping,
  QuickbooksSyncTransaction,
}) {
  protected options_: QuickbooksModuleOptions

  constructor({}, options?: QuickbooksModuleOptions) {
    super(...arguments)
    this.options_ = options || {}
  }

  private getEncryptionKey() {
    const key =
      this.options_.encryptionKey?.trim() ||
      process.env.QUICKBOOKS_TOKEN_ENCRYPTION_KEY?.trim() ||
      process.env.COOKIE_SECRET?.trim()

    if (!key) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Missing QUICKBOOKS_TOKEN_ENCRYPTION_KEY or COOKIE_SECRET for QuickBooks token encryption.",
      )
    }

    return key
  }

  private decryptConnection(
    connection: QuickbooksConnectionType,
  ): QuickbooksConnectionType {
    const key = this.getEncryptionKey()

    return {
      ...connection,
      access_token: decryptToken(connection.access_token, key),
      refresh_token: decryptToken(connection.refresh_token, key),
    }
  }

  private encryptConnectionInput(input: UpsertConnectionInput) {
    const key = this.getEncryptionKey()

    return {
      ...input,
      access_token: encryptToken(input.access_token, key),
      refresh_token: encryptToken(input.refresh_token, key),
    }
  }

  private getClientConfig(connection?: { environment?: string | null }) {
    const config = getQuickbooksConfig()
    const connectionEnvironment =
      connection?.environment === "sandbox" ||
      connection?.environment === "production"
        ? connection.environment
        : null

    return {
      clientId: this.options_.clientId || config.clientId,
      clientSecret: this.options_.clientSecret || config.clientSecret,
      environment:
        connectionEnvironment ||
        this.options_.environment ||
        config.environment,
    }
  }

  private async requireTokenRef() {
    const connection = await this.getValidAccessToken()

    if (
      !connection?.access_token ||
      !connection.refresh_token ||
      !connection.realm_id
    ) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "QuickBooks is not connected.",
      )
    }

    return connection
  }

  async getConnection() {
    const connections = await this.listQuickbooksConnections({}, { take: 1 })
    const connection = connections[0] ?? null

    return connection ? this.decryptConnection(connection) : null
  }

  async upsertConnection(input: UpsertConnectionInput) {
    const existing = await this.listQuickbooksConnections({}, { take: 1 })
    const encrypted = this.encryptConnectionInput(input)
    const payload = {
      ...encrypted,
      status: input.status ?? "connected",
    }

    if (existing[0]) {
      const updated = await this.updateQuickbooksConnections({
        id: existing[0].id,
        ...payload,
      })

      return this.decryptConnection(updated)
    }

    const created = await this.createQuickbooksConnections(payload)
    return this.decryptConnection(created)
  }

  async clearConnection(updatedBy?: string | null) {
    const existing = await this.listQuickbooksConnections({}, { take: 1 })

    if (!existing[0]) {
      return null
    }

    const updated = await this.updateQuickbooksConnections({
      id: existing[0].id,
      access_token: null,
      refresh_token: null,
      realm_id: null,
      expires_at: null,
      company_name: null,
      oauth_state: null,
      oauth_state_expires_at: null,
      status: "disconnected",
      disconnected_at: new Date(),
      updated_by: updatedBy ?? null,
    })

    return this.decryptConnection(updated)
  }

  async beginOAuthState(nonce: string, expiresAt: Date) {
    const existing = await this.listQuickbooksConnections({}, { take: 1 })
    const config = getQuickbooksConfig()

    if (existing[0]) {
      const updated = await this.updateQuickbooksConnections({
        id: existing[0].id,
        oauth_state: nonce,
        oauth_state_expires_at: expiresAt,
      })

      return this.decryptConnection(updated)
    }

    const created = await this.createQuickbooksConnections({
      environment: config.environment,
      realm_id: null,
      access_token: null,
      refresh_token: null,
      status: "disconnected",
      oauth_state: nonce,
      oauth_state_expires_at: expiresAt,
    })

    return this.decryptConnection(created)
  }

  async clearOAuthState(connectionId?: string) {
    const existing = connectionId
      ? [{ id: connectionId }]
      : await this.listQuickbooksConnections({}, { take: 1 })

    if (!existing[0]) {
      return null
    }

    const updated = await this.updateQuickbooksConnections({
      id: existing[0].id,
      oauth_state: null,
      oauth_state_expires_at: null,
    })

    return this.decryptConnection(updated)
  }

  async consumeOAuthState(nonce: string) {
    const connection = await this.getConnection()

    if (!connection?.oauth_state || !connection.oauth_state_expires_at) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "QuickBooks OAuth state was not found. Start Connect again.",
      )
    }

    if (new Date(connection.oauth_state_expires_at).getTime() <= Date.now()) {
      await this.clearOAuthState(connection.id)
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "QuickBooks OAuth state has expired. Start Connect again.",
      )
    }

    const expected = Buffer.from(connection.oauth_state)
    const provided = Buffer.from(nonce)

    if (
      expected.length !== provided.length ||
      !timingSafeEqual(expected, provided)
    ) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "QuickBooks OAuth state mismatch.",
      )
    }

    await this.clearOAuthState(connection.id)
    return connection
  }

  async markConnectionError(
    connection: QuickbooksConnectionType,
    actorId?: string | null,
    expectedRefreshToken?: string | null,
  ) {
    const latest = (await this.getConnection()) ?? connection

    if (
      expectedRefreshToken &&
      latest.refresh_token &&
      latest.refresh_token !== expectedRefreshToken
    ) {
      return latest
    }

    return this.upsertConnection({
      environment: latest.environment || getQuickbooksConfig().environment,
      realm_id: latest.realm_id,
      access_token: latest.access_token,
      refresh_token: latest.refresh_token,
      expires_at: latest.expires_at ? new Date(latest.expires_at) : null,
      company_name: latest.company_name,
      status: "error" satisfies ConnectionStatus,
      updated_by: actorId ?? null,
    })
  }

  private runExclusiveRefresh(
    actorId?: string | null,
    options?: { force?: boolean },
  ) {
    if (!refreshInFlight) {
      refreshInFlight = this.refreshConnection(actorId, options).finally(() => {
        refreshInFlight = null
      })
    }

    return refreshInFlight
  }

  private async refreshConnection(
    actorId?: string | null,
    options?: { force?: boolean },
  ) {
    const latest = await this.getConnection()

    if (!latest?.refresh_token) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "QuickBooks is not connected.",
      )
    }

    if (
      !options?.force &&
      latest.status === "connected" &&
      latest.access_token &&
      latest.realm_id &&
      !isConnectionExpired(latest)
    ) {
      return latest
    }

    const attemptedRefreshToken = latest.refresh_token

    try {
      const refreshedToken = await refreshOauthToken(
        latest,
        getQuickbooksConfig(),
      )
      const stored = toRefreshedConnection(latest, refreshedToken, actorId)

      if (!stored.access_token || !stored.refresh_token || !stored.realm_id) {
        throw new MedusaError(
          MedusaError.Types.UNEXPECTED_STATE,
          "QuickBooks refresh did not return a usable token.",
        )
      }

      return await this.upsertConnection(stored)
    } catch (error) {
      const recovered = await this.getConnection()

      if (
        recovered &&
        canReuseRefreshedConnection(attemptedRefreshToken, recovered)
      ) {
        return recovered
      }

      await this.markConnectionError(latest, actorId, attemptedRefreshToken)

      logger.warn(
        `[quickbooks-sync] token refresh failed; skipping QuickBooks operation ${JSON.stringify(
          {
            code: getRefreshErrorCode(error),
            message:
              error instanceof Error ? error.message : "Unknown refresh error",
          },
        )}`,
      )

      throw error
    }
  }

  async forceRefreshAccessToken(actorId?: string | null) {
    const config = getQuickbooksConfig()

    if (!config.configured) {
      return null
    }

    try {
      return await this.runExclusiveRefresh(actorId, { force: true })
    } catch {
      return null
    }
  }

  async withAuthorizedCall<T>(
    actorId: string | null | undefined,
    call: (connection: QuickbooksConnectionType) => Promise<T>,
  ) {
    let connection = await this.getValidAccessToken(actorId)

    if (!connection) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "QuickBooks is not connected.",
      )
    }

    try {
      return await call(connection)
    } catch (error) {
      if (!isUnauthorizedQuickbooksError(error)) {
        throw error
      }

      connection = await this.forceRefreshAccessToken(actorId)

      if (!connection) {
        throw new MedusaError(
          MedusaError.Types.NOT_ALLOWED,
          "QuickBooks needs reconnect.",
        )
      }

      try {
        return await call(connection)
      } catch (retryError) {
        if (isUnauthorizedQuickbooksError(retryError)) {
          await this.markConnectionError(
            connection,
            actorId,
            connection.refresh_token,
          )
          throw new MedusaError(
            MedusaError.Types.NOT_ALLOWED,
            "QuickBooks needs reconnect.",
          )
        }

        throw retryError
      }
    }
  }

  async getValidAccessToken(actorId?: string | null) {
    const config = getQuickbooksConfig()

    if (!config.configured) {
      return null
    }

    let connection = await this.getConnection()

    if (!connection?.refresh_token || connection.status === "disconnected") {
      return null
    }

    // A previous refresh failure marks the connection "error". Retry that
    // refresh so a token rejected only by the local expiry check can recover.
    if (connection.status === "error" || isConnectionExpired(connection)) {
      try {
        connection = await this.runExclusiveRefresh(actorId)
      } catch {
        return null
      }
    }

    if (
      !connection?.access_token ||
      !connection.refresh_token ||
      !connection.realm_id ||
      connection.status === "error" ||
      connection.status === "disconnected"
    ) {
      return null
    }

    return connection
  }

  async getSettings() {
    const rows = await this.listQuickbooksSettings({}, { take: 1 })
    return rows[0] ?? null
  }

  async upsertSettings(input: UpsertSettingsInput) {
    const existing = await this.getSettings()

    if (existing) {
      return await this.updateQuickbooksSettings({
        id: existing.id,
        ...input,
      })
    }

    return await this.createQuickbooksSettings(input)
  }

  async getMapping(entityType: MappingEntityType, medusaId: string) {
    const rows = await this.listQuickbooksMappings({
      entity_type: entityType,
      medusa_id: medusaId,
    })

    return rows[0] ?? null
  }

  async upsertMapping(input: UpsertMappingInput) {
    const existing = await this.getMapping(
      input.entity_type as MappingEntityType,
      input.medusa_id,
    )

    if (existing) {
      return await this.updateQuickbooksMappings({
        id: existing.id,
        ...input,
      })
    }

    return await this.createQuickbooksMappings(input)
  }

  async getCustomerLinkByMedusaCustomerId(medusaCustomerId: string) {
    const mapping = await this.getMapping("customer", medusaCustomerId)
    return mapping ? toCustomerLinkView(mapping) : null
  }

  async upsertCustomerLink(input: UpsertCustomerLinkInput) {
    return toCustomerLinkView(
      await this.upsertMapping({
        entity_type: "customer",
        medusa_id: input.medusa_customer_id,
        quickbooks_id: input.quickbooks_customer_id,
        last_synced_at: input.last_synced_at ?? null,
        metadata: input.metadata ?? null,
      }),
    )
  }

  async upsertVariantLink(input: {
    medusa_variant_id: string
    quickbooks_item_id: string
    last_synced_at?: Date | null
    metadata?: Record<string, unknown> | null
  }) {
    return this.upsertMapping({
      entity_type: "variant",
      medusa_id: input.medusa_variant_id,
      quickbooks_id: input.quickbooks_item_id,
      last_synced_at: input.last_synced_at ?? null,
      metadata: input.metadata ?? null,
    })
  }

  async listVariantQuickbooksItemIds(variantIds: string[]) {
    const ids = [...new Set(variantIds.filter(Boolean))]
    const map = new Map<string, string>()

    if (!ids.length) {
      return map
    }

    const rows = await this.listQuickbooksMappings({
      entity_type: "variant",
      medusa_id: ids,
    })

    for (const row of rows) {
      if (row.medusa_id && row.quickbooks_id) {
        map.set(row.medusa_id, row.quickbooks_id)
      }
    }

    return map
  }

  async recordNeedsMapping(input: {
    kind: Extract<SyncTransactionKind, "product_sync" | "customer_sync">
    medusaId: string
    reason: string
    metadata?: Record<string, unknown> | null
  }) {
    const existing = (
      await this.listQuickbooksSyncTransactions(
        {
          kind: input.kind,
          medusa_id: input.medusaId,
          status: "needs_mapping" satisfies SyncTransactionStatus,
        },
        {
          order: { updated_at: "DESC" },
          take: 1,
        },
      )
    )[0]

    const payload = {
      kind: input.kind,
      medusa_id: input.medusaId,
      status: "needs_mapping" as const,
      available_at: new Date(),
      locked_at: null,
      error: input.reason.slice(0, 2000),
      metadata: input.metadata ?? null,
    }

    if (existing) {
      return await this.updateQuickbooksSyncTransactions({
        id: existing.id,
        ...payload,
      })
    }

    return await this.createQuickbooksSyncTransactions(payload)
  }

  async getOrderLinkByMedusaOrderId(medusaOrderId: string) {
    const mapping = await this.getMapping("order", medusaOrderId)
    return mapping ? toOrderLinkView(mapping) : null
  }

  async upsertOrderLink(input: UpsertOrderLinkInput) {
    const existing = await this.getMapping("order", input.medusa_order_id)
    const syncType =
      input.sync_type ??
      (input.quickbooks_invoice_id
        ? "invoice"
        : input.quickbooks_sales_receipt_id
          ? "sales_receipt"
          : existing?.sync_type) ??
      null

    const isInvoice = syncType === "invoice"
    const quickbooksId = isInvoice
      ? (input.quickbooks_invoice_id ?? existing?.quickbooks_id ?? null)
      : (input.quickbooks_sales_receipt_id ?? existing?.quickbooks_id ?? null)
    const secondaryId = isInvoice
      ? (input.quickbooks_sales_receipt_id ??
        existing?.secondary_quickbooks_id ??
        null)
      : (input.quickbooks_invoice_id ??
        existing?.secondary_quickbooks_id ??
        null)

    const payload: UpsertMappingInput = {
      entity_type: "order",
      medusa_id: input.medusa_order_id,
      quickbooks_id: quickbooksId,
      secondary_quickbooks_id: secondaryId,
      sync_type: syncType,
      last_synced_hash:
        input.last_synced_hash ?? existing?.last_synced_hash ?? null,
      last_synced_at: input.last_synced_at ?? existing?.last_synced_at ?? null,
      metadata: input.metadata ?? existing?.metadata ?? null,
    }

    if (existing) {
      const updated = await this.updateQuickbooksMappings({
        id: existing.id,
        ...payload,
      })
      return toOrderLinkView(updated)
    }

    const created = await this.createQuickbooksMappings(payload)
    return toOrderLinkView(created)
  }

  async listOrderLinks(
    filters: { medusa_order_id?: string } = {},
    config: {
      take?: number
      skip?: number
      order?: Record<string, "ASC" | "DESC">
    } = {},
  ) {
    const mappingFilters: Record<string, unknown> = {
      entity_type: "order",
    }

    if (filters.medusa_order_id) {
      mappingFilters.medusa_id = filters.medusa_order_id
    }

    const [rows, count] = await this.listAndCountQuickbooksMappings(
      mappingFilters,
      {
        take: config.take,
        skip: config.skip,
        order: config.order
          ? Object.fromEntries(
              Object.entries(config.order).map(([key, direction]) => [
                key === "last_synced_at" ? "last_synced_at" : key,
                direction,
              ]),
            )
          : { last_synced_at: "DESC" },
      },
    )

    return [rows.map(toOrderLinkView), count] as const
  }

  async enqueueProductSync(productId: string) {
    const existing = (
      await this.listQuickbooksSyncTransactions(
        {
          kind: "product_sync" satisfies SyncTransactionKind,
          medusa_id: productId,
        },
        {
          order: { updated_at: "DESC" },
          take: 1,
        },
      )
    )[0]

    const input = {
      kind: "product_sync" as const,
      medusa_id: productId,
      status: "pending",
      available_at: new Date(),
      locked_at: null,
      error: null,
    }

    if (existing) {
      const updated = await this.updateQuickbooksSyncTransactions({
        id: existing.id,
        ...input,
      })
      return toProductSyncQueueView(updated)
    }

    const created = await this.createQuickbooksSyncTransactions(input)
    return toProductSyncQueueView(created)
  }

  async getNextProductSyncQueueItem() {
    const rows = await this.listQuickbooksSyncTransactions(
      {
        kind: "product_sync",
        status: "pending",
        available_at: { $lte: new Date() },
      },
      {
        order: { available_at: "ASC" },
        take: 1,
      },
    )

    const item = rows[0]
    if (!item) {
      return null
    }

    const updated = await this.updateQuickbooksSyncTransactions({
      id: item.id,
      status: "processing",
      locked_at: new Date(),
    })

    return toProductSyncQueueView(updated)
  }

  async releaseStaleProductSyncQueueItems() {
    const staleBefore = new Date(Date.now() - 10 * 60 * 1000)
    const items = await this.listQuickbooksSyncTransactions({
      kind: "product_sync",
      status: "processing",
      locked_at: { $lte: staleBefore },
    })

    await Promise.all(
      items.map((item) =>
        this.updateQuickbooksSyncTransactions({
          id: item.id,
          status: "pending",
          available_at: new Date(),
          locked_at: null,
        }),
      ),
    )
  }

  async completeProductSyncQueueItem(id: string) {
    await this.updateQuickbooksSyncTransactions({
      id,
      status: "posted",
      locked_at: null,
      error: null,
    })
  }

  async retryProductSyncQueueItem(id: string, error: string, delayMs: number) {
    const item = await this.retrieveQuickbooksSyncTransaction(id)

    const updated = await this.updateQuickbooksSyncTransactions({
      id,
      status: "pending",
      attempts: item.attempts + 1,
      available_at: new Date(Date.now() + delayMs),
      locked_at: null,
      error: error.slice(0, 2000),
    })

    return toProductSyncQueueView(updated)
  }

  async enqueueCustomerSync(customerId: string) {
    const existing = (
      await this.listQuickbooksSyncTransactions(
        {
          kind: "customer_sync" satisfies SyncTransactionKind,
          medusa_id: customerId,
        },
        {
          order: { updated_at: "DESC" },
          take: 1,
        },
      )
    )[0]

    const input = {
      kind: "customer_sync" as const,
      medusa_id: customerId,
      status: "pending",
      available_at: new Date(),
      locked_at: null,
      error: null,
    }

    if (existing) {
      const updated = await this.updateQuickbooksSyncTransactions({
        id: existing.id,
        ...input,
      })
      return toProductSyncQueueView(updated)
    }

    const created = await this.createQuickbooksSyncTransactions(input)
    return toProductSyncQueueView(created)
  }

  async getNextCustomerSyncQueueItem() {
    const rows = await this.listQuickbooksSyncTransactions(
      {
        kind: "customer_sync",
        status: "pending",
        available_at: { $lte: new Date() },
      },
      {
        order: { available_at: "ASC" },
        take: 1,
      },
    )

    const item = rows[0]
    if (!item) {
      return null
    }

    const updated = await this.updateQuickbooksSyncTransactions({
      id: item.id,
      status: "processing",
      locked_at: new Date(),
    })

    return toProductSyncQueueView(updated)
  }

  async releaseStaleCustomerSyncQueueItems() {
    const staleBefore = new Date(Date.now() - 10 * 60 * 1000)
    const items = await this.listQuickbooksSyncTransactions({
      kind: "customer_sync",
      status: "processing",
      locked_at: { $lte: staleBefore },
    })

    await Promise.all(
      items.map((item) =>
        this.updateQuickbooksSyncTransactions({
          id: item.id,
          status: "pending",
          available_at: new Date(),
          locked_at: null,
        }),
      ),
    )
  }

  async completeCustomerSyncQueueItem(id: string) {
    await this.updateQuickbooksSyncTransactions({
      id,
      status: "posted",
      locked_at: null,
      error: null,
    })
  }

  async retryCustomerSyncQueueItem(id: string, error: string, delayMs: number) {
    const item = await this.retrieveQuickbooksSyncTransaction(id)

    const updated = await this.updateQuickbooksSyncTransactions({
      id,
      status: "pending",
      attempts: item.attempts + 1,
      available_at: new Date(Date.now() + delayMs),
      locked_at: null,
      error: error.slice(0, 2000),
    })

    return toProductSyncQueueView(updated)
  }

  async enqueueOrderSync(orderId: string) {
    const existing = (
      await this.listQuickbooksSyncTransactions(
        {
          kind: "order_sync" satisfies SyncTransactionKind,
          medusa_id: orderId,
        },
        {
          order: { updated_at: "DESC" },
          take: 1,
        },
      )
    )[0]

    if (existing?.status === "excluded") {
      return toOrderSyncQueueView(existing)
    }

    const input = {
      kind: "order_sync" as const,
      medusa_id: orderId,
      status: "pending",
      available_at: new Date(),
      locked_at: null,
      error: null,
    }

    if (existing) {
      const updated = await this.updateQuickbooksSyncTransactions({
        id: existing.id,
        ...input,
      })
      return toOrderSyncQueueView(updated)
    }

    const created = await this.createQuickbooksSyncTransactions(input)
    return toOrderSyncQueueView(created)
  }

  async getNextOrderSyncQueueItem() {
    const rows = await this.listQuickbooksSyncTransactions(
      {
        kind: "order_sync",
        status: "pending",
        available_at: { $lte: new Date() },
      },
      {
        order: { available_at: "ASC" },
        take: 1,
      },
    )

    const item = rows[0]
    if (!item) {
      return null
    }

    const updated = await this.updateQuickbooksSyncTransactions({
      id: item.id,
      status: "processing",
      locked_at: new Date(),
    })

    return toOrderSyncQueueView(updated)
  }

  async releaseStaleOrderSyncQueueItems() {
    const staleBefore = new Date(Date.now() - 10 * 60 * 1000)
    const items = await this.listQuickbooksSyncTransactions({
      kind: "order_sync",
      status: "processing",
      locked_at: { $lte: staleBefore },
    })

    await Promise.all(
      items.map((item) =>
        this.updateQuickbooksSyncTransactions({
          id: item.id,
          status: "pending",
          available_at: new Date(),
          locked_at: null,
        }),
      ),
    )
  }

  async completeOrderSyncQueueItem(id: string) {
    await this.updateQuickbooksSyncTransactions({
      id,
      status: "posted",
      locked_at: null,
      error: null,
    })
  }

  async retryOrderSyncQueueItem(id: string, error: string, delayMs: number) {
    const item = await this.retrieveQuickbooksSyncTransaction(id)

    const updated = await this.updateQuickbooksSyncTransactions({
      id,
      status: "pending",
      attempts: item.attempts + 1,
      available_at: new Date(Date.now() + delayMs),
      locked_at: null,
      error: error.slice(0, 2000),
    })

    return toOrderSyncQueueView(updated)
  }

  async getRefundLinkByMedusaRefundId(medusaRefundId: string) {
    const mapping = await this.getMapping("refund", medusaRefundId)
    return mapping
      ? {
          id: mapping.id,
          medusa_refund_id: mapping.medusa_id,
          quickbooks_id: mapping.quickbooks_id,
          sync_type: mapping.sync_type,
          last_synced_at: mapping.last_synced_at,
          metadata: mapping.metadata,
        }
      : null
  }

  async upsertRefundLink(input: {
    medusa_refund_id: string
    quickbooks_id: string
    sync_type: "refund_receipt" | "credit_memo"
    last_synced_at?: Date | null
    metadata?: Record<string, unknown> | null
  }) {
    return this.upsertMapping({
      entity_type: "refund",
      medusa_id: input.medusa_refund_id,
      quickbooks_id: input.quickbooks_id,
      sync_type: input.sync_type,
      last_synced_at: input.last_synced_at ?? null,
      metadata: input.metadata ?? null,
    })
  }

  async enqueueRefundSync(
    refundId: string,
    metadata?: Record<string, unknown> | null,
  ) {
    const existing = (
      await this.listQuickbooksSyncTransactions(
        {
          kind: "refund" satisfies SyncTransactionKind,
          medusa_id: refundId,
        },
        {
          order: { updated_at: "DESC" },
          take: 1,
        },
      )
    )[0]

    if (existing?.status === "excluded") {
      return toRefundSyncQueueView(existing)
    }

    const input = {
      kind: "refund" as const,
      medusa_id: refundId,
      status: "pending",
      available_at: new Date(),
      locked_at: null,
      error: null,
      metadata: metadata ?? existing?.metadata ?? null,
    }

    if (existing) {
      const updated = await this.updateQuickbooksSyncTransactions({
        id: existing.id,
        ...input,
      })
      return toRefundSyncQueueView(updated)
    }

    const created = await this.createQuickbooksSyncTransactions(input)
    return toRefundSyncQueueView(created)
  }

  async getNextRefundSyncQueueItem() {
    const rows = await this.listQuickbooksSyncTransactions(
      {
        kind: "refund",
        status: "pending",
        available_at: { $lte: new Date() },
      },
      {
        order: { available_at: "ASC" },
        take: 1,
      },
    )

    const item = rows[0]
    if (!item) {
      return null
    }

    const updated = await this.updateQuickbooksSyncTransactions({
      id: item.id,
      status: "processing",
      locked_at: new Date(),
    })

    return toRefundSyncQueueView(updated)
  }

  async releaseStaleRefundSyncQueueItems() {
    const staleBefore = new Date(Date.now() - 10 * 60 * 1000)
    const items = await this.listQuickbooksSyncTransactions({
      kind: "refund",
      status: "processing",
      locked_at: { $lte: staleBefore },
    })

    await Promise.all(
      items.map((item) =>
        this.updateQuickbooksSyncTransactions({
          id: item.id,
          status: "pending",
          available_at: new Date(),
          locked_at: null,
        }),
      ),
    )
  }

  async completeRefundSyncQueueItem(id: string) {
    await this.updateQuickbooksSyncTransactions({
      id,
      status: "posted",
      locked_at: null,
      error: null,
    })
  }

  async retryRefundSyncQueueItem(id: string, error: string, delayMs: number) {
    const item = await this.retrieveQuickbooksSyncTransaction(id)

    const updated = await this.updateQuickbooksSyncTransactions({
      id,
      status: "pending",
      attempts: item.attempts + 1,
      available_at: new Date(Date.now() + delayMs),
      locked_at: null,
      error: error.slice(0, 2000),
    })

    return toRefundSyncQueueView(updated)
  }

  async queryAccounts(criteria?: Parameters<typeof qbClient.queryAccounts>[2]) {
    const connection = await this.requireTokenRef()
    return await qbClient.queryAccounts(
      connection,
      this.getClientConfig(connection),
      criteria,
    )
  }

  async queryItems(criteria?: Parameters<typeof qbClient.queryItems>[2]) {
    const connection = await this.requireTokenRef()
    return await qbClient.queryItems(
      connection,
      this.getClientConfig(connection),
      criteria,
    )
  }

  async queryCustomers(
    criteria?: Parameters<typeof qbClient.queryCustomers>[2],
  ) {
    const connection = await this.requireTokenRef()
    return await qbClient.queryCustomers(
      connection,
      this.getClientConfig(connection),
      criteria,
    )
  }

  async queryTaxCodes(criteria?: Parameters<typeof qbClient.queryTaxCodes>[2]) {
    const connection = await this.requireTokenRef()
    return await qbClient.queryTaxCodes(
      connection,
      this.getClientConfig(connection),
      criteria,
    )
  }

  async queryTaxRates(criteria?: Parameters<typeof qbClient.queryTaxRates>[2]) {
    const connection = await this.requireTokenRef()
    return await qbClient.queryTaxRates(
      connection,
      this.getClientConfig(connection),
      criteria,
    )
  }

  async createSalesReceipt(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createSalesReceipt(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }

  async createInvoice(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createInvoice(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }

  async createPayment(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createPayment(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }

  async createRefundReceipt(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createRefundReceipt(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }

  async createCreditMemo(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createCreditMemo(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }

  async createDeposit(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createDeposit(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }

  async createFeeExpense(payload: Record<string, unknown>) {
    const connection = await this.requireTokenRef()
    return await qbClient.createFeeExpense(
      connection,
      this.getClientConfig(connection),
      payload,
    )
  }
}

export default QuickbooksModuleService
