export type QuickbooksModuleOptions = {
  encryptionKey?: string
  clientId?: string
  clientSecret?: string
  environment?: "sandbox" | "production"
  redirectUri?: string
}

export type MappingEntityType =
  | "customer"
  | "variant"
  | "order"
  | "product_sync"
  | "refund"

export type SyncTransactionKind =
  | "sales_receipt"
  | "invoice"
  | "payment"
  | "refund"
  | "deposit"
  | "fee_expense"
  | "product_sync"
  | "customer_sync"
  | "order_sync"

export type SyncTransactionStatus =
  | "pending"
  | "processing"
  | "ready_to_confirm"
  | "posted"
  | "error"
  | "excluded"
  | "needs_mapping"

export type ConnectionStatus = "connected" | "disconnected" | "error"

export const QUICKBOOKS_MINOR_VERSION = 75

export const TOKEN_CIPHER_PREFIX = "enc:v1:"
