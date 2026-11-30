-- Additive: credit that a held affiliate batch could not carry, kept as its own item until an admin pays it against one
-- of the affiliate's funded orders or writes it off; plus a retry counter on the batch. Nullable or defaulted, no FKs,
-- no row updates. Not journaled. Applied by ensureAdditiveMigrations() after 0022. Every step is guarded.
-- Rollback (only while no item has been created): DROP TABLE "public"."affiliate_credit_item";
-- ALTER TABLE "public"."affiliate_payout_batch" DROP COLUMN "send_attempt";

BEGIN;

CREATE TABLE IF NOT EXISTS "public"."affiliate_credit_item" (
	"id" text PRIMARY KEY NOT NULL,
	"affiliate_id" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"amount_minor" bigint NOT NULL,
	"settled_minor" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'held' NOT NULL,
	"source_batch_id" text,
	"hold_note" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" text,
	"closed_reason" text,
	"closed_at" timestamp with time zone,
	CONSTRAINT "affiliate_credit_item_status_check" CHECK ("status" IN ('held', 'paid', 'written_off'))
);

CREATE INDEX IF NOT EXISTS "affiliate_credit_item_affiliate_idx"
	ON "public"."affiliate_credit_item" USING btree ("affiliate_id", "currency");

DO $$
BEGIN
	IF to_regclass('public.affiliate_payout_batch') IS NOT NULL THEN
		ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN IF NOT EXISTS "send_attempt" integer;
	END IF;
END $$;

COMMIT;
