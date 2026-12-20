import { defineMiddlewares } from "@medusajs/framework/http";

export default defineMiddlewares({
  routes: [
    {
      method: ["POST"],
      matcher: "/hooks/stripe/payouts",
      bodyParser: { preserveRawBody: true },
    },
  ],
});
