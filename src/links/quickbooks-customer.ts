import { defineLink } from "@medusajs/framework/utils"
import CustomerModule from "@medusajs/medusa/customer"

import QuickbooksModule from "../modules/quickbooks"

export default defineLink(
  {
    linkable: QuickbooksModule.linkable.quickbooksMapping,
    field: "medusa_id",
  },
  CustomerModule.linkable.customer,
  {
    readOnly: true,
  },
)
