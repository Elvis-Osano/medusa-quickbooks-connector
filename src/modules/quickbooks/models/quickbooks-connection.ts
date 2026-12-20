import { InferTypeOf } from "@medusajs/framework/types"
import { model } from "@medusajs/framework/utils"

const QuickbooksConnection = model.define("quickbooks_connection", {
  id: model.id().primaryKey(),
  realm_id: model.text().nullable(),
  access_token: model.text().nullable(),
  refresh_token: model.text().nullable(),
  expires_at: model.dateTime().nullable(),
  company_name: model.text().nullable(),
  environment: model.text().default("sandbox"),
  status: model.text().default("disconnected"),
  oauth_state: model.text().nullable(),
  oauth_state_expires_at: model.dateTime().nullable(),
  connected_at: model.dateTime().nullable(),
  disconnected_at: model.dateTime().nullable(),
  updated_by: model.text().nullable(),
})

export default QuickbooksConnection

export type QuickbooksConnectionType = InferTypeOf<typeof QuickbooksConnection>
