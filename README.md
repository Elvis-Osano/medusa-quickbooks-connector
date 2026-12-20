# Medusa QuickBooks Connector

Medusa v2 plugin that connects a Medusa store to QuickBooks Online. It synchronizes customers, products, orders, and refunds, and imports Stripe payouts for review and posting in QuickBooks. The plugin adds admin pages for connection, settings, sync status, payouts, and the review queue.

## Compatibility

This plugin targets Medusa `2.25.0`.

## Installation

Install the package in your Medusa application:

```bash
yarn add medusa-quickbook-connector
```

Register the plugin in `medusa-config.ts`. Registering it also registers the QuickBooks module.

```ts
import { defineConfig, loadEnv } from "@medusajs/framework/utils"

loadEnv(process.env.NODE_ENV || "development", process.cwd())

module.exports = defineConfig({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    http: {
      storeCors: process.env.STORE_CORS!,
      adminCors: process.env.ADMIN_CORS!,
      authCors: process.env.AUTH_CORS!,
      jwtSecret: process.env.JWT_SECRET,
      cookieSecret: process.env.COOKIE_SECRET,
    },
  },
  plugins: [
    {
      resolve: "medusa-quickbook-connector",
      options: {
        encryptionKey:
          process.env.QUICKBOOKS_TOKEN_ENCRYPTION_KEY ||
          process.env.COOKIE_SECRET,
      },
    },
  ],
})
```

The `encryptionKey` option is optional. If it is omitted, the module uses `QUICKBOOKS_TOKEN_ENCRYPTION_KEY`, then `COOKIE_SECRET`.

Apply the QuickBooks module migration and module links in the Medusa application:

```bash
yarn medusa db:migrate
```

## Environment variables

Set these in the Medusa application's environment. `.env.template` lists the same names.

| Variable | Purpose |
| --- | --- |
| `QUICKBOOKS_CLIENT_ID` | Client ID from the Intuit developer app. |
| `QUICKBOOKS_CLIENT_SECRET` | Client secret from the Intuit developer app. |
| `QUICKBOOKS_ENVIRONMENT` | `sandbox` for development or `production` for live QuickBooks. Defaults to `sandbox`. |
| `MEDUSA_BACKEND_URL` | Public URL of the Medusa backend, used to build the OAuth callback URL. |
| `QUICKBOOKS_REDIRECT_URI` | OAuth redirect URI. It must match the redirect URI configured in the Intuit app. Defaults to `{MEDUSA_BACKEND_URL}/admin/quickbooks/callback`. |
| `QUICKBOOKS_TOKEN_ENCRYPTION_KEY` | Key used to encrypt stored QuickBooks access and refresh tokens. Falls back to `COOKIE_SECRET`. |
| `QUICKBOOKS_STATE_SECRET` | Optional secret used to sign the OAuth state. Falls back to `COOKIE_SECRET`, `JWT_SECRET`, or `QUICKBOOKS_CLIENT_SECRET`. |
| `STRIPE_API_KEY` | Stripe secret API key used to import payouts. |
| `STRIPE_PAYOUT_WEBHOOK_SECRET` | Signing secret for the Stripe payout webhook. Keep it separate from the payment webhook secret. |

Optional settings:

| Variable | Purpose |
| --- | --- |
| `QUICKBOOKS_DEBUG` | Set to `true` to enable QuickBooks client debug output. |
| `QUICKBOOKS_LOGGING` | Set to `true` to enable Intuit OAuth logging. |
| `QUICKBOOKS_PRICE_CURRENCY` | Currency used when syncing product prices. Defaults to `usd`. |
| `QUICKBOOKS_SYNC_CUSTOMER_INTERVAL_MS` | Customer queue interval in milliseconds. Defaults to `3000`. |
| `QUICKBOOKS_SYNC_ORDER_INTERVAL_MS` | Order queue interval in milliseconds. Defaults to `3000`. |
| `QUICKBOOKS_SYNC_PRODUCT_INTERVAL_MS` | Product queue interval in milliseconds. Defaults to `3000`. |
| `QUICKBOOKS_SYNC_REFUND_INTERVAL_MS` | Refund queue interval in milliseconds. Defaults to `3000`. |

## OAuth callback

Add this redirect URI to the Intuit developer app:

```text
{MEDUSA_BACKEND_URL}/admin/quickbooks/callback
```

After connecting, the callback returns to the QuickBooks settings page in the Medusa Admin at `/app/quickbooks/settings`.

## Stripe payout webhook

Configure a Stripe webhook endpoint at:

```text
{MEDUSA_BACKEND_URL}/hooks/stripe/payouts
```

Subscribe it to `payout.paid`, `payout.failed`, and `payout.canceled`. Store that endpoint's signing secret in `STRIPE_PAYOUT_WEBHOOK_SECRET`.

For local development:

```bash
stripe listen --forward-to localhost:9000/hooks/stripe/payouts
```

## Local plugin development

Build the plugin:

```bash
yarn build
```

Publish it to the local Yalc registry:

```bash
yarn medusa plugin:publish
```

In the Medusa application, install it from that registry:

```bash
yarn medusa plugin:add medusa-quickbook-connector
```

To rebuild and republish on every change, run this in the plugin directory:

```bash
yarn medusa plugin:develop
```

Run the unit tests with:

```bash
yarn test:unit
```
