import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261218202533 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "quickbooks_connection" ("id" text not null, "realm_id" text null, "access_token" text null, "refresh_token" text null, "expires_at" timestamptz null, "company_name" text null, "environment" text not null default 'sandbox', "status" text not null default 'disconnected', "oauth_state" text null, "oauth_state_expires_at" timestamptz null, "connected_at" timestamptz null, "disconnected_at" timestamptz null, "updated_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "quickbooks_connection_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_quickbooks_connection_deleted_at" ON "quickbooks_connection" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "quickbooks_mapping" ("id" text not null, "entity_type" text not null, "medusa_id" text not null, "quickbooks_id" text null, "secondary_quickbooks_id" text null, "sync_type" text null, "last_synced_hash" text null, "last_synced_at" timestamptz null, "metadata" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "quickbooks_mapping_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_quickbooks_mapping_deleted_at" ON "quickbooks_mapping" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "quickbooks_settings" ("id" text not null, "quickbooks_product_income_account_id" text null, "quickbooks_product_income_account_name" text null, "quickbooks_price_currency" text null, "quickbooks_order_tax_treatment" text null, "quickbooks_order_tax_code_id" text null, "quickbooks_order_tax_code_name" text null, "quickbooks_order_tax_code_mappings" jsonb null, "quickbooks_order_doc_number_prefix" text null, "clearing_account_id" text null, "clearing_account_name" text null, "bank_account_id" text null, "bank_account_name" text null, "undeposited_funds_account_id" text null, "undeposited_funds_account_name" text null, "fees_account_id" text null, "fees_account_name" text null, "refunds_account_id" text null, "refunds_account_name" text null, "adjustments_account_id" text null, "adjustments_account_name" text null, "shipping_item_id" text null, "shipping_item_name" text null, "discount_item_id" text null, "discount_item_name" text null, "default_sales_item_id" text null, "default_sales_item_name" text null, "default_customer_id" text null, "default_customer_name" text null, "import_start_date" timestamptz null, "auto_post" boolean not null default true, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "quickbooks_settings_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_quickbooks_settings_deleted_at" ON "quickbooks_settings" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "quickbooks_sync_transaction" ("id" text not null, "kind" text not null, "status" text not null default 'pending', "medusa_id" text null, "quickbooks_id" text null, "doc_number" text null, "payload" jsonb null, "error" text null, "metadata" jsonb null, "available_at" timestamptz null, "locked_at" timestamptz null, "attempts" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "quickbooks_sync_transaction_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_quickbooks_sync_transaction_deleted_at" ON "quickbooks_sync_transaction" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "quickbooks_connection" cascade;`);

    this.addSql(`drop table if exists "quickbooks_mapping" cascade;`);

    this.addSql(`drop table if exists "quickbooks_settings" cascade;`);

    this.addSql(`drop table if exists "quickbooks_sync_transaction" cascade;`);
  }

}
