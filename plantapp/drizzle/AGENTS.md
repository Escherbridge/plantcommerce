# Migration recovery

## Current baseline

`0000_bizarre_black_tom`, `0001_wandering_tomorrow_man`, and
`0002_smiling_shooting_star` are the only journaled Drizzle migrations.
`0001_sloppy_living_mummy.sql` is an orphaned historical artifact and must not
be renamed, journaled retroactively, or replayed.

The project has previously used schema push workflows, so a deployed schema
can contain columns absent from the journal. In particular, the legacy Stripe
order columns may already exist. The source model and migration history are
not a deployment baseline.

## `0003_secure_checkout_drafts.sql`

This file is a source-only recovery artifact for the secure checkout model. It
is deliberately not added to Drizzle's journal until a reviewed baseline is
established. Do not run `npm run db:migrate` or `npm run db:push` as part of
this checkout release: either can produce unsafe replay or further untracked
drift.

Before a release operator applies it, they must take a backup and run
`preflight_secure_checkout_drafts.sql` read-only against the target database.
The operator must save its output and record:

- the migration-tracking table and its entries, if present;
- the `order` Stripe and draft columns, constraints, indexes, and duplicate
  non-null Stripe session IDs;
- the absence of every `checkout_*`, `stripe_webhook_event`, and
  `guest_order_access_grant` table (the recovery DDL aborts if any exist);
- the current `product.reserved_quantity` column and data validity.

Rehearse the exact reviewed DDL, including this preflight and its transaction,
on a disposable copy first. If any existing object differs from the expected
shape, stop and reconcile the baseline with a reviewed migration plan; never
mark rows in `__drizzle_migrations` merely to make a command pass. Record the
approved deployment procedure and resulting schema fingerprint with the
release evidence.

The checkout snapshots and items are intentionally immutable at the database
layer. Provider-collected customer contact and address fields may be filled
after payment; pricing, identity, attribution, source-cart version, and item
snapshots may not change.

## `0004_auth_capabilities.sql`

This is also a source-only recovery artifact and remains outside the Drizzle
journal. It creates the `password_reset_token` table (including the active
email bound to each recovery capability), a dual-proof `email_change_capability`
table, and unique single-capability and throttle-subject indexes. A staged email
replacement must be proved at both the new address and the existing recovery
address before it can become active. Its DDL is explicitly qualified to the `public`
schema so it cannot be redirected through a target search path. Applying it
intentionally invalidates all legacy email-verification links because those
historical rows stored raw bearer tokens. Before applying it, take a backup and
run a read-only target inspection that records the `user`,
`email_verification_token`, `email_change_capability`, `login_attempts`, and
`password_reset_token` table shapes, duplicate throttle subjects, email-shaped usernames, case-insensitive active/pending email collisions, cross-account
username/email collisions, indexes, and migration-tracking state. The migration
rejects those identity conflicts because email-shaped login input is
deterministically resolved only through the email namespace. Rehearse the exact
DDL on a disposable copy first. Only then set `AUTH_CAPABILITIES_ENABLED=true`
and `AUTH_ATOMIC_THROTTLES_ENABLED=true`; do not use `db:migrate` or
`db:push` to apply either recovery artifact.

## `0005_lms_quiz_integrity.sql`

This source-only artifact adds the unique `(attempt_id, question_id)` invariant
that makes a quiz attempt's server-created question set immutable. It does not
modify existing data: the target preflight must show no duplicate pairs and no
pre-existing index of that name. Rehearse it on a disposable copy before
applying, and do not journal it or run `db:migrate`/`db:push` until the project
baseline is reconciled.

## `0006_affiliate_attribution.sql`

This source-only artifact creates the server-side affiliate-attribution,
deduplicated-click, and capability-hash records. It deliberately leaves the
legacy raw `affiliate_click` table untouched so a release operator can inspect
and retire historical data separately. Run `preflight_affiliate_attribution.sql`
read-only, save its output, take a backup, and rehearse the exact DDL on a
disposable copy before applying. Only then set
`AFFILIATE_ATTRIBUTION_ENABLED=true`; do not journal this file or use
`db:migrate`/`db:push` until the baseline is reconciled.

### Attribution retention

No application path deletes affiliate-attribution data automatically. At least
monthly, an authorized operator must run the read-only
`retention_affiliate_attribution.sql` report, preserve any records required for
an active dispute, fraud investigation, tax/audit hold, or commission ledger
reconciliation, and record approval before applying a separately reviewed,
batched deletion. The default review windows are 48 hours for dedupe markers,
30 days after expiry for unconsumed attributions, 90 days for click records,
and 365 days after expiry for consumed attributions. Do not delete records
solely from this repository or without the retention evidence.

