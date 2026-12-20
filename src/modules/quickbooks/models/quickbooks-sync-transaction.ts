import { InferTypeOf } from "@medusajs/framework/types"
import { model } from "@medusajs/framework/utils"

const QuickbooksSyncTransaction = model.define("quickbooks_sync_transaction", {
  id: model.id().primaryKey(),
  kind: model.text(),
  status: model.text().default("pending"),
  medusa_id: model.text().nullable(),
  quickbooks_id: model.text().nullable(),
  doc_number: model.text().nullable(),
  payload: model.json().nullable(),
  error: model.text().nullable(),
  metadata: model.json().nullable(),
  available_at: model.dateTime().nullable(),
  locked_at: model.dateTime().nullable(),
  attempts: model.number().default(0),
})

export default QuickbooksSyncTransaction

export type QuickbooksSyncTransactionType = InferTypeOf<
  typeof QuickbooksSyncTransaction
>
