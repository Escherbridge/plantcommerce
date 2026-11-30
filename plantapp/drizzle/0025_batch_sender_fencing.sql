-- Additive: a lease token on the affiliate batch claim and the time of the batch's last Stripe send. Nullable columns,
-- no row updates. Not journaled. Applied by ensureAdditiveMigrations() after 0024. Every step is guarded.
-- See src/lib/server/AGENTS.md "Held money" (batch sender).
-- Rollback: ALTER TABLE "public"."affiliate_payout_batch" DROP COLUMN "send_lease_token", DROP COLUMN "send_last_sent_at";

BEGIN;

DO $$
BEGIN
	IF to_regclass('public.affiliate_payout_batch') IS NOT NULL THEN
		ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN IF NOT EXISTS "send_lease_token" text;
		ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN IF NOT EXISTS "send_last_sent_at" timestamp with time zone;
	END IF;
END $$;

COMMIT;