## `0007_affiliate_commission_ledger.sql`

This source-only artifact makes affiliate ownership unique per user, gives a
cart exactly one user or guest identity, and adds immutable affiliate
commission facts plus append-only pending, approved, reversed, payable, and
paid events. It must follow the checkout recovery artifact because every
commission is bound to an immutable checkout draft, frozen affiliate/policy
snapshot, order, and Stripe webhook event. Run
`preflight_affiliate_commission_ledger.sql` read-only, save its output, take a
backup, and rehearse the exact DDL on a disposable copy before applying. The
preflight must show no duplicate affiliate owners, affiliate link codes, cart
identities, or orders per checkout draft; no active attributed drafts; and must
record the migration tracker, prerequisite immutable-draft trigger,
constraints, and indexes.

The recovery DDL deliberately aborts instead of choosing a winner for duplicate
affiliate or cart rows. Do not journal it or use `db:migrate`/`db:push` until
the target baseline is reconciled. Only after the approved rehearsal may an
operator set `AFFILIATE_LEDGER_ENABLED=true`. While that flag is disabled, an
attributed paid checkout logs the skip and continues fulfillment instead of
rolling the order back for a missing commission entry.

`affiliate_commission_ledger` is a fact table, not a mutable balance. Its
pending event records the frozen checkout-draft quote, rate basis points,
affiliate identity, legacy-tier marker or future tier version, and terms/
disclosure acceptance snapshot. Refunds and clawbacks append negative reversed
events; approval and payout lifecycle changes append zero-delta events with
idempotent references. Database triggers prohibit updates and deletes from the
ledger, its events, payout instructions, and terms-acceptance evidence.
`affiliate_payout` creates only a payout instruction/reference in this
release—it does not initiate a provider disbursement. Legacy affiliate/link
earnings columns remain rebuildable display projections and are never payout
authority.

## `0008_catalog_seed_reconciler.sql`

This source-only artifact establishes immutable manifest-to-category/product mappings and a bounded seed-run ledger. It must never be journaled or applied through `db:migrate`/`db:push` while the database baseline is unresolved. Run `preflight_catalog_seed_reconciler.sql` read-only, save the schema fingerprint and collision report, take a backup, and rehearse the exact DDL and catalog workflow on a disposable copy first.

The production command is a manual Railway job only. Every command requires an exact reviewed manifest hash and runtime/expected Railway project, environment, service, database, release-ID, and release-commit pairs; `catalog:seed:plan` and `catalog:seed:verify` are read-only, while `catalog:seed:apply` and `catalog:seed:rollback` also require explicit command confirmation. Global duplicate category/product slug, SKU, and object-key scans fail the plan before writes. Existing managed-field hashes reject out-of-band edits rather than overwriting them. Newly created rows are deleted on rollback only when unreferenced; otherwise rollback stops and the backup/restore handle remains the final recovery boundary. Never run the destructive UAT fixture seed against production.

## `0009_catalog_enrichment.sql`

This additive source-only artifact adds many-to-many categories, normalized
tags, manufacturer identities, content areas, typed facets, guide links, and
media provenance. It remains outside the Drizzle journal until the baseline is
reconciled. Run `preflight_catalog_enrichment.sql`, save its output, rehearse on
a disposable production-shaped database, and take a fresh backup before apply.

`scripts/catalog-enrichment.ts` is the only supported runner. Its default
`plan` is read-only. `apply` requires exact Railway project, environment,
application-service, database-service, release, source-commit, database-name,
connection-fingerprint, artifact-hash, and backup-SHA attestations. It applies
DDL and deterministic backfill in one advisory-locked transaction. It never
changes prices, inventory, activation, users, carts, orders, capability flags,
or manufacturer truth.

Bundled `AI-MockAssets` remain `mock_test` with unverified rights and must be
disclosed as illustrative mock media. Do not infer a manufacturer from a
product name, merchant, provider, or supplier.

## `0010_product_coming_soon.sql`

This additive file adds nullable `product.coming_soon`. It is not journaled and
must not be applied with `db:migrate` or `db:push`. `NULL` and `true` mean the
row is a placeholder and cannot be purchased. Only an explicit `false` is
sellable. The file does not update or delete product rows.

`ensureAdditiveMigrations()` applies it once per server process, inside a
transaction, before the first request is handled. Railway starts the app with
`npm run start` (`node build/index.js`) and does not run Drizzle's migrator, so
this startup apply is how the column reaches the deployed database. The SQL is
`ADD COLUMN IF NOT EXISTS` and is safe to run again.

