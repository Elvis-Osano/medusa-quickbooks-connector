import { defineLink } from "@medusajs/framework/utils"
import ProductModule from "@medusajs/medusa/product"

import QuickbooksModule from "../modules/quickbooks"

export default defineLink(
  {
    linkable: QuickbooksModule.linkable.quickbooksMapping,
    field: "medusa_id",
  },
  ProductModule.linkable.product,
  {
    readOnly: true,
  },
)
