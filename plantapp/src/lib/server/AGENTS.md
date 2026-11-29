# Server security boundaries

## Optional provider configuration

Disabled integrations must not require placeholder credentials during build or process startup. Stripe is initialized lazily from runtime environment values, and any payment or webhook path fails closed when its private key or webhook secret is absent. Keep `SECURE_CHECKOUT_ENABLED=false` until the checkout migrations, provider credentials, webhook endpoint, and target-specific rehearsal are approved.

## Authentication capabilities and throttles

Session identifiers, verification links, and password-reset links are bearer capabilities. Persist only a SHA-256 digest of verification and reset capabilities, issue a single active capability per user and purpose, and consume it inside a transaction before changing account state. Password-reset rows bind the capability to the active email address at issuance; issuance and consumption lock the user before the capability row, so an in-flight recovery link cannot survive an email promotion or password change. A staged email change stores distinct hashes for new-address proof and existing-address confirmation; neither proof alone changes the active recovery email.

`LoginProtectionService` records hashed identifiers for both the client address and submitted account identifier. Login failures use a five-attempt account policy and a twenty-attempt IP policy over fifteen minutes, each locking for fifteen minutes. Password-reset requests use a stricter three-per-account and ten-per-IP hourly policy. Atomic upserts activate only when both auth feature flags are enabled; before then, a transaction-scoped advisory lock serializes each hashed legacy subject. A legacy subject with duplicate rows fails closed until the `0004` recovery migration has reconciled it, and an active lock is preserved rather than extended by further attempts. Keep externally observable login and reset-request responses generic; changing limits requires a security review and matching regression tests.

Password reset and email verification depend on the source-only `drizzle/0004_auth_capabilities.sql` recovery artifact. Do not set `AUTH_CAPABILITIES_ENABLED=true` or `AUTH_ATOMIC_THROTTLES_ENABLED=true` until the target database has passed the documented preflight and disposable rehearsal. The migration intentionally invalidates legacy raw verification links, so release communication must offer a new verification email path.

## Affiliate attribution capabilities

Affiliate redirects issue an HTTP-only HMAC-authenticated capability only when
`AFFILIATE_ATTRIBUTION_ENABLED=true`, `AFFILIATE_ATTRIBUTION_COOKIE_SECRET` is a
distinct private value of at least 32 bytes, and an attribution window is
configured. No window is assumed when that value is unset. The database stores
only HMAC-derived capability and client values; new tracking never persists raw
IP address, user-agent, referer, or the legacy numeric `affiliate-link` cookie.
A separate signed client capability lasts 24
hours and supports one counted click per active link/client rolling 24-hour
window. Cart mutations resolve the server record and can attach only its active
approved affiliate link; they ignore and clear the legacy cookie.

This path depends on source-only `drizzle/0006_affiliate_attribution.sql`.
Keep it disabled until the target preflight and disposable rehearsal are saved
with release evidence. The feature does not create fallback attribution while
disabled, and `db:migrate`/`db:push` remain prohibited until the migration
baseline is reconciled.

Attribution hashes have a documented, operator-run retention policy in
`drizzle/retention_affiliate_attribution.sql`. It is intentionally read-only:
the operator must review its candidate report, preserve material under a fraud,
commission, audit, or legal hold, and approve a separate batched deletion. The
default review windows are 48 hours for dedupe markers, 30 days after expiry
for unconsumed attributions, 90 days for click records, and 365 days after
expiry for consumed attributions.

## Affiliate commission ledger

Stripe fulfillment records an attributed commission only from the immutable
checkout-draft quote, link, affiliate ID, rate basis points, tier marker/version,
terms/disclosure acceptance version, currency, and snapshot hash; it must never
recompute from the affiliate's current rate or current terms. The record and
its initial pending event are inserted in the same transaction as the order. An
affiliate or link may later be suspended without erasing a valid frozen claim;
refunds or clawbacks must append a reversal event instead.

