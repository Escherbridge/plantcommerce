-- Additive: a refund or dispute that reaches us before the order row exists is parked here and applied inside the
-- transaction that creates the order. No changes to existing rows. Not journaled. Applied by ensureAdditiveMigrations() after 0020.

BEGIN;

CREATE TABLE IF NOT EXISTS "public"."pending_money_event" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"event_type" text NOT NULL,
	"charge_id" text,
	"payment_intent_id" text,
	"transfer_group" text,
	"object" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"applied_at" timestamp with time zone,
	"applied_order_id" integer,
	"failure_reason" text,
	CONSTRAINT "pending_money_event_status_check" CHECK ("status" IN ('pending', 'applied', 'expired', 'failed'))
);

CREATE INDEX IF NOT EXISTS "pending_money_event_charge_idx"
	ON "public"."pending_money_event" USING btree ("charge_id") WHERE "status" = 'pending';
CREATE INDEX IF NOT EXISTS "pending_money_event_intent_idx"
	ON "public"."pending_money_event" USING btree ("payment_intent_id") WHERE "status" = 'pending';
CREATE INDEX IF NOT EXISTS "pending_money_event_group_idx"
	ON "public"."pending_money_event" USING btree ("transfer_group") WHERE "status" = 'pending';

COMMIT;
