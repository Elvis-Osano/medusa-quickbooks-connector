import { defineLink } from "@medusajs/framework/utils"
import OrderModule from "@medusajs/medusa/order"

import QuickbooksModule from "../modules/quickbooks"

export default defineLink(
  {
    linkable: QuickbooksModule.linkable.quickbooksMapping,
    field: "medusa_id",
  },
  OrderModule.linkable.order,
  {
    readOnly: true,
  },
)
