-- Additive: credit that a held affiliate batch could not carry, kept as its own item until an admin pays it against one
-- of the affiliate's funded orders or writes it off; the payment attempts against it (claim before Stripe); a retry
-- counter on the batch; and a channel on payout_transfer so money settled outside Stripe never reads as a transfer.
-- New tables, nullable or defaulted columns, no FKs, no row updates. Not journaled. Applied by
-- ensureAdditiveMigrations() after 0022. Every step is guarded, so a database that ran an earlier draft of this file
-- gains the later columns and constraints on the next boot. See src/lib/server/AGENTS.md "Held money".
-- Rollback (only while no item has been created): DROP TABLE "public"."affiliate_credit_payment";
-- DROP TABLE "public"."affiliate_credit_item"; ALTER TABLE "public"."affiliate_payout_batch" DROP COLUMN "send_attempt";
-- ALTER TABLE "public"."payout_transfer" DROP COLUMN "channel";

BEGIN;

CREATE TABLE IF NOT EXISTS "public"."affiliate_credit_item" (
	"id" text PRIMARY KEY NOT NULL,
	"affiliate_id" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"amount_minor" bigint NOT NULL,
	"settled_minor" bigint DEFAULT 0 NOT NULL,
	"written_off_minor" bigint DEFAULT 0 NOT NULL,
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

ALTER TABLE "public"."affiliate_credit_item" ADD COLUMN IF NOT EXISTS "written_off_minor" bigint DEFAULT 0 NOT NULL;

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'affiliate_credit_item_amount_check') THEN
		ALTER TABLE "public"."affiliate_credit_item"
			ADD CONSTRAINT "affiliate_credit_item_amount_check" CHECK ("amount_minor" > 0);
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'affiliate_credit_item_settled_check') THEN
		ALTER TABLE "public"."affiliate_credit_item"
			ADD CONSTRAINT "affiliate_credit_item_settled_check" CHECK ("settled_minor" BETWEEN 0 AND "amount_minor");
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'affiliate_credit_item_written_off_check') THEN
		ALTER TABLE "public"."affiliate_credit_item"
			ADD CONSTRAINT "affiliate_credit_item_written_off_check"
			CHECK ("written_off_minor" >= 0 AND "settled_minor" + "written_off_minor" <= "amount_minor");
	END IF;
END $$;

CREATE INDEX IF NOT EXISTS "affiliate_credit_item_affiliate_idx"
	ON "public"."affiliate_credit_item" USING btree ("affiliate_id", "currency");

-- One item per source batch: a repeated "set credit aside" cannot create the same credit twice.
CREATE UNIQUE INDEX IF NOT EXISTS "affiliate_credit_item_source_batch_idx"
	ON "public"."affiliate_credit_item" USING btree ("source_batch_id") WHERE "source_batch_id" IS NOT NULL;

-- A payment attempt is claimed here before Stripe is called; its parameters are what is sent and re-sent.
CREATE TABLE IF NOT EXISTS "public"."affiliate_credit_payment" (
	"id" text PRIMARY KEY NOT NULL,
	"credit_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" varchar(3) NOT NULL,
	"order_id" integer NOT NULL,
	"source_charge" text NOT NULL,
	"destination" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"review_reason" text,
	"failure_reason" text,
	"stripe_transfer_id" text,
	"sent_minor" bigint,
	"closed_by" text,
	"closed_at" timestamp with time zone,
	CONSTRAINT "affiliate_credit_payment_status_check" CHECK ("status" IN ('sending', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "affiliate_credit_payment_amount_check" CHECK ("amount_minor" > 0),
	CONSTRAINT "affiliate_credit_payment_attempt_check" CHECK ("attempt" > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "affiliate_credit_payment_attempt_idx"
	ON "public"."affiliate_credit_payment" USING btree ("credit_id", "attempt");

-- At most one attempt in flight per item, enforced by the database, not only by the code.
CREATE UNIQUE INDEX IF NOT EXISTS "affiliate_credit_payment_in_flight_idx"
	ON "public"."affiliate_credit_payment" USING btree ("credit_id") WHERE "status" = 'sending';

DO $$
BEGIN
	IF to_regclass('public.affiliate_payout_batch') IS NOT NULL THEN
		ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN IF NOT EXISTS "send_attempt" integer;
	END IF;
	IF to_regclass('public.payout_transfer') IS NOT NULL THEN
		ALTER TABLE "public"."payout_transfer" ADD COLUMN IF NOT EXISTS "channel" text DEFAULT 'stripe' NOT NULL;
		IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payout_transfer_channel_check') THEN
			ALTER TABLE "public"."payout_transfer"
				ADD CONSTRAINT "payout_transfer_channel_check" CHECK ("channel" IN ('stripe', 'outside_stripe'));
		END IF;
	END IF;
END $$;

COMMIT;