The `0007_affiliate_commission_ledger.sql` recovery artifact is source-only.
Do not enable `AFFILIATE_LEDGER_ENABLED` until its target preflight and
disposable rehearsal are approved. With it disabled, an attributed paid Stripe
webhook logs the skip and continues fulfillment instead of rolling the order
back. The ledger is append-only at the database layer:
approval, payable, and paid states use idempotent, validated lifecycle events,
while `affiliate_payout` is only an immutable payout instruction in this release
and never invokes a disbursement provider. Existing affiliate and link totals
are display projections, not accounting truth.

Usernames may not be email-shaped and are reserved across active and pending email addresses. Emails are trimmed and lowercased before writes and lookups; until the recovery migration normalizes historical records, reads use case-insensitive comparison and fail closed on ambiguous matches. Email-shaped login input is resolved only against `user.email`; the `0004` preflight blocks release where historical username/email or casing collisions, or email-shaped usernames, would make that policy unsafe. User creation and identity changes take transaction-scoped PostgreSQL advisory locks for the requested identifiers so concurrent requests cannot create a cross-column collision. Login performs an Argon2 verification even for absent or ambiguous accounts. Layout data must use the explicit public-session DTO, never a raw user or session record.

## Development seeds

`db/seed.ts` erases and recreates UAT fixtures. It is intentionally blocked unless the target database name is clearly disposable (`*_dev`, `*_test`, or `*_uat`), `AEVANI_UAT_SEED_CONFIRM` contains the exact destructive acknowledgement, and a unique 16-character-or-longer `AEVANI_UAT_SEED_PASSWORD` is supplied at runtime. Never add a shared seed credential or weaken the database-name check. The optional default-admin helper likewise requires `AEVANI_DEV_ADMIN_PASSWORD`; its purpose is local setup only, not production provisioning.

## Payout flow tests (`services/payoutFlows.test.ts`)

Real-Postgres flows for transfers and batches. Skipped unless `FLOW_TEST_DATABASE_URL` points at a throwaway database holding the schema. Run with `vitest run --no-file-parallelism` (the files share and truncate that database).
Build one with `DATABASE_URL=x npx drizzle-kit export --sql > schema.sql`, load it with `psql` (one FK error on `checkout_payment_attempt` is pre-existing and harmless), and run `ALTER DATABASE <db> SET session_replication_role = replica` so fixtures skip FK checks. `drizzle-kit push` cannot build it because of that FK.
Resume rule: a pending claim younger than `STALE_CLAIM_MS` belongs to a live worker; an older one is reconciled against Stripe (transfer_group + metadata) before anything is created.

## Invite approval rules (manager invites)

