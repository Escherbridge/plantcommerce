-- Additive: who approved a money-moving payout. Nullable, no FKs, no row updates. Not journaled.
-- Applied by ensureAdditiveMigrations() after 0021. Every step is guarded so a repeat or a missing table is a no-op.

BEGIN;

DO $$
BEGIN
	IF to_regclass('public.payout_transfer') IS NOT NULL THEN
		ALTER TABLE "public"."payout_transfer" ADD COLUMN IF NOT EXISTS "approved_by" text;
		ALTER TABLE "public"."payout_transfer" ADD COLUMN IF NOT EXISTS "approved_at" timestamp with time zone;
	END IF;
	IF to_regclass('public.affiliate_payout_batch') IS NOT NULL THEN
		ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN IF NOT EXISTS "approved_by" text;
	END IF;
END $$;

COMMIT;
