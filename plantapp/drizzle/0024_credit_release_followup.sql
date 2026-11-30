-- Additive: a lease token and the time of the last Stripe send on each credit payment attempt, and a review hold for
-- transfers Stripe holds that no payout_transfer row records (found after an attempt closed, or by the admin's
-- "Check for unrecorded transfers"). Nullable columns, one new table, no FKs, no row updates. Not journaled. Applied by
-- ensureAdditiveMigrations() after 0023. Every step is guarded. See src/lib/server/AGENTS.md "Held money".
-- Rollback (only while no hold row exists): DROP TABLE "public"."affiliate_unrecorded_transfer";
-- ALTER TABLE "public"."affiliate_credit_payment" DROP COLUMN "lease_token", DROP COLUMN "last_sent_at";

BEGIN;

DO $$
BEGIN
	IF to_regclass('public.affiliate_credit_payment') IS NOT NULL THEN
		ALTER TABLE "public"."affiliate_credit_payment" ADD COLUMN IF NOT EXISTS "lease_token" text;
		ALTER TABLE "public"."affiliate_credit_payment" ADD COLUMN IF NOT EXISTS "last_sent_at" timestamp with time zone;
	END IF;
END $$;

CREATE TABLE IF NOT EXISTS "public"."affiliate_unrecorded_transfer" (
	"id" text PRIMARY KEY NOT NULL,
	"stripe_transfer_id" text NOT NULL,
	"affiliate_id" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"amount_minor" bigint NOT NULL,
	"destination" text NOT NULL,
	"credit_id" text,
	"batch_id" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"debt_minor" bigint DEFAULT 0 NOT NULL,
	"resolved_by" text,
	"resolved_reason" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "affiliate_unrecorded_transfer_status_check" CHECK ("status" IN ('open', 'counted_paid', 'reversed')),
	CONSTRAINT "affiliate_unrecorded_transfer_amount_check" CHECK ("amount_minor" > 0),
	CONSTRAINT "affiliate_unrecorded_transfer_debt_check" CHECK ("debt_minor" BETWEEN 0 AND "amount_minor")
);

-- One hold per Stripe transfer: raising it again (a repeated check) does nothing.
CREATE UNIQUE INDEX IF NOT EXISTS "affiliate_unrecorded_transfer_stripe_idx"
	ON "public"."affiliate_unrecorded_transfer" USING btree ("stripe_transfer_id");

CREATE INDEX IF NOT EXISTS "affiliate_unrecorded_transfer_affiliate_idx"
	ON "public"."affiliate_unrecorded_transfer" USING btree ("affiliate_id", "currency");

COMMIT;