## `0011_seller_application.sql`

This additive file creates `seller_application` and its indexes. It is applied
by the same startup helper, in the same transaction, after `0010`. It is not
journaled. Do not use `db:migrate` or `db:push` to apply it. The statements are
`CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` only.

## `0012_manager_invites.sql`

This additive file creates `manager_invite` and `manager_invite_use` only. It is
applied by the same startup helper, after `0011`. It is not journaled. Do not
use `db:migrate` or `db:push` to apply it.

`user.role` is unconstrained text. The application enum adds `seller` in
`src/lib/auth/userRole.ts`. This file does not alter `user` and does not rewrite
existing rows. Invite lookup uses `token_hash`. The raw `token` column exists so
staff can copy the link again; public resolution never compares that column.
There are no payout, commission, or earnings columns. Revoking an invite sets
`status` and `revoked_at` and leaves use rows in place.

## `0013_order_transfer_group.sql`

This additive file adds nullable `order.stripe_charge_id` and
`order.transfer_group`, plus a unique index on non-null charge ids. It is
applied by the same startup helper, after `0012`. It is not journaled. Do not
use `db:migrate` or `db:push` to apply it. Run
`preflight_order_transfer_group.sql` read-only before a production apply. The
file does not update or delete order rows. Fulfilment writes the charge id and
the checkout draft reference (the PaymentIntent `transfer_group`) when an order
is created.

## `0014_seller_payout_account.sql`

This additive file creates `seller` and `payout_account`, and adds nullable
`seller_id` on `product`, `checkout_draft_item`, and `order_item`. A null
seller means the product stays with Aevani. `payout_account` stores a Stripe
account id and status flags only. It is applied by the same startup helper,
after `0013`. It is not journaled. Do not use `db:migrate` or `db:push`. Run
`preflight_seller_payout_account.sql` read-only before a production apply. The
file does not update or delete existing rows.

## `0015_payout_account_status.sql`

This additive file adds nullable payout-status timestamps on `payout_account`.
It does not store bank or tax data. It is applied by the same startup helper,
after `0014`. It is not journaled. Do not use `db:migrate` or `db:push`. Run
`preflight_payout_account_status.sql` read-only before a production apply.

## `0016_seller_earning.sql`

This additive file creates `seller_earning`, `seller_earning_event`, and
`order_balance_hold`, and adds nullable `order.shipped_at` and
`order.delivered_at`. The seller fee snapshot is the flat 8% (800 basis
points) on item price. It does not update existing rows. It is applied by the
same startup helper, after `0015`. It is not journaled. Do not use
`db:migrate` or `db:push`. Run `preflight_seller_earning.sql` read-only before
a production apply. The hold check is an admin action. It does not release
anything while the return-window setting is unset, and it does not create
Stripe transfers.

## `0017_payout_transfer.sql`

This additive file creates `payout_transfer` and `affiliate_payout_batch`.
Seller transfers and affiliate batches do not call Stripe unless their kill
switches are on and the unset payout numbers are configured. An unset batch
approval threshold means every affiliate batch waits for approval. It does not
update existing rows. It is applied by the same startup helper, after `0016`.
It is not journaled. Do not use `db:migrate` or `db:push`. Run
`preflight_payout_transfer.sql` read-only before a production apply.

## `0018_affiliate_batch_commissions.sql`

This additive file adds nullable `affiliate_payout_batch.commission_ids`. It
does not update existing rows. It is applied by the same startup helper, after
`0017`. It is not journaled. Do not use `db:migrate` or `db:push`. Run
`preflight_affiliate_batch_commissions.sql` read-only before a production apply.

## `0019_refund_allocation.sql`

Additive. Creates `refund_allocation` and `refund_allocation_line`: a partial refund on an order with more than one
seller (house lines count as one) is recorded here, the order's earnings are held through an open
`order_balance_hold`, and an admin assigns the refund to order lines before any clawback runs. It does not update
existing rows. Applied by the same startup helper, after `0017` (and `0018` once that PR merges). Not journaled.
Run `preflight_refund_allocation.sql` read-only before a production apply.

## `0020_payout_policies.sql`

Additive, every step guarded by `to_regclass` / `information_schema`. Adds `refund_allocation.shipping_allocated_minor`
and `tax_allocated_minor` (bigint default 0; metadata-only on PG 11+), nullable `checkout_draft.affiliate_skip_reason`,
and, only where the source-only affiliate ledger tables exist, loosens the three CHECKs on
`affiliate_commission_ledger_event` to allow a positive `reversal_credited` event with reason `dispute_won`. The
replaced checks are found by definition (not by name, so hand-applied tables are handled) and are strictly looser, so no
row can fail them; they are added plainly inside the applier's single transaction. It also adds
`affiliate_payout_batch.credit_applied_minor` (credit carried to the affiliate), `blocked_reason` and `blocked_at`.
It updates no rows. Applied by the same startup helper, after `0019`, inside its 5s `lock_timeout`. Not journaled.