- Approval needs an active (not revoked) invite, a still-pending use, a verified email, and an account whose role is the base `customer` role (or already the invited role). One conditional UPDATE decides which reviewer wins. An account holds a single role; approving over `instructor`, `affiliate`, `seller` or `admin` is refused with an admin-facing message. **Owner question:** should an account be able to hold several roles? Until answered, remove the old role first.
- The use limit is enforced under a row lock on the invite (`insertUse`), so concurrent visitors cannot pass it.
- `manager_invite.token` keeps the raw token **on purpose**: the admin list and detail pages re-display and copy the invite link later (PR #49 body). Only `token_hash` is used for public lookup. If links should be shown once only, drop the column and the re-copy button together; that is a product decision, left as is.

## Seller and payout-account ownership (PR #52)

- `product.seller_id` is not writable through any route today: `SellerService.linkProduct` has no caller, and the admin product procedures strip unknown keys (no `sellerId` in their zod input). Whoever adds a UI for it must make it admin-only and keep the active-seller check in `linkProduct`.
- Payout accounts are derived from the signed-in session user only (`localOwner`): a seller must hold the `seller` role, an affiliate must be an active approved affiliate. No Stripe account id is accepted from a request. `attachStripeAccount` attaches once (`stripe_account_id IS NULL`), and unique indexes cover one account per seller, per affiliate, and per Stripe account id.
- `applyAccountSnapshot` only updates status flags on the row whose `stripe_account_id` matches a signature-verified Connect event; it cannot attach or move an account.

## Owner decisions left open (payout stack)

- **Shipping and the seller fee (H6).** Owner decision 2026-11-28: the 8% fee is on item price only (VENDOR-AGREEMENT 1.4, 4.1), and shipping the customer pays is passed to the seller in full, with a refunded shipping charge recovered from that seller (4.2, 4.5). The code does NOT yet pass shipping through: `recordSellerEarnings` still calls `sellerShare(lineTotalMinor, 0)` (`services/sellerEarningLedger.ts:21`), so shipping passthrough is always 0. This must be implemented before `SELLER_TRANSFERS_ENABLED` may be turned on; another lane is doing it in a separate PR. Migration 0016 hard-codes `CHECK (fee_bps = 800)`, so a fee other than 8% needs the check constraint relaxed.
- **Affiliate recovery after payment (M1).** A reversal recorded after a commission was paid is netted from that affiliate later batches in the same currency, and a claimed-but-unsent batch is re-priced down at send. There is deliberately no Stripe reversal against an affiliate and no forfeiture rule (AFFILIATE-AGREEMENT 5.3 and 10.4 leave both open). Owner decision: whether to recover from affiliates who never earn again.
- **`AFFILIATE_PAYOUT_FLOAT_MINOR` (L4)** only has to be set for a batch to run; it is not compared with the platform Stripe balance. Treat it as a switch, not a safeguard, until the owner defines the check.
- **Attribution window (PR #48).** With `AFFILIATE_ATTRIBUTION_WINDOW_DAYS` unset no attribution cookie is issued, so affiliate links stop attributing once #48 merges. Production has the ledger off, so nothing accrues today either way. Set the window and rate together.

## Lock order (money paths)

`order` row -> `seller_earning` row(s) -> `affiliate_commission_ledger` row -> `payout_account` row. Seller claim and affiliate send-claim take only `payout_account`; the transfer success transaction takes only the earning row; refund handling takes order, then earnings, then commissions in phase 1 and `payout_account` alone in phase 2 (`settleReservedDebt`). No path takes `payout_account` and then reaches for an order, earning or commission lock, so there is no cycle. Keep it that way when adding a path.

## Refunds on multi-seller orders (PR #57)

- A **partial** refund on an order whose lines belong to more than one seller (house lines count as one) is never spread by order total: `charge.refunded` is recorded in `refund_allocation`, the order stays held (`order_balance_hold` `alloc:<orderId>`, which blocks release, seller transfers and commission approval), and nothing is clawed back until an admin assigns the refund to order lines (`allocateRefund`). Full refunds and single-seller orders keep the proportional rule. Stripe refunds are made in the Dashboard today, so there is no refund metadata to read line ids from.
- **Open owner policy:** how shipping and tax refunds are attributed. An allocation can only target item lines, so a shipping-only or tax-only partial refund on a multi-seller order cannot be assigned today; it stays held. A single-seller order still claws back proportionally on any partial refund, shipping and tax included.
- **L2.** `settleReservedDebt` keeps the seller payout-account row lock while it calls Stripe (find, create). That is what stops a payout run netting the same debt, and it is bounded by one Stripe call per reservation. Cost: a payout run for that seller waits, and a connection is held. If it shows up as latency, shorten it by moving the find/create outside the lock and re-checking inside it.
- Every path that reaches Stripe is find first, then create, then re-check the ledger. A reversal Stripe already holds is adopted even after the 24h idempotency window.

## Seller ledger vocabulary (one reader)

Every seller balance comes from `services/sellerLedgerBalance.ts` (`earningBalance`, `clawbackRows`,
`sellerNettableDebtMinor`). Payout planning, refund clawbacks, allocation, the console and reconciliation read through
it; do not re-derive balances from raw events elsewhere.

| event_type                        | amount   | meaning                                                                                                                                                                                                                                                                             |
| --------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`                         | +net     | the earning as accrued                                                                                                                                                                                                                                                              |
| `released`, `held`, `transferred` | 0        | lifecycle markers                                                                                                                                                                                                                                                                   |
| `reversed`                        | -x       | a reduction before payment (reason `refund`/`chargeback`), or money pulled back at Stripe (reason `reversal_of_debt`)                                                                                                                                                               |
| `debt`                            | +x or -x | owed by the seller; the reason says which: `refund`/`chargeback` (clawback; reference `:debt-reserved:` while waiting on a Stripe reversal), `dispute_fee`, `overpay`, `debt_released` (a reservation Stripe refused), `debt_restored`, `debt_settled` (-x, netted from a transfer) |
| `reversal_credited`               | +x       | undoes a `reversed` row (`credits_reference` is that row)                                                                                                                                                                                                                           |
| `debt_credited`                   | -x       | undoes a clawback or released `debt` row                                                                                                                                                                                                                                            |
| `fee_credited`                    | -x       | undoes a `dispute_fee` row                                                                                                                                                                                                                                                          |

Credits never reuse `reversed` or `debt` with a flipped sign, and always name the row they undo. Invariants: `clawedBack`
never exceeds the earning net; reserved debt is never nettable while active and is counted once (in `clawedBack`, and
in `reservedDebt` only until its outcome row exists); a credit of a clawback returns room for a later refund; the debt
shown to admins as collectable is `nettableDebt` only.

- **Disputes won after a loss.** A dispute that closes in the platform's favour credits back, through the ledger, what it clawed back from sellers (clawback, Stripe recovery, dispute fee, and a reservation that was still waiting is cancelled after a find-first at Stripe, under the payout-account lock). The credit is a ledger fact only: it does not send money to the seller. The affiliate commission it reversed IS restored (`reversal_credited`, reason `dispute_won`, migration 0020; see "Payout policies"). Stripe can only reach "won" without a prior "lost", so this path is defence for out-of-order or manually replayed events.
- The seeded property test (`ledgerPropertyFlows.test.ts`, `LEDGER_PROPERTY_SEEDS`, default 40) drives charge, transfers with a crash and resume, refunds, disputes lost and won with a fee, allocations and payout runs over one- and two-seller orders, and checks the single reader against the fake Stripe after every step.

## Payout policies (owner decisions of 2026-11-28; supersede the matching "left open" and "Open owner policy" notes above)

- **Shipping passthrough (was H6).** Checkout holds ONE order-level shipping figure (`checkout_draft.shipping_minor`, flat). `planSellerEarnings` (`sellerEarnings.ts`) apportions it at order time, pro rata by item value, largest remainder, over each seller and the house lines (the house keeps its share), and persists each seller's part in `seller_earning.shipping_passthrough_minor`. Net = items - 8% fee (on items only) + that part. Refunds read the persisted part and never re-derive it. Orders before this change have passthrough 0, so the store keeps their shipping.
- **Shipping and tax refunds.** The refund webhook cannot tell what a refund was for, so a partial refund on a multi-seller order is still held until `allocateRefund` assigns it; the allocation can now carry a `shippingMinor` and a `taxMinor` part next to item lines. Shipping is apportioned over what each seller still holds of their persisted passthrough (rows carry `:ship:` in the reference; explicit debit / reserved / nettable rules unchanged). Tax is store-carried: no seller row, no commission reversal, hold closes. Item parts size on the item net (net minus passthrough) so an item refund never eats the shipping. Not covered: a single-seller or full-refund webhook still claws back proportionally (it cannot split components); a UI field for the shipping/tax parts is not wired (routes are out of scope here).
- **No self-referral.** `affiliateSelfReferral.ts`: the commission quote at checkout excludes the affiliate's own purchases and lines sold by their own seller account; the reason lands in `checkout_draft.affiliate_skip_reason`. The affiliate ledger has no place for a skipped commission (a row needs a positive quote), so the draft carries it. A draft quoted before this change keeps its frozen quote (drafts live at most 23h).
- **Dispute won restores the commission.** `reversal_credited` (positive, reason `dispute_won`, reference `<reversal reference>:credit`, unique) undoes a commission `reversed` event; readers net it (`outstandingReversalMinor`, `reverseCommissions`, `ledgerBuckets`). Sellers were already symmetric (`cancelAllocationForDispute`).
- **Affiliate clawback after payment** is netted against later batches only (`affiliateDebtMinor`); nothing is invoiced.
- **Self-referral by guest email.** A guest has no buyer account, so at fulfilment (`stripeWebhook.checkoutSelfReferral`) the Checkout email, normalised (lower case, `+tag` dropped), is compared with the attributed affiliate's account email; a match zeroes the commission on that order (no ledger row). The affiliate's Connect account email is not stored anywhere (it is only sent to Stripe at onboarding), so it cannot be compared; a different address or a second account remains undetectable.
- **Float.** `payApprovedAffiliateBatch` compares the Stripe AVAILABLE balance (batch currency) minus the send with `AFFILIATE_PAYOUT_FLOAT_MINOR`; unreadable balance or unset float means `float_blocked` and nothing is claimed or sent. The approved-branch check uses the batch's due total before debt netting (conservative).
- **Approval.** `AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR=0` means every batch waits for approval (0 is a number; only unset also means "every batch waits"). Totals under `AFFILIATE_PAYOUT_MINIMUM_MINOR` are never claimed, so they roll forward.

### Payout policies, review follow-ups

- **When a refund waits for a person.** A partial refund or dispute on an order with shipping or tax, or with more than one seller (house lines count as one), is recorded in `refund_allocation`, held (it blocks release, seller transfers and commission approval until assigned), and `autoAllocateUnambiguous` (`refundAllocation.ts`) may assign it with no admin, but only a REFUND, and only when the amount is unambiguous under subset sums: it equals exactly one remaining part (tax, shipping, all items) or one remaining item line, and no combination of the remaining parts (tax + shipping, tax + items, ...) makes the same amount. EVERY single match (tax, shipping, all items or one line) also waits when some other set of remaining item lines, tax and shipping makes the same amount (line A $10 vs lines B $4 + C $6; two $6 plants vs $12 shipping): `countSubsetWays` counts subsets over the live lines plus tax and shipping and the match is assigned only when exactly one subset makes the amount; more than 16 components counts as ambiguous. The single-seller fallback to items applies only when no tax and no shipping remains. Everything else waits for `allocateRefund`: equal tax and shipping, tax + shipping, an amount equal to both the tax and an item line, any partial amount while tax or shipping remains, any amount on a multi-seller order that is not an exact part, and every partial dispute. A full refund or full dispute never waits.
- **Credit is money in the batch.** `runAffiliateBatch` plans the outstanding credit when it BUILDS a batch (`affiliate_payout_batch.credit_planned_minor`), and the approval threshold and the payout minimum both see due commission plus that credit. Claim refuses to send if the credit available to the batch differs from the planned one: the batch goes back to `pending_approval` (`blocked_reason = 'credit_changed'`), nothing is claimed. A credit-only balance below the minimum creates no batch and is shown in the console (`affiliateCredits`). Builders for one affiliate and currency are serialized by an advisory lock, and credit planned by an open batch is not planned twice.
- **Abandoned batches.** A batch whose `debt_applied_minor` or `credit_applied_minor` is non-zero has already moved the affiliate's running balance. Such a batch (including one stuck in `manual_review`) must resolve to `paid`, or be put back to `approved` by an operator after the Stripe transfer is proven absent; never deleted, skipped or cancelled. There is no code path that does: the only `skipped` write requires both amounts to be zero.
- **Commission base.** The item base a commission was quoted on is stored at quote time (`checkout_draft.affiliate_commission_base_minor`); allocations reverse eligible item lines (not the affiliate's own seller lines) over it.

- **Auto-allocation is attempted in a savepoint.** If it throws, only the attempt rolls back: the recorded need and its hold stay (`needs_allocation`), the error is logged once, and the webhook commits. A deterministic failure therefore cannot block a refund.
- **Auto-allocated rows are visible, not reversible from the console.** `resolved_by = 'auto'` rows are listed in the payouts console ("Assigned automatically"). A reopen was not built: undoing an allocation means compensating seller debits that may already be reserved at Stripe or netted from a transfer, plus a commission reversal that has no credit reason except `dispute_won` (a migration), so a half-built reopen would be worse than none. A wrong guess is corrected by an operator with explicit compensating events; revisit if it ever happens.
- **Builder and claimer share one lock.** The batch builder takes the affiliate's payout-account row lock before it reads the balance and the credit planned elsewhere, the same lock the claimer takes. `affiliate_payout.amount_minor` is immutable (database trigger), so it keeps the build-time gross after a re-price; the batch row and the transfer row carry the live figures.

## Money rules, review fixes (2026-11-29)

- **Sellers own the dispute.** On any LOST dispute, whatever the reason, the seller owes the earning share and both Stripe fees (`moneyEventFacts`: `sellerPaysFee = action === 'reverse'`; the fee is the sum of `balance_transactions[].fee`). The reason is recorded, never used to decide who pays. A dispute that is not lost owes no fee. The WHOLE fee is split over the sellers involved (direct path: every earning of the order by line total; allocation path: the sellers assigned, by assigned amount), largest remainder (`apportionMinor`), so the parts sum exactly to Stripe's fee; the denominator is never the order total (tax and shipping would shrink the seller's share).
- **Seller transfers are approved batches.** `/admin/payouts` "Approve and send N seller transfers ($X)" posts the total it showed; `approveSellerTransfers` recomputes `previewSellerTransfers` (released, not settled, payable, no open hold, stale `pending` claims included; sum of net per currency, an upper bound before debt netting) and refuses on any per-currency difference, then passes the previewed earning ids to `runSellerTransfers`, which skips every earning outside that set (an earning released after the preview waits for the next approval); then runs the affiliate float check (`affiliateFloatAllows`, same `AFFILIATE_PAYOUT_FLOAT_MINOR`, per currency, fail closed) before `runSellerTransfers`. The approving admin is stored on `payout_transfer.approved_by` / `approved_at` and on `affiliate_payout_batch.approved_by` (migration 0022). `runSellerTransfers` is the executor and takes the approval (with the id set) as data; the id set is optional only for direct test callers and always set by the approving action, the only route caller. Affiliate batches under `AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR` are still auto-approved (no approver).
- **Webhook replay.** `claimEvent` treats the same event id and type as a replay even when the raw body differs (a different API version renders retries differently); the digest mismatch is only logged. The same id under another type is refused.
- **Seller debt absorption.** `absorbOldSellerDebt` (payoutJobs) runs only from the admin action "Write off debt older than N days" (`PAYOUT_SELLER_DEBT_ABSORB_DAYS`, default 180), never a timer. Per seller and currency, under the earning row locks, FIFO (`absorbableDebtMinor`): old remaining = gross debt older than the cutoff minus ALL repayments to date (settled, earlier write-offs, plus restorations), so a transfer that paid old debt is never written off twice; absorbed = min(owed now, old remaining minus the net of released earnings not yet paid, which will net the debt first whatever the account state is). Written as negative `debt` events with reason `debt_absorbed` (reference `...:debt-absorbed:<n>`, `causation_reference = admin:<id>`) over the earnings carrying it; `earningBalance.absorbedDebtMinor` reports it. The admin types the total shown (`previewSellerDebtAbsorption`); a different total writes nothing. Rerunning finds nothing. No schema change: the reason code is the distinct kind.
- **Single-seller refund fallback.** With no exact part match, one seller, and no tax or shipping left, the amount is assigned only to a single live line, or when exactly one selection of lines (a line with quantity above one offers its units separately) makes it (`uniqueLineSelection`); otherwise it waits for an admin.
- **OPEN (not fixed):** (a) the dispute fee is read as the sum of `dispute.balance_transactions[].fee`; whether Stripe's counter-dispute fee appears there must be proven with a real lost, countered dispute in test mode before payouts go on. (b) Self-referral residual: a guest using a different email, or a second account, still earns. (c) The float check reads the whole Stripe account balance, which on a shared account includes other brands.
- **Affiliate batch lines** are read again under the payout-account lock at claim (`loadDue(tx)`), so a reversal between the first read and the claim is what is sent and recorded.

## Route-level tests, parked money events, failure reasons (e2e fixes, 2026-11-28)

- **Test through the route.** `routes/checkoutRoutes.test.ts`, `routes/admin/payouts/payoutActions.test.ts`, `routes/aff/affiliateRedirect.test.ts` and `routes/seller/payouts/payoutSetup.test.ts` drive the real handlers and form actions. Faking Stripe at the service layer is what let a padded cookie token, a body-less checkout POST and a default+named action mix ship. A SvelteKit page must not export a `default` action next to named ones; `payoutActions.test.ts` scans every `+page.server.ts` for it.
- **Capability tokens.** Guest order access is generated and validated in `guestOrderAccess.ts` (`newGuestOrderCapability` / `isGuestOrderCapability`): unpadded base64url, 43 characters; the padded 44-character form issued before the fix is still read until those grants expire (at most 24h). Never use `encodeBase64url` for a value a regex later checks.
- **Money events before the order exists** (`refundApply.ts`). `applyMoneyEvent` parks an event in `pending_money_event` when the charge is ours but unwritten: a transfer group (the draft reference, present on refund Charges) decides exactly; a dispute carries only charge and PaymentIntent, so it counts as ours while a checkout is in flight and otherwise is ignored. Order creation (`stripeWebhook.fulfillPaidSession`) takes `lockMoneyParking` before inserting the order and applies the parked rows in arrival order in the same transaction, so an event cannot fall between "no order yet" and "order committed". Parked rows are applied once (`status = applied`) and expire after 48h. Upgrade path: fetch the PaymentIntent to read its transfer group for disputes, so foreign disputes are never parked.
- **Failed transfers.** `payout_transfer.failure_reason` stores only structured fields (`transfer_failed;type=..;code=..;status=..;request_id=..`); the console shows a sentence derived from the code. Stripe's message goes to server logs only, through `logRedaction.redactSecrets` (no left boundary on key patterns).
- **Order status.** A full `charge.refunded` sets `order.status = 'refunded'` (a lost dispute does not); hold release only reads shipped/delivered orders.

### Review follow-ups (PR #75)

- **Parked events apply per row in a savepoint.** A parked event that throws is marked `failed` with a structured reason and listed on /admin/payouts; the order, earnings and the other parked rows still commit. The drain matches on exact ids, so it applies `pending` and `expired` rows of any age; `expired` is only an alerting state (set lazily on park, on drain and on console load).
- **"In flight" means no order yet.** `isOursPendingOrder` counts a `checkout_created` attempt, or a `paid` one with no order for its draft. A foreign dispute still parks while a checkout is open, never matches the later order (different ids), and ends `expired` in the console.
- **Dispute holds are insert-or-nothing and close by upsert**, so a close processed before the open leaves the hold closed.
- **Affiliate transfer failures** are `payout_transfer` rows with status `pending` and a `transfer_failed;...` reason (transient, retried); status `failed` is reserved for manual-review reasons.
- **Terminal order statuses.** `OrderService.updateOrderStatus` refuses any change out of `refunded` or `cancelled`.

