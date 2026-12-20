import { InferTypeOf } from "@medusajs/framework/types"
import { model } from "@medusajs/framework/utils"

const QuickbooksMapping = model.define("quickbooks_mapping", {
  id: model.id().primaryKey(),
  entity_type: model.text(),
  medusa_id: model.text(),
  quickbooks_id: model.text().nullable(),
  secondary_quickbooks_id: model.text().nullable(),
  sync_type: model.text().nullable(),
  last_synced_hash: model.text().nullable(),
  last_synced_at: model.dateTime().nullable(),
  metadata: model.json().nullable(),
})

export default QuickbooksMapping

export type QuickbooksMappingType = InferTypeOf<typeof QuickbooksMapping>