## `0021_pending_money_event.sql`

Additive. Creates `pending_money_event`: a refund or dispute webhook for a charge this system will own, but whose order is not written yet, is parked here (only the fields `moneyEventFacts` reads, no customer data) and applied once, inside the transaction that creates the order. Parked rows expire after 48h (logged, never silently dropped). No FKs, no row updates; applied by the same startup helper, after `0020`. Not journaled.

## `0022_payout_approver.sql`

Additive. Nullable `payout_transfer.approved_by` / `approved_at` and `affiliate_payout_batch.approved_by`: the admin who approved a seller-transfer run or an affiliate batch. No FKs, no row updates, guarded by `to_regclass`; applied by the same startup helper, after `0021`. Not journaled. Rollback: the old app ignores the columns, so leave them; `ALTER TABLE ... DROP COLUMN approved_by` is safe only after the app that writes them is gone.

## `0023_affiliate_credit_item.sql`

Additive. Creates `affiliate_credit_item` (credit a held affiliate batch could not carry, kept until an admin pays it against one of the affiliate's funded orders or writes it off) and a nullable `affiliate_payout_batch.send_attempt` (bumped by "Retry after fix" so a refused leg is re-sent under a fresh Stripe key). No FKs, no row updates, guarded; applied by the same startup helper, after `0022`. Not journaled. Rollback: the old app ignores both, so leave them. Drop them only while no item exists: `DROP TABLE "public"."affiliate_credit_item"; ALTER TABLE "public"."affiliate_payout_batch" DROP COLUMN "send_attempt";`. Dropping a table that holds a `held` item forgets credit the affiliate is still owed.

## Rolling back `0020`

`0020` has no down script. It replaced three CHECKs on `affiliate_commission_ledger_event` with looser ones so a positive `reversal_credited` event (reason `dispute_won`) can exist. Rolling the app back is safe (the looser checks accept every old row). Re-adding the original checks fails as soon as one `reversal_credited` / `dispute_won` row exists: archive or delete those rows first (each undoes a `reversed` row, so that commission's total changes by the same amount), then re-add the strict checks from `0007`. The added columns (`shipping_allocated_minor`, `tax_allocated_minor`, `affiliate_skip_reason`, `credit_applied_minor`, `blocked_reason`, `blocked_at`) are unused by the old app and can stay. `0021` and `0022` are purely additive.

## Local checkout QA: build and seed a database

For end-to-end checkout runs against Stripe test mode on a throwaway local Postgres (commands for the local server on 127.0.0.1:5433; adjust user, password and port):

```bash
createdb -h 127.0.0.1 -p 5433 -U postgres aevani_e2e_YYYYMMDD
cd plantapp
DATABASE_URL=postgres://x:x@127.0.0.1:5433/x npx drizzle-kit export --sql > schema.sql
psql -h 127.0.0.1 -p 5433 -U postgres -d aevani_e2e_YYYYMMDD -f schema.sql   # one FK error on checkout_payment_attempt is pre-existing
DATABASE_URL=postgres://postgres:<pw>@127.0.0.1:5433/aevani_e2e_YYYYMMDD \
AEVANI_LOCAL_QA_SEED=true \
AEVANI_UAT_SEED_CONFIRM=ERASE_AND_SEED_DISPOSABLE_DATABASE \
AEVANI_UAT_SEED_PASSWORD=<unique, 16+ chars> \
npm run db:seed:uat
```

`AEVANI_LOCAL_QA_SEED=true` is the only relaxation, and it is local-only: it additionally accepts database names containing an `e2e`, `qa` or `local` word (still only on a loopback host), runs the erase step with `session_replication_role = replica` (needs a superuser; this is how the immutable checkout-draft triggers of `0003` are bypassed, and it is reset before any insert), and seeds products with `coming_soon = false` (a NULL means "coming soon" and blocks purchase). Without the flag the seed keeps its `*_dev`/`*_test`/`*_uat` name guard and leaves products not purchasable. Then start the app with `DATABASE_URL`, `PUBLIC_BASE_URL=http://localhost:5173`, `SECURE_CHECKOUT_ENABLED=true` and your Stripe test keys; additive migrations apply on the first request.
