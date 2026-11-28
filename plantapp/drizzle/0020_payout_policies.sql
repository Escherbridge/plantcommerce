-- Additive: payout policy decisions of 2026-11-28 (shipping refunds, self-referral reason, affiliate dispute-won credit).
-- No changes to existing rows. Not journaled. Applied by ensureAdditiveMigrations() after 0019.
-- Every statement is guarded: tables that older hand-applied or source-only artifacts may not have are skipped.

BEGIN;

-- Shipping and tax parts of an allocated refund (shipping is recovered from the sellers who received it; tax is store-carried).
DO $$
BEGIN
	IF to_regclass('public.refund_allocation') IS NOT NULL THEN
		IF NOT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'refund_allocation' AND column_name = 'shipping_allocated_minor'
		) THEN
			ALTER TABLE "public"."refund_allocation" ADD COLUMN "shipping_allocated_minor" bigint DEFAULT 0 NOT NULL;
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'refund_allocation' AND column_name = 'tax_allocated_minor'
		) THEN
			ALTER TABLE "public"."refund_allocation" ADD COLUMN "tax_allocated_minor" bigint DEFAULT 0 NOT NULL;
		END IF;
	END IF;
END
$$;

-- Why a checkout's commission was zeroed or reduced (self-referral). Nullable text, so no row is rewritten.
DO $$
BEGIN
	IF to_regclass('public.checkout_draft') IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'checkout_draft' AND column_name = 'affiliate_skip_reason'
	) THEN
		ALTER TABLE "public"."checkout_draft" ADD COLUMN "affiliate_skip_reason" text;
	END IF;
END
$$;

-- Affiliate ledger: a reversal can be undone by a positive `reversal_credited` event (reason `dispute_won`).
-- Only when the source-only ledger tables exist, and only once (the type check names the new event after it ran).
-- The replaced checks are strictly looser, so existing rows already satisfy them.
DO $$
BEGIN
	IF to_regclass('public.affiliate_commission_ledger_event') IS NOT NULL THEN
		-- Nested on purpose: the regclass cast below is resolved at parse time and would fail where the table is absent.
		IF NOT EXISTS (
			SELECT 1 FROM pg_constraint
			WHERE conrelid = 'public.affiliate_commission_ledger_event'::regclass
				AND conname = 'affiliate_commission_ledger_event_type_check'
				AND pg_get_constraintdef(oid) LIKE '%reversal_credited%'
		) THEN
			ALTER TABLE "public"."affiliate_commission_ledger_event"
				DROP CONSTRAINT IF EXISTS "affiliate_commission_ledger_event_type_check",
				DROP CONSTRAINT IF EXISTS "affiliate_commission_ledger_event_amount_shape_check",
				DROP CONSTRAINT IF EXISTS "affiliate_commission_ledger_event_reason_check";
			ALTER TABLE "public"."affiliate_commission_ledger_event"
				ADD CONSTRAINT "affiliate_commission_ledger_event_type_check"
					CHECK ("event_type" IN ('pending', 'approved', 'reversed', 'reversal_credited', 'payable', 'paid')) NOT VALID,
				ADD CONSTRAINT "affiliate_commission_ledger_event_amount_shape_check"
					CHECK (("event_type" = 'pending' AND "amount_delta_minor" > 0) OR ("event_type" = 'reversed' AND "amount_delta_minor" < 0) OR ("event_type" = 'reversal_credited' AND "amount_delta_minor" > 0) OR ("event_type" IN ('approved', 'payable', 'paid') AND "amount_delta_minor" = 0)) NOT VALID,
				ADD CONSTRAINT "affiliate_commission_ledger_event_reason_check"
					CHECK ("reason_code" IN ('initial_accrual', 'refund', 'chargeback', 'manual_adjustment', 'payout', 'dispute_won')) NOT VALID;
			ALTER TABLE "public"."affiliate_commission_ledger_event"
				VALIDATE CONSTRAINT "affiliate_commission_ledger_event_type_check",
				VALIDATE CONSTRAINT "affiliate_commission_ledger_event_amount_shape_check",
				VALIDATE CONSTRAINT "affiliate_commission_ledger_event_reason_check";
		END IF;
	END IF;
END
$$;

COMMIT;
