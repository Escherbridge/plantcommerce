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
	-- The item base the commission was quoted on (self-referral lines excluded); refunds divide by it, never re-derive it.
	IF to_regclass('public.checkout_draft') IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'checkout_draft' AND column_name = 'affiliate_commission_base_minor'
	) THEN
		ALTER TABLE "public"."checkout_draft" ADD COLUMN "affiliate_commission_base_minor" bigint;
	END IF;
END
$$;

-- Affiliate ledger: a reversal can be undone by a positive `reversal_credited` event (reason `dispute_won`).
-- Only where the source-only ledger tables exist. The old CHECKs are found by definition, not by name, so a
-- hand-applied table whose constraints are named differently is handled too. The replacements are strictly looser,
-- so existing rows satisfy them; they are added plainly (the table is small and the ACCESS EXCLUSIVE lock that
-- DROP/ADD takes is held to the end of this transaction anyway, so NOT VALID/VALIDATE would buy nothing).
DO $$
DECLARE
	old_check record;
BEGIN
	IF to_regclass('public.affiliate_commission_ledger_event') IS NOT NULL THEN
		-- Nested on purpose: a regclass cast is resolved at parse time and would fail where the table is absent.
		FOR old_check IN
			SELECT conname, pg_get_constraintdef(oid) AS definition
			FROM pg_constraint
			WHERE conrelid = 'public.affiliate_commission_ledger_event'::regclass AND contype = 'c'
		LOOP
			IF (old_check.definition LIKE '%event_type%' AND old_check.definition LIKE '%''pending''%'
					AND old_check.definition NOT LIKE '%reversal_credited%')
				OR (old_check.definition LIKE '%reason_code%' AND old_check.definition LIKE '%initial_accrual%'
					AND old_check.definition NOT LIKE '%dispute_won%') THEN
				EXECUTE format('ALTER TABLE "public"."affiliate_commission_ledger_event" DROP CONSTRAINT %I', old_check.conname);
			END IF;
		END LOOP;
		IF NOT EXISTS (
			SELECT 1 FROM pg_constraint
			WHERE conrelid = 'public.affiliate_commission_ledger_event'::regclass
				AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%event_type%' AND pg_get_constraintdef(oid) LIKE '%reversal_credited%'
				AND pg_get_constraintdef(oid) NOT LIKE '%amount_delta_minor%'
		) THEN
			ALTER TABLE "public"."affiliate_commission_ledger_event"
				ADD CONSTRAINT "affiliate_commission_ledger_event_type_check"
					CHECK ("event_type" IN ('pending', 'approved', 'reversed', 'reversal_credited', 'payable', 'paid'));
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM pg_constraint
			WHERE conrelid = 'public.affiliate_commission_ledger_event'::regclass
				AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%reversal_credited%'
				AND pg_get_constraintdef(oid) LIKE '%amount_delta_minor%'
		) THEN
			ALTER TABLE "public"."affiliate_commission_ledger_event"
				ADD CONSTRAINT "affiliate_commission_ledger_event_amount_shape_check"
					CHECK (("event_type" = 'pending' AND "amount_delta_minor" > 0) OR ("event_type" = 'reversed' AND "amount_delta_minor" < 0) OR ("event_type" = 'reversal_credited' AND "amount_delta_minor" > 0) OR ("event_type" IN ('approved', 'payable', 'paid') AND "amount_delta_minor" = 0));
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM pg_constraint
			WHERE conrelid = 'public.affiliate_commission_ledger_event'::regclass
				AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%dispute_won%'
		) THEN
			ALTER TABLE "public"."affiliate_commission_ledger_event"
				ADD CONSTRAINT "affiliate_commission_ledger_event_reason_check"
					CHECK ("reason_code" IN ('initial_accrual', 'refund', 'chargeback', 'manual_adjustment', 'payout', 'dispute_won'));
		END IF;
	END IF;
END
$$;

-- Affiliate batch: a credit carried to the affiliate (a netted reversal that a won dispute undid) and why a ready
-- batch was not sent. Additive columns with constant defaults or NULL, so no row is rewritten.
DO $$
BEGIN
	IF to_regclass('public.affiliate_payout_batch') IS NOT NULL THEN
		IF NOT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'affiliate_payout_batch' AND column_name = 'credit_applied_minor'
		) THEN
			ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN "credit_applied_minor" bigint DEFAULT 0 NOT NULL;
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'affiliate_payout_batch' AND column_name = 'credit_planned_minor'
		) THEN
			ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN "credit_planned_minor" bigint DEFAULT 0 NOT NULL;
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'affiliate_payout_batch' AND column_name = 'blocked_reason'
		) THEN
			ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN "blocked_reason" text;
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'affiliate_payout_batch' AND column_name = 'blocked_at'
		) THEN
			ALTER TABLE "public"."affiliate_payout_batch" ADD COLUMN "blocked_at" timestamp with time zone;
		END IF;
	END IF;
END
$$;

COMMIT;
