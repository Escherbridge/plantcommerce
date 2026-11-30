import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Real-Postgres flows for the money-moving jobs. Runs only when FLOW_TEST_DATABASE_URL points at a throwaway
// database holding the schema (see plantapp/AGENTS.md "Flow tests"); otherwise the suite is skipped.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 10, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

type FakeTransfer = {
	id: string;
	amount: number;
	destination: string;
	transfer_group?: string;
	source_transaction?: string;
	metadata?: Record<string, string>;
};

/** Stripe stand-in. `honorIdempotency: false` models a key older than Stripe's 24h window. */
function fakeStripe(
	options: {
		honorIdempotency?: boolean;
		pageSize?: number;
		availableMinor?: number | 'unreadable';
	} = {}
) {
	const transfers: FakeTransfer[] = [];
	const byKey = new Map<string, FakeTransfer>();
	return {
		transfers,
		client: {
			// The available balance, in cents; plentiful by default so only the float tests care.
			balance: {
				retrieve: async () => {
					if (options.availableMinor === 'unreadable') throw new Error('balance unreadable');
					return { available: [{ amount: options.availableMinor ?? 10_000_000, currency: 'usd' }] };
				}
			},
			transfers: {
				create: async (
					params: Omit<FakeTransfer, 'id'> & { currency: string; source_transaction?: string },
					callOptions?: { idempotencyKey?: string }
				) => {
					await new Promise((resolve) => setTimeout(resolve, 15));
					const key = callOptions?.idempotencyKey;
					if (options.honorIdempotency !== false && key && byKey.has(key)) return byKey.get(key)!;
					const created: FakeTransfer = {
						id: `tr_${transfers.length + 1}`,
						amount: params.amount,
						destination: params.destination,
						transfer_group: params.transfer_group,
						source_transaction: params.source_transaction,
						metadata: params.metadata
					};
					transfers.push(created);
					if (key) byKey.set(key, created);
					return created;
				},
				list: async (params: {
					transfer_group?: string;
					destination?: string;
					starting_after?: string;
				}) => {
					const matching = transfers.filter(
						(transfer) =>
							(!params.transfer_group || transfer.transfer_group === params.transfer_group) &&
							(!params.destination || transfer.destination === params.destination)
					);
					const size = options.pageSize ?? 100;
					const start = params.starting_after
						? matching.findIndex((transfer) => transfer.id === params.starting_after) + 1
						: 0;
					const data = matching.slice(start, start + size);
					return { data, has_more: start + size < matching.length };
				}
			}
		}
	};
}

// Built at runtime so no secret-shaped literal sits in the repository.
const leakedKey = ['sk', 'live', 'Q1w2E3r4T5y6U7i8O9p0'].join('_');
const stripeDeclined = () =>
	Object.assign(new Error(`Insufficient funds in your Stripe balance (key_${leakedKey})`), {
		type: 'StripeInvalidRequestError',
		code: 'balance_insufficient',
		statusCode: 400,
		requestId: 'req_test_1'
	});

async function expectNoStripeText() {
	const { loadPayoutConsole } = await import('./payoutConsole');
	const rows = JSON.stringify(await loadPayoutConsole());
	expect(rows).not.toContain(leakedKey);
	expect(rows).not.toContain('Insufficient funds');
	return rows;
}
const STRUCTURED =
	'transfer_failed;type=StripeInvalidRequestError;code=balance_insufficient;status=400;request_id=req_test_1';

const releasedEnv = {
	SELLER_TRANSFERS_ENABLED: 'true',
	PAYOUT_HOLD_DAYS_AFTER_DELIVERY: '14'
};

describe.skipIf(!databaseUrl)('payout flows on Postgres', { timeout: 30_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
	let jobs: typeof import('./payoutJobs');

	async function loadModules() {
		const dbModule = await import('$lib/server/db');
		sql = dbModule.sqlClient;
		jobs = await import('./payoutJobs');
	}

	async function resetAndSeedSeller(options: { transferGroup: string | null; netMinor?: number }) {
		await loadModules();
		await sql.unsafe(
			`TRUNCATE "order", "user", seller, payout_account, seller_earning, seller_earning_event,
			 order_balance_hold, payout_transfer, affiliate, affiliate_commission_ledger,
			 affiliate_commission_ledger_event, affiliate_payout, affiliate_payout_batch, affiliate_credit_item, affiliate_credit_payment, affiliate_unrecorded_transfer CASCADE`
		);
		await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('u1','seller','s@example.com','x')`;
		const [seller] =
			await sql`INSERT INTO seller (user_id, display_name) VALUES ('u1','Seller') RETURNING id`;
		const [order] = await sql`
			INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email, stripe_charge_id, transfer_group)
			VALUES ('A-1', '100.00', '100.00', 'c@example.com', 'ch_1', ${options.transferGroup}) RETURNING id`;
		await sql`INSERT INTO payout_account (id, owner_type, seller_id, stripe_account_id, transfers_active)
			VALUES ('pa1','seller',${seller.id},'acct_1',true)`;
		const net = options.netMinor ?? 9200;
		await sql`INSERT INTO seller_earning (id, order_id, seller_id, currency, line_total_minor, fee_bps, fee_minor, net_minor)
			VALUES ('e1', ${order.id}, ${seller.id}, 'usd', 10000, 800, ${10000 - net}, ${net})`;
		await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference)
			VALUES ('ev1','e1','pending',${net},'usd','seller-earning:e1:pending'),
			       ('ev2','e1','released',0,'usd','seller-earning:e1:released')`;
		return { sellerId: seller.id as number, orderId: order.id as number };
	}

	async function transferRows() {
		return sql`SELECT status, amount_minor::int AS amount, stripe_transfer_id FROM payout_transfer WHERE earning_id = 'e1' ORDER BY created_at`;
	}

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	describe('seller transfers', () => {
		beforeEach(() => vi.resetModules());

		it('a failed transfer keeps a short, key-free reason, and the next run still sends it once', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const failing = fakeStripe();
			failing.client.transfers.create = async () => {
				throw stripeDeclined();
			};

			await jobs.runSellerTransfers(releasedEnv, failing.client);

			const [failed] =
				await sql`SELECT status, failure_reason FROM payout_transfer WHERE earning_id = 'e1'`;
			expect(failed.status).toBe('pending');
			expect(failed.failure_reason).toBe(STRUCTURED);
			expect(await expectNoStripeText()).toContain('platform Stripe balance was too low');

			await sql`UPDATE payout_transfer SET updated_at = now() - interval '1 hour'`;
			const working = fakeStripe();
			await jobs.runSellerTransfers(releasedEnv, working.client);
			expect(working.transfers.map((transfer) => transfer.amount)).toEqual([9200]);
			// Bound to the order's own charge, stamped, and with no transfer_group (Stripe forbids neither, we send none).
			expect(working.transfers[0]).toMatchObject({
				source_transaction: 'ch_1',
				metadata: {
					eb_brand: 'aevani',
					eb_ref: expect.stringMatching(/^order:\d+$/),
					eb_kind: 'seller_transfer'
				}
			});
			expect(working.transfers[0].transfer_group).toBeUndefined();
			expect(await transferRows()).toMatchObject([{ status: 'succeeded' }]);
			const [cleared] =
				await sql`SELECT failure_reason FROM payout_transfer WHERE earning_id = 'e1'`;
			expect(cleared.failure_reason).toBeNull();
		});

		it('two concurrent runs pay once, even when Stripe would not dedupe the key', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe({ honorIdempotency: false });
			const results = await Promise.all([
				jobs.runSellerTransfers(releasedEnv, stripe.client),
				jobs.runSellerTransfers(releasedEnv, stripe.client)
			]);
			expect(stripe.transfers).toHaveLength(1);
			expect(stripe.transfers[0].amount).toBe(9200);
			expect(results.map((result) => result.transferred).sort()).toEqual([0, 1]);
			expect(await transferRows()).toMatchObject([{ status: 'succeeded', amount: 9200 }]);
		});

		it('a crash after the Stripe call on an order without a transfer group resumes without a second transfer', async () => {
			const { orderId } = await resetAndSeedSeller({ transferGroup: null });
			const stripe = fakeStripe({ honorIdempotency: false });
			// State a crash leaves behind: Stripe holds the transfer, the DB still has only the pending claim.
			stripe.transfers.push({
				id: 'tr_crashed',
				amount: 9200,
				destination: 'acct_1',
				transfer_group: 'earning:e1',
				metadata: { earning_id: 'e1', order_id: String(orderId) }
			});
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, created_at, updated_at)
				VALUES ('pt1','seller','e1','acct_1',9200,'usd','pending','seller-transfer:e1', now() - interval '1 hour', now() - interval '1 hour')`;

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(1);
			expect(await transferRows()).toMatchObject([
				{ status: 'succeeded', stripe_transfer_id: 'tr_crashed' }
			]);
		});

		it('finds the earlier transfer when it is not on the first page of results', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe({ honorIdempotency: false, pageSize: 2 });
			for (let index = 0; index < 5; index += 1) {
				stripe.transfers.push({
					id: `tr_other_${index}`,
					amount: 100,
					destination: 'acct_1',
					transfer_group: 'draft-1',
					metadata: { earning_id: `other-${index}` }
				});
			}
			stripe.transfers.push({
				id: 'tr_mine',
				amount: 9200,
				destination: 'acct_1',
				transfer_group: 'draft-1',
				metadata: { earning_id: 'e1' }
			});
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, created_at, updated_at)
				VALUES ('pt1','seller','e1','acct_1',9200,'usd','pending','seller-transfer:e1', now() - interval '1 hour', now() - interval '1 hour')`;

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(6);
			expect(await transferRows()).toMatchObject([
				{ status: 'succeeded', stripe_transfer_id: 'tr_mine' }
			]);
		});

		it('after the seller switched payout account, finds the earlier send at the old account instead of re-sending', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe({ honorIdempotency: false });
			stripe.transfers.push({
				id: 'tr_old',
				amount: 9200,
				destination: 'acct_old',
				transfer_group: 'draft-1',
				metadata: { earning_id: 'e1' }
			});
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, created_at, updated_at)
				VALUES ('pt1','seller','e1','acct_old',9200,'usd','pending','seller-transfer:e1', now() - interval '1 hour', now() - interval '1 hour')`;

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(1);
			expect(await transferRows()).toMatchObject([
				{ status: 'succeeded', stripe_transfer_id: 'tr_old' }
			]);
		});

		it('after the seller switched payout account with no proof of the earlier send, holds for review and sends nothing', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe({ honorIdempotency: false });
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, created_at, updated_at)
				VALUES ('pt1','seller','e1','acct_old',9200,'usd','pending','seller-transfer:e1', now() - interval '1 hour', now() - interval '1 hour')`;

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(0);
			const rows =
				await sql`SELECT status, failure_reason FROM payout_transfer ORDER BY idempotency_key`;
			expect(rows).toMatchObject([
				{ status: 'pending' },
				{ status: 'failed', failure_reason: 'destination_changed_manual_review' }
			]);
		});

		it('a live claim is left alone, a stale claim whose refund landed pays only what is still owed', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key)
				VALUES ('pt1','seller','e1','acct_1',9200,'usd','pending','seller-transfer:e1')`;
			const stripe = fakeStripe();

			await jobs.runSellerTransfers(releasedEnv, stripe.client);
			expect(stripe.transfers).toHaveLength(0);

			// The claim goes stale and a 25% refund reverses 2300 before the retry.
			await sql`UPDATE payout_transfer SET updated_at = now() - interval '1 hour'`;
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('ev3','e1','reversed',-2300,'usd','seller-earning:e1:reversed:ch_1:2500','refund')`;
			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([6900]);
			expect(await transferRows()).toMatchObject([{ status: 'succeeded', amount: 6900 }]);
		});

		it('a fully refunded pending claim sends nothing and restores the debt it reserved', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('ev3','e1','debt',-3000,'usd','seller-earning:e1:debt-settled','debt_settled'),
				       ('ev4','e1','reversed',-9200,'usd','seller-earning:e1:reversed:ch_1:10000','refund')`;
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, created_at, updated_at)
				VALUES ('pt1','seller','e1','acct_1',6200,'usd','pending','seller-transfer:e1', now() - interval '1 hour', now() - interval '1 hour')`;
			const stripe = fakeStripe();

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(0);
			expect(await transferRows()).toMatchObject([{ status: 'skipped', amount: 0 }]);
			const [restored] =
				await sql`SELECT amount_delta_minor::int AS amount FROM seller_earning_event WHERE event_reference = 'seller-earning:e1:debt-restored'`;
			expect(restored.amount).toBe(3000);
		});

		it('a refund that lands while the transfer is in flight leaves the excess as seller debt', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe();
			const create = stripe.client.transfers.create;
			stripe.client.transfers.create = async (...args: Parameters<typeof create>) => {
				// The refund is recorded as a pre-transfer reduction while Stripe is still working.
				await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
					VALUES ('evr','e1','reversed',-2300,'usd','seller-earning:e1:reversed:ch_1:2500','refund')`;
				return create(...args);
			};

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([9200]);
			const [debt] =
				await sql`SELECT amount_delta_minor::int AS amount FROM seller_earning_event WHERE event_reference = 'seller-earning:e1:debt:send-overpay'`;
			expect(debt.amount).toBe(2300);
		});

		it('a refund committing while the success transaction waits for the earning lock is seen, not missed', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe();
			let holder: Promise<unknown> = Promise.resolve();
			const create = stripe.client.transfers.create;
			stripe.client.transfers.create = async (...args: Parameters<typeof create>) => {
				const created = await create(...args);
				// A refund transaction takes the earning lock and writes its reduction, but has not committed yet.
				holder = sql.begin(async (tx) => {
					await tx`SELECT id FROM seller_earning WHERE id = 'e1' FOR UPDATE`;
					await tx`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
						VALUES ('late','e1','reversed',-2300,'usd','seller-earning:e1:reversed:ch_1:2500','refund')`;
					await new Promise((resolve) => setTimeout(resolve, 400));
				});
				await new Promise((resolve) => setTimeout(resolve, 100));
				return created;
			};

			await jobs.runSellerTransfers(releasedEnv, stripe.client);
			await holder;

			// The success transaction had to wait for the refund to commit, then read it and recorded the excess.
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([9200]);
			const [debt] =
				await sql`SELECT amount_delta_minor::int AS amount FROM seller_earning_event WHERE event_reference = 'seller-earning:e1:debt:send-overpay'`;
			expect(debt.amount).toBe(2300);
		});

		it('does not net refund debt that is reserved for a Stripe reversal', async () => {
			const { sellerId } = await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const [otherOrder] = await sql`
				INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email)
				VALUES ('A-0', '100.00', '100.00', 'c@example.com') RETURNING id`;
			await sql`INSERT INTO seller_earning (id, order_id, seller_id, currency, line_total_minor, fee_bps, fee_minor, net_minor)
				VALUES ('e0', ${otherOrder.id}, ${sellerId}, 'usd', 10000, 800, 800, 9200)`;
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('d1','e0','debt',2300,'usd','seller-earning:e0:debt-reserved:ch_9:2500','refund')`;
			const stripe = fakeStripe();

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([9200]);
		});

		it('nets only same-currency debt from the transfer', async () => {
			const { sellerId } = await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const [otherOrder] = await sql`
				INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email)
				VALUES ('A-0', '100.00', '100.00', 'c@example.com') RETURNING id`;
			await sql`INSERT INTO seller_earning (id, order_id, seller_id, currency, line_total_minor, fee_bps, fee_minor, net_minor)
				VALUES ('e0', ${otherOrder.id}, ${sellerId}, 'eur', 10000, 800, 800, 9200)`;
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('d1','e0','debt',5000,'eur','seller-earning:e0:debt:x','refund')`;
			const stripe = fakeStripe();

			await jobs.runSellerTransfers(releasedEnv, stripe.client);

			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([9200]);
		});
	});

	describe('affiliate batches', () => {
		beforeEach(() => vi.resetModules());

		const batchEnv = {
			AFFILIATE_PAYOUTS_ENABLED: 'true',
			AFFILIATE_COMMISSION_BPS: '500',
			AFFILIATE_ATTRIBUTION_WINDOW_DAYS: '30',
			AFFILIATE_PAYOUT_MINIMUM_MINOR: '1',
			AFFILIATE_PAYOUT_FLOAT_MINOR: '1',
			AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR: '1000000'
		};

		/** The order a commission came from: index 0 is the seeded order (charge ch_1), others get their own charge. */
		async function orderIdFor(index: number): Promise<number> {
			const orderNumber = index === 0 ? 'A-1' : `C-${index}`;
			const [existing] = await sql`SELECT id FROM "order" WHERE order_number = ${orderNumber}`;
			if (existing) return existing.id as number;
			const [created] =
				await sql`INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email, stripe_charge_id)
				VALUES (${orderNumber}, '100.00', '100.00', 'c@example.com', ${'ch_' + (index + 1)}) RETURNING id`;
			return created.id as number;
		}

		async function seedCommission(commissionCount: number) {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const [affiliate] =
				await sql`INSERT INTO affiliate (user_id, affiliate_code) VALUES ('u1','CODE1') RETURNING id`;
			await sql`INSERT INTO payout_account (id, owner_type, affiliate_id, stripe_account_id, transfers_active)
				VALUES ('pa2','affiliate',${affiliate.id},'acct_2',true)`;
			for (let index = 0; index < commissionCount; index += 1) {
				const id = `c${index}`;
				await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
					source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
					tier_code, tier_version, terms_version, disclosure_version)
					VALUES (${id}, ${affiliate.id}, 1, ${await orderIdFor(index)}, ${'d' + index}, ${'w' + index}, ${'r' + index}, 'usd', 500, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
				await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
					VALUES (${'p' + index}, ${id}, 'pending', 500, 'usd', ${'commission:' + id + ':pending'}, 'initial_accrual'),
					       (${'a' + index}, ${id}, 'approved', 0, 'usd', ${'commission:' + id + ':approved'}, 'manual_adjustment')`;
			}
		}

		it('two concurrent batch runs put each commission in one batch and pay it once', async () => {
			await seedCommission(2);
			const stripe = fakeStripe({ honorIdempotency: false });

			await Promise.all([
				jobs.runAffiliateBatch(batchEnv, stripe.client),
				jobs.runAffiliateBatch(batchEnv, stripe.client)
			]);

			// Two commissions from two orders are two transfers, each bound to its own charge, under one batch.
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500, 500]);
			expect(stripe.transfers.map((transfer) => transfer.source_transaction).sort()).toEqual([
				'ch_1',
				'ch_2'
			]);
			expect(stripe.transfers.some((transfer) => transfer.transfer_group !== undefined)).toBe(
				false
			);
			const [batchRow] = await sql`SELECT id FROM affiliate_payout_batch`;
			expect(stripe.transfers.map((transfer) => transfer.metadata?.batch_id)).toEqual([
				batchRow.id,
				batchRow.id
			]);
			expect(stripe.transfers.map((transfer) => transfer.metadata?.eb_kind)).toEqual([
				'affiliate_transfer',
				'affiliate_transfer'
			]);
			const legRows =
				await sql`SELECT source_transaction, amount_minor::int AS amount, status FROM payout_transfer WHERE kind = 'affiliate' ORDER BY source_transaction`;
			expect(legRows).toEqual([
				{ source_transaction: 'ch_1', amount: 500, status: 'succeeded' },
				{ source_transaction: 'ch_2', amount: 500, status: 'succeeded' }
			]);
			const [{ count }] =
				await sql`SELECT count(*)::int AS count FROM affiliate_commission_ledger_event WHERE event_type = 'payable'`;
			expect(count).toBe(2);
			const batches = await sql`SELECT status FROM affiliate_payout_batch`;
			expect(batches.map((row) => row.status)).toEqual(['paid']);
		});

		async function addApprovedCommission(index: number) {
			const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
			const id = `c${index}`;
			await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
				source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
				tier_code, tier_version, terms_version, disclosure_version)
				VALUES (${id}, ${affiliate.id}, 1, ${await orderIdFor(index)}, ${'d' + index}, ${'w' + index}, ${'r' + index}, 'usd', 500, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES (${'p' + index}, ${id}, 'pending', 500, 'usd', ${'commission:' + id + ':pending'}, 'initial_accrual'),
				       (${'a' + index}, ${id}, 'approved', 0, 'usd', ${'commission:' + id + ':approved'}, 'manual_adjustment')`;
		}

		it('a failed affiliate transfer is recorded with its reason; the batch stays sending and a later run pays it once', async () => {
			await seedCommission(1);
			const failing = fakeStripe();
			failing.client.transfers.create = async () => {
				throw stripeDeclined();
			};
			vi.spyOn(console, 'error').mockImplementation(() => {});

			await jobs.runAffiliateBatch(batchEnv, failing.client);

			const [batch] = await sql`SELECT status FROM affiliate_payout_batch`;
			expect(batch.status).toBe('sending');
			const [failed] =
				await sql`SELECT kind, status, failure_reason FROM payout_transfer WHERE kind = 'affiliate'`;
			expect(failed.status).toBe('pending');
			expect(failed.failure_reason).toBe(STRUCTURED);
			await expectNoStripeText();

			await sql`UPDATE affiliate_payout_batch SET send_started_at = now() - interval '1 hour'`;
			const working = fakeStripe();
			await jobs.runAffiliateBatch(batchEnv, working.client);
			expect(working.transfers.map((transfer) => transfer.amount)).toEqual([500]);
			const rows =
				await sql`SELECT status, failure_reason FROM payout_transfer WHERE kind = 'affiliate'`;
			expect(rows).toEqual([{ status: 'succeeded', failure_reason: null }]);
		});

		it('a reversal after payment, even in the same millisecond as the paid event, is owed exactly once and netted from the next batch', async () => {
			await seedCommission(1);
			const stripe = fakeStripe();
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500]);

			// 200 of the paid commission is reversed with the very same timestamp as its paid event.
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code, created_at)
				SELECT 'rv1', 'c0', 'reversed', -200, 'usd', 'commission:c0:reversal:refund:ch_x', 'refund', created_at
				FROM affiliate_commission_ledger_event WHERE commission_id = 'c0' AND event_type = 'paid'`;

			await addApprovedCommission(1);
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500, 300]);

			await addApprovedCommission(2);
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500, 300, 500]);
		});

		it('a batch claimed but not yet sent is re-priced down by a later reversal', async () => {
			await seedCommission(1);
			await jobs.runAffiliateBatch(batchEnv, null);
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('r1','c0','reversed',-200,'usd','commission:c0:reversal:refund:ch_x','refund')`;
			const stripe = fakeStripe();

			await jobs.runAffiliateBatch(batchEnv, stripe.client);

			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([300]);
		});

		it('a slow claimant stamped with an old caller clock keeps its lease against a second worker', async () => {
			await seedCommission(1);
			const stripe = fakeStripe();
			const slowCreate = stripe.client.transfers.create;
			stripe.client.transfers.create = async (...args: Parameters<typeof slowCreate>) => {
				await new Promise((resolve) => setTimeout(resolve, 400));
				return slowCreate(...args);
			};
			const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);

			const first = jobs.runAffiliateBatch(batchEnv, stripe.client, tenMinutesAgo);
			await new Promise((resolve) => setTimeout(resolve, 200));
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			await first;

			expect(stripe.transfers).toHaveLength(1);
			const [done] = await sql`SELECT status FROM affiliate_payout_batch`;
			expect(done.status).toBe('paid');
		});

		it('after the affiliate switched payout account, holds the batch for review and sends nothing', async () => {
			await seedCommission(1);
			await jobs.runAffiliateBatch(batchEnv, null);
			await sql`UPDATE affiliate_payout_batch SET status = 'sending', send_amount_minor = 500,
				send_stripe_account_id = 'acct_old', send_started_at = now() - interval '1 hour'`;
			const [claimed] = await sql`SELECT id FROM affiliate_payout_batch`;
			await sql`INSERT INTO affiliate_payout_batch_line (batch_id, commission_id, sent_minor) VALUES (${claimed.id}, 'c0', 500)`;
			const stripe = fakeStripe({ honorIdempotency: false });

			await jobs.runAffiliateBatch(batchEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(0);
			const [batch] = await sql`SELECT status FROM affiliate_payout_batch`;
			expect(batch.status).toBe('sending');
			const [flag] = await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate'`;
			expect(flag.failure_reason).toBe('destination_changed_manual_review');
		});

		it('a reversal netted from a batch and then undone by a won dispute is paid back with the next batch, once', async () => {
			await seedCommission(1);
			const stripe = fakeStripe();
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500]);

			// The dispute is lost: the paid 500 is reversed, so the affiliate owes it; the next batch nets it away.
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('rv1', 'c0', 'reversed', -500, 'usd', 'commission:c0:reversal:chargeback:dp_1', 'chargeback')`;
			await addApprovedCommission(1);
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500]);

			// The dispute is won: the reversal is credited, so the netted 500 is owed to the affiliate.
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('cr1', 'c0', 'reversal_credited', 500, 'usd', 'commission:c0:reversal:chargeback:dp_1:credit', 'dispute_won')`;
			await addApprovedCommission(2);
			await jobs.runAffiliateBatch(batchEnv, stripe.client);
			// The credit rides with this batch, and no charge of this batch funded it: held for a person, nothing sent.
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500]);
			const [held] =
				await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate' AND status = 'failed'`;
			expect(held.failure_reason).toBe('credit_unbound_manual_review');
		});

		describe('H-A: a credit is gated like any other money in the batch', () => {
			/** A prior paid batch that netted `debtMinor` from the affiliate: the affiliate is now owed it back. */
			async function owedCredit(creditMinor: number) {
				const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
				await sql`INSERT INTO affiliate_payout (id, affiliate_id, payout_reference, currency, amount_minor)
					VALUES ('po-old', ${affiliate.id}, 'batch:old', 'usd', 1)`;
				await sql`INSERT INTO affiliate_payout_batch (id, currency, total_minor, status, debt_applied_minor)
					VALUES ('old', 'usd', 1, 'paid', ${creditMinor})`;
			}
			async function commissionOf(index: number, amountMinor: number, approved: boolean) {
				const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
				const id = `k${index}`;
				await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
					source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
					tier_code, tier_version, terms_version, disclosure_version)
					VALUES (${id}, ${affiliate.id}, 1, ${await orderIdFor(index + 50)}, ${'kd' + index}, ${'kw' + index}, ${'kr' + index}, 'usd', ${amountMinor}, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
				await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
					VALUES (${'kp' + index}, ${id}, 'pending', ${amountMinor}, 'usd', ${'commission:' + id + ':pending'}, 'initial_accrual')`;
				if (approved) {
					await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
						VALUES (${'ka' + index}, ${id}, 'approved', 0, 'usd', ${'commission:' + id + ':approved'}, 'manual_adjustment')`;
				}
			}
			const gateEnv = { ...batchEnv, AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR: '500' };

			it('a small commission cannot carry a large credit past the approval threshold; it sends only after approval', async () => {
				await seedCommission(0);
				await owedCredit(2000);
				await commissionOf(0, 60, true);
				const stripe = fakeStripe();

				await jobs.runAffiliateBatch(gateEnv, stripe.client);
				expect(stripe.transfers).toHaveLength(0);
				const [waiting] =
					await sql`SELECT id, status, total_minor::int AS total, credit_planned_minor::int AS credit FROM affiliate_payout_batch WHERE id <> 'old'`;
				expect(waiting).toMatchObject({ status: 'pending_approval', total: 2060, credit: 2000 });

				// The credit is not funded by any charge of this batch, so even approved it is held for a person.
				await jobs.approveAffiliateBatch(waiting.id, gateEnv, stripe.client);
				expect(stripe.transfers).toHaveLength(0);
				const [held] =
					await sql`SELECT status, failure_reason FROM payout_transfer WHERE kind = 'affiliate'`;
				expect(held).toEqual({ status: 'failed', failure_reason: 'credit_unbound_manual_review' });
				expect(
					(await sql`SELECT status FROM affiliate_payout_batch WHERE id = ${waiting.id}`)[0].status
				).toBe('approved');
			});

			it('a credit-only balance at or above the minimum produces a batch that is held, never bound to some charge', async () => {
				await seedCommission(0);
				await owedCredit(2000);
				await commissionOf(0, 60, false); // the affiliate has a commission, but nothing is due
				const stripe = fakeStripe();

				await jobs.runAffiliateBatch(
					{ ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' },
					stripe.client
				);

				// Another funded order appears later; a recomputed "latest charge" must not matter, and nothing is sent.
				await orderIdFor(60);
				await jobs.runAffiliateBatch(
					{ ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' },
					stripe.client
				);
				expect(stripe.transfers).toHaveLength(0);
				const [held] =
					await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate'`;
				expect(held.failure_reason).toBe('credit_unbound_manual_review');
			});

			it('a credit-only batch whose transfer reached Stripe before a crash is adopted on resume, not paid twice', async () => {
				await seedCommission(0);
				await owedCredit(2000);
				await commissionOf(0, 60, false);
				await jobs.runAffiliateBatch({ ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' }, null);
				const [batch] = await sql`SELECT id FROM affiliate_payout_batch WHERE id <> 'old'`;
				await sql`UPDATE affiliate_payout_batch SET status = 'sending', send_amount_minor = 2000, credit_applied_minor = 2000,
					send_stripe_account_id = 'acct_2', send_started_at = now() - interval '1 hour' WHERE id = ${batch.id}`;
				const stripe = fakeStripe({ honorIdempotency: false });
				// Run 1 sent the credit on ch_1 and died before the database transaction; then a newer order appeared.
				stripe.transfers.push({
					id: 'tr_credit',
					amount: 2000,
					destination: 'acct_2',
					source_transaction: 'ch_1',
					metadata: { batch_id: batch.id, source_charge: 'ch_1' }
				});
				await orderIdFor(60);

				await jobs.runAffiliateBatch(
					{ ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' },
					stripe.client
				);

				expect(stripe.transfers).toHaveLength(1);
				expect(
					(await sql`SELECT status FROM affiliate_payout_batch WHERE id = ${batch.id}`)[0].status
				).toBe('paid');
				const [row] =
					await sql`SELECT stripe_transfer_id FROM payout_transfer WHERE kind = 'affiliate' AND status = 'succeeded'`;
				expect(row.stripe_transfer_id).toBe('tr_credit');
			});

			it('a credit in EUR is never bound to a USD charge', async () => {
				await seedCommission(0);
				const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
				await sql`INSERT INTO affiliate_payout (id, affiliate_id, payout_reference, currency, amount_minor) VALUES ('po-old', ${affiliate.id}, 'batch:old', 'eur', 1)`;
				await sql`INSERT INTO affiliate_payout_batch (id, currency, total_minor, status, debt_applied_minor) VALUES ('old', 'eur', 1, 'paid', 2000)`;
				await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
					source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
					tier_code, tier_version, terms_version, disclosure_version)
					VALUES ('keur', ${affiliate.id}, 1, ${await orderIdFor(0)}, 'kd', 'kw', 'kr', 'eur', 60, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
				await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
					VALUES ('kpe', 'keur', 'pending', 60, 'eur', 'commission:keur:pending', 'initial_accrual')`;
				const stripe = fakeStripe();

				await jobs.runAffiliateBatch(
					{ ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' },
					stripe.client
				);

				expect(stripe.transfers).toHaveLength(0);
			});

			it('a credit-only balance below the minimum creates no batch and stays owed', async () => {
				await seedCommission(0);
				await owedCredit(300);
				await commissionOf(0, 60, false);
				const stripe = fakeStripe();

				await jobs.runAffiliateBatch(
					{ ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' },
					stripe.client
				);

				expect(stripe.transfers).toHaveLength(0);
				expect(await sql`SELECT 1 FROM affiliate_payout_batch WHERE id <> 'old'`).toHaveLength(0);
				const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
				const { db } = await import('$lib/server/db');
				expect(await jobs.affiliateBalanceMinor(db, affiliate.id, 'usd')).toBe(-300);
			});

			it('the builder waits for the payout-account lock a committing claim holds, then plans from the state it left', async () => {
				await seedCommission(0);
				await owedCredit(2000);
				await commissionOf(0, 60, true);
				const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
				const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
				// A claim in flight: it holds the account lock and, before committing, uses up the credit.
				const claim = sql.begin(async (tx) => {
					await tx`SELECT id FROM payout_account WHERE affiliate_id = ${affiliate.id} FOR UPDATE`;
					await tx`UPDATE affiliate_payout_batch SET debt_applied_minor = 0 WHERE id = 'old'`;
					await pause(600);
				});
				await pause(150);
				const built = jobs.runAffiliateBatch(gateEnv, null);
				await pause(250);
				expect(await sql`SELECT 1 FROM affiliate_payout_batch WHERE id <> 'old'`).toHaveLength(0);
				await claim;
				await built;
				const [batch] =
					await sql`SELECT total_minor::int AS total, credit_planned_minor::int AS credit FROM affiliate_payout_batch WHERE id <> 'old'`;
				expect(batch).toEqual({ total: 60, credit: 0 });
			});

			it('approving clears the stored block reason', async () => {
				await seedCommission(1);
				await jobs.runAffiliateBatch(
					{ ...batchEnv, AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR: '0' },
					null
				);
				await sql`UPDATE affiliate_payout_batch SET blocked_reason = 'credit_changed', blocked_at = now()`;
				const [waiting] = await sql`SELECT id FROM affiliate_payout_batch`;
				await jobs.approveAffiliateBatch(waiting.id, batchEnv, null);
				const [row] = await sql`SELECT status, blocked_reason FROM affiliate_payout_batch`;
				expect(row).toEqual({ status: 'approved', blocked_reason: null });
			});

			it('a credit that changed after approval sends nothing and goes back for approval', async () => {
				await seedCommission(0);
				await owedCredit(2000);
				await commissionOf(0, 60, true);
				const stripe = fakeStripe();
				await jobs.runAffiliateBatch(gateEnv, stripe.client);
				const [waiting] = await sql`SELECT id FROM affiliate_payout_batch WHERE id <> 'old'`;
				// Another dispute is won while the batch waits: the credit grows to 2500. Approval still sends nothing.
				await sql`UPDATE affiliate_payout_batch SET debt_applied_minor = 2500 WHERE id = 'old'`;

				await jobs.approveAffiliateBatch(waiting.id, gateEnv, stripe.client);

				expect(stripe.transfers).toHaveLength(0); // credit is held for review, never sent unbound
				const [held] =
					await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate' AND status = 'failed'`;
				expect(held.failure_reason).toBe('credit_unbound_manual_review');
			});

			describe('held money is released only by an explicit admin decision', () => {
				const admin = 'admin-1';
				const holdEnv = batchEnv;

				/** A $60 commission and $15 of credit owed: the batch is built, approved and held whole. */
				async function heldWithCredit() {
					await seedCommission(0);
					await owedCredit(1500);
					await commissionOf(0, 6000, true);
					const stripe = fakeStripe();
					await jobs.runAffiliateBatch(holdEnv, stripe.client);
					const [batch] =
						await sql`SELECT id, status, credit_planned_minor::int AS credit FROM affiliate_payout_batch WHERE id <> 'old'`;
					expect(stripe.transfers).toHaveLength(0);
					expect(batch).toMatchObject({ status: 'approved', credit: 1500 });
					return { stripe, batchId: batch.id as string };
				}
				const itemRow = async () =>
					(
						await sql`SELECT status, amount_minor::int AS amount, settled_minor::int AS settled, written_off_minor::int AS written_off, hold_note, closed_by, closed_reason FROM affiliate_credit_item`
					)[0];
				const balance = async () => {
					const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
					const { db } = await import('$lib/server/db');
					return await jobs.affiliateBalanceMinor(db, affiliate.id, 'usd');
				};

				it('releasing the commissions sends their legs and pays the batch, and the $15 stays a separate held credit', async () => {
					const holds = await import('./payoutHolds');
					const { stripe, batchId } = await heldWithCredit();

					const result = await holds.splitCreditFromBatch({
						batchId,
						expectedCreditMinor: 1500,
						actorId: admin,
						client: stripe.client,
						source: holdEnv
					});

					expect(result).toMatchObject({ ok: true, batchStatus: 'approved' });
					expect(
						stripe.transfers.map((transfer) => [transfer.amount, transfer.source_transaction])
					).toEqual([[6000, 'ch_51']]);
					expect(
						(await sql`SELECT status FROM affiliate_payout_batch WHERE id = ${batchId}`)[0].status
					).toBe('paid');
					expect(await itemRow()).toMatchObject({ status: 'held', amount: 1500, settled: 0 });
					expect(await balance()).toBe(-1500);
					const [hold] =
						await sql`SELECT status, approved_by FROM payout_transfer WHERE idempotency_key = ${'affiliate-batch:' + batchId + ':review'}`;
					expect(hold).toEqual({ status: 'skipped', approved_by: admin });
					expect(
						(
							await sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event WHERE event_type = 'paid'`
						)[0].n
					).toBe(1);

					// A repeat decision, or a stale form, changes nothing.
					const again = await holds.splitCreditFromBatch({
						batchId,
						expectedCreditMinor: 1500,
						actorId: admin,
						client: stripe.client,
						source: holdEnv
					});
					expect(again.ok).toBe(false);
					expect(stripe.transfers).toHaveLength(1);

					// The set-aside credit is not planned into the next batch again.
					await commissionOf(1, 100, true);
					await jobs.runAffiliateBatch(holdEnv, stripe.client);
					const [next] =
						await sql`SELECT credit_planned_minor::int AS credit, total_minor::int AS total FROM affiliate_payout_batch WHERE id <> 'old' AND id <> ${batchId}`;
					expect(next).toEqual({ credit: 0, total: 100 });
				});

				it('a form posted for a different credit amount does nothing', async () => {
					const holds = await import('./payoutHolds');
					const { stripe, batchId } = await heldWithCredit();
					const stale = await holds.splitCreditFromBatch({
						batchId,
						expectedCreditMinor: 1400,
						actorId: admin,
						client: stripe.client,
						source: holdEnv
					});
					expect(stale.ok).toBe(false);
					expect(stripe.transfers).toHaveLength(0);
					expect(await sql`SELECT 1 FROM affiliate_credit_item`).toHaveLength(0);
				});

				describe('paying a held credit', () => {
					async function setAside() {
						const holds = await import('./payoutHolds');
						const held = await heldWithCredit();
						await holds.splitCreditFromBatch({
							batchId: held.batchId,
							expectedCreditMinor: 1500,
							actorId: admin,
							client: held.stripe.client,
							source: holdEnv
						});
						const [item] = await sql`SELECT id FROM affiliate_credit_item`;
						return { holds, creditId: item.id as string };
					}
					const pay = (
						holds: typeof import('./payoutHolds'),
						creditId: string,
						client: ReturnType<typeof fakeStripe>['client'],
						over: Partial<Parameters<typeof holds.payCreditItem>[0]> = {}
					) =>
						(async () =>
							holds.payCreditItem({
								creditId,
								orderId: await orderIdFor(50),
								amountMinor: 1500,
								expectedRemainingMinor: 1500,
								actorId: admin,
								client,
								source: holdEnv,
								...over
							}))();

					it('binds the transfer to the chosen order once, and the balance and item settle', async () => {
						const { holds, creditId } = await setAside();
						const stripe = fakeStripe();

						const first = await pay(holds, creditId, stripe.client);

						expect(first).toMatchObject({ ok: true, paidMinor: 1500, remainingMinor: 0 });
						expect(stripe.transfers).toHaveLength(1);
						expect(stripe.transfers[0]).toMatchObject({
							amount: 1500,
							source_transaction: 'ch_51',
							metadata: {
								credit_id: creditId,
								credit_attempt: '1',
								source_charge: 'ch_51',
								eb_kind: 'affiliate_transfer'
							}
						});
						// The source batch rides as `source_batch_id`: a batch resume adopts anything carrying `batch_id`.
						expect(stripe.transfers[0].metadata?.batch_id).toBeUndefined();
						expect(stripe.transfers[0].metadata?.source_batch_id).toBeTruthy();
						expect(stripe.transfers[0].transfer_group).toBeUndefined();
						expect(await itemRow()).toMatchObject({ status: 'paid', settled: 1500 });
						expect(await balance()).toBe(0);
						const second = await pay(holds, creditId, stripe.client);
						expect(second.ok).toBe(false);
						expect(stripe.transfers).toHaveLength(1);
					});

					/** A payment whose request died before Stripe confirmed it: the attempt stays in flight. */
					async function leaveInFlight(
						holds: typeof import('./payoutHolds'),
						creditId: string,
						amountMinor: number,
						options: { created?: boolean; honorIdempotency?: boolean } = {}
					) {
						const stripe = fakeStripe({ honorIdempotency: options.honorIdempotency });
						const create = stripe.client.transfers.create;
						stripe.client.transfers.create = async (params, callOptions) => {
							if (options.created) await create(params, callOptions);
							throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
						};
						vi.spyOn(console, 'error').mockImplementation(() => {});
						expect((await pay(holds, creditId, stripe.client, { amountMinor })).ok).toBe(false);
						expect(
							await sql`SELECT attempt, status, amount_minor::int AS amount FROM affiliate_credit_payment`
						).toEqual([{ attempt: 1, status: 'sending', amount: amountMinor }]);
						return { stripe, restore: () => (stripe.client.transfers.create = create) };
					}
					const creditTransferRows = () =>
						sql`SELECT amount_minor::int AS amount, stripe_transfer_id, source_transaction FROM payout_transfer WHERE idempotency_key LIKE 'affiliate-credit:%'`;

					it('two admins paying different amounts at once: one transfer, recorded as sent, the other refused', async () => {
						const { holds, creditId } = await setAside();
						// No idempotency at the fake: only the database claim can stop a second transfer.
						const stripe = fakeStripe({ honorIdempotency: false });

						const results = await Promise.all([
							pay(holds, creditId, stripe.client, { amountMinor: 1000 }),
							pay(holds, creditId, stripe.client, { amountMinor: 1500 })
						]);

						expect(stripe.transfers).toHaveLength(1);
						const sent = stripe.transfers[0];
						expect(results.filter((result) => result.ok)).toEqual([
							expect.objectContaining({ paidMinor: sent.amount, transferId: sent.id })
						]);
						const refused = results.find((result) => !result.ok) as { message: string };
						expect(refused.message).toMatch(/already in progress|changed since this page loaded/);
						expect((await itemRow()).settled).toBe(sent.amount);
						expect(await creditTransferRows()).toEqual([
							{ amount: sent.amount, stripe_transfer_id: sent.id, source_transaction: 'ch_51' }
						]);
					});

					it('a payment in flight blocks writing off and a new payment', async () => {
						const { holds, creditId } = await setAside();
						await leaveInFlight(holds, creditId, 1000);

						const writeOff = await holds.writeOffCredit({
							creditId,
							expectedRemainingMinor: 1500,
							reason: 'waived by owner',
							actorId: admin
						});

						expect(writeOff).toMatchObject({
							ok: false,
							message: expect.stringContaining('in flight')
						});
						expect(await itemRow()).toMatchObject({ status: 'held', settled: 0, written_off: 0 });
						const preview = await holds.previewCreditPayment({
							creditId,
							orderId: await orderIdFor(50),
							amountMinor: 500,
							expectedRemainingMinor: 1500
						});
						expect(preview.ok).toBe(false);
					});

					it('a claim whose request died before Stripe is finished later with the amount and order it claimed, once', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000);
						restore();
						await commissionOf(1, 100, false);
						const different = { amountMinor: 1500, orderId: await orderIdFor(51) };
						// Still leased to a live request: a second request sends nothing.
						await sql`UPDATE affiliate_credit_payment SET started_at = now()`;
						expect(await pay(holds, creditId, stripe.client, different)).toMatchObject({
							ok: false,
							message: expect.stringContaining('already in progress')
						});
						expect(stripe.transfers).toHaveLength(0);

						// The lease lapses: the retry sends the claimed $10 on the claimed order, not what it names.
						await sql`UPDATE affiliate_credit_payment SET started_at = now() - interval '1 hour'`;
						const retry = await pay(holds, creditId, stripe.client, different);

						expect(retry).toMatchObject({
							ok: true,
							paidMinor: 1000,
							remainingMinor: 500,
							resumed: true
						});
						expect(
							stripe.transfers.map((transfer) => [transfer.amount, transfer.source_transaction])
						).toEqual([[1000, 'ch_51']]);
						expect(await itemRow()).toMatchObject({ status: 'held', settled: 1000 });
						expect((await pay(holds, creditId, stripe.client, different)).ok).toBe(false);
						expect(stripe.transfers).toHaveLength(1);
					});

					it('a transfer Stripe created before the request died is adopted at its actual amount, whatever the retry names', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000, {
							created: true,
							honorIdempotency: false
						});
						restore();
						expect(stripe.transfers).toHaveLength(1);
						await commissionOf(1, 100, false);

						const retry = await pay(holds, creditId, stripe.client, {
							amountMinor: 500,
							orderId: await orderIdFor(51)
						});

						expect(retry).toMatchObject({
							ok: true,
							transferId: stripe.transfers[0].id,
							paidMinor: 1000,
							resumed: true
						});
						expect(stripe.transfers).toHaveLength(1);
						expect(await itemRow()).toMatchObject({ status: 'held', settled: 1000 });
						expect(await creditTransferRows()).toEqual([
							{
								amount: 1000,
								stripe_transfer_id: stripe.transfers[0].id,
								source_transaction: 'ch_51'
							}
						]);
					});

					it('a payout account changed mid-payment: nothing is sent, the attempt is held, and cancel works once Stripe shows no transfer', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000);
						restore();
						await sql`UPDATE payout_account SET stripe_account_id = 'acct_new' WHERE affiliate_id IS NOT NULL`;

						const blocked = await pay(holds, creditId, stripe.client);

						expect(blocked).toMatchObject({
							ok: false,
							message: expect.stringContaining('changed')
						});
						expect(stripe.transfers).toHaveLength(0);
						expect(await sql`SELECT status, review_reason FROM affiliate_credit_payment`).toEqual([
							{ status: 'sending', review_reason: 'credit_destination_changed_manual_review' }
						]);
						expect((await itemRow()).hold_note).toBe('credit_destination_changed_manual_review');
						// The cancel window after the last Stripe send has passed.
						await sql`UPDATE affiliate_credit_payment SET last_sent_at = now() - interval '11 minutes'`;

						const unreadable = fakeStripe();
						unreadable.client.transfers.list = async () => {
							throw new Error('stripe down');
						};
						expect(
							(
								await holds.cancelCreditAttempt({
									creditId,
									expectedAttempt: 1,
									actorId: admin,
									client: unreadable.client
								})
							).ok
						).toBe(false);
						const cancelled = await holds.cancelCreditAttempt({
							creditId,
							expectedAttempt: 1,
							actorId: admin,
							client: stripe.client
						});

						expect(cancelled.ok).toBe(true);
						expect(await sql`SELECT status, closed_by FROM affiliate_credit_payment`).toEqual([
							{ status: 'cancelled', closed_by: admin }
						]);
						// Free again: the next payment is a new attempt, to the new account.
						expect(await pay(holds, creditId, stripe.client)).toMatchObject({
							ok: true,
							paidMinor: 1500
						});
						expect(
							stripe.transfers.map((transfer) => [
								transfer.destination,
								transfer.metadata?.credit_attempt
							])
						).toEqual([['acct_new', '2']]);
					});

					it('cancel is refused when Stripe holds the attempt at its recorded account; that transfer is recorded instead', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000);
						restore();
						await sql`UPDATE payout_account SET stripe_account_id = 'acct_new' WHERE affiliate_id IS NOT NULL`;
						await pay(holds, creditId, stripe.client);
						// The first request was only slow: its transfer lands at the old account after the hold.
						stripe.transfers.push({
							id: 'tr_late',
							amount: 1000,
							destination: 'acct_2',
							source_transaction: 'ch_51',
							metadata: { credit_id: creditId, credit_attempt: '1', source_charge: 'ch_51' }
						});
						// The cancel window after the last Stripe send has passed.
						await sql`UPDATE affiliate_credit_payment SET last_sent_at = now() - interval '11 minutes'`;

						const cancelled = await holds.cancelCreditAttempt({
							creditId,
							expectedAttempt: 1,
							actorId: admin,
							client: stripe.client
						});

						expect(cancelled).toMatchObject({
							ok: false,
							message: expect.stringContaining('recorded as paid')
						});
						expect(
							await sql`SELECT status, stripe_transfer_id FROM affiliate_credit_payment`
						).toEqual([{ status: 'succeeded', stripe_transfer_id: 'tr_late' }]);
						expect(await itemRow()).toMatchObject({
							status: 'held',
							settled: 1000,
							hold_note: null
						});
						expect(stripe.transfers).toHaveLength(1);
					});

					it('a transfer carrying a batch id is never adopted as a credit payment', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000);
						restore();
						stripe.transfers.push({
							id: 'tr_leg',
							amount: 1000,
							destination: 'acct_2',
							source_transaction: 'ch_51',
							metadata: {
								batch_id: 'some-batch',
								credit_id: creditId,
								credit_attempt: '1',
								source_charge: 'ch_51'
							}
						});

						const retry = await pay(holds, creditId, stripe.client);

						expect(retry).toMatchObject({ ok: true, paidMinor: 1000 });
						expect((retry as { transferId: string }).transferId).not.toBe('tr_leg');
						expect(stripe.transfers).toHaveLength(2);
					});

					it('a payment is capped at what the affiliate is owed now: a clawback after the split lowers it', async () => {
						const { holds, creditId } = await setAside();
						// $10 of the commission paid with the batch is refunded: the affiliate now owes it back.
						await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
						VALUES ('rvk', 'k0', 'reversed', -1000, 'usd', 'commission:k0:reversal:refund:ch_x', 'refund')`;
						expect(await balance()).toBe(-500);
						const stripe = fakeStripe();

						const over = await pay(holds, creditId, stripe.client);

						expect(over).toMatchObject({ ok: false, message: expect.stringContaining('$5.00') });
						expect(stripe.transfers).toHaveLength(0);
						expect(await pay(holds, creditId, stripe.client, { amountMinor: 500 })).toMatchObject({
							ok: true,
							paidMinor: 500,
							remainingMinor: 1000
						});
						expect(await balance()).toBe(0);
					});

					it('a fully refunded order is not offered and is refused if posted', async () => {
						const { holds, creditId } = await setAside();
						const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
						const { db } = await import('$lib/server/db');
						const offered = async () =>
							(await holds.creditEligibleOrders(db, affiliate.id, 'usd')).map(
								(order) => order.chargeId
							);
						expect(await offered()).toEqual(['ch_51']);
						await sql`UPDATE "order" SET status = 'refunded' WHERE stripe_charge_id = 'ch_51'`;
						const stripe = fakeStripe();

						expect(await offered()).toEqual([]);
						expect((await pay(holds, creditId, stripe.client)).ok).toBe(false);
						expect(stripe.transfers).toHaveLength(0);
					});

					it('the database refuses a second payment in flight on one item, and more settled than the credit', async () => {
						const { creditId } = await setAside();
						const attemptRow = (attempt: number) =>
							sql`INSERT INTO affiliate_credit_payment (id, credit_id, attempt, status, amount_minor, currency, order_id, source_charge, destination, created_by)
							VALUES (${'pay-' + attempt}, ${creditId}, ${attempt}, 'sending', 500, 'usd', 1, 'ch_51', 'acct_2', ${admin})`;
						await attemptRow(1);

						await expect(attemptRow(2)).rejects.toThrow(/affiliate_credit_payment_in_flight_idx/);
						await expect(
							sql`UPDATE affiliate_credit_item SET settled_minor = 1600 WHERE id = ${creditId}`
						).rejects.toThrow(/affiliate_credit_item_settled_check/);
						await expect(
							sql`UPDATE affiliate_credit_item SET settled_minor = 1000, written_off_minor = 600 WHERE id = ${creditId}`
						).rejects.toThrow(/affiliate_credit_item_written_off_check/);
					});

					it.each([
						['zero', 0],
						['negative', -100],
						['fractional', 10.5],
						['not a number', Number('abc')],
						['above what is owed', 1600]
					])(
						'refuses an amount that is %s, and claims and sends nothing',
						async (_label, amountMinor) => {
							const { holds, creditId } = await setAside();
							const stripe = fakeStripe();

							expect((await pay(holds, creditId, stripe.client, { amountMinor })).ok).toBe(false);

							expect(stripe.transfers).toHaveLength(0);
							expect(await sql`SELECT 1 FROM affiliate_credit_payment`).toHaveLength(0);
						}
					);

					/** A Stripe whose transfer create waits until released, to model a slow (stalled) request. */
					function stallingStripe() {
						const stripe = fakeStripe();
						const create = stripe.client.transfers.create;
						let release!: () => void;
						const released = new Promise<void>((resolve) => (release = resolve));
						let entered!: () => void;
						const inCreate = new Promise<void>((resolve) => (entered = resolve));
						stripe.client.transfers.create = async (params, options) => {
							entered();
							await released;
							return create(params, options);
						};
						return { stripe, release, inCreate };
					}
					const unrecordedRows = () =>
						sql`SELECT stripe_transfer_id, amount_minor::int AS amount, destination, reason, status, debt_minor::int AS debt FROM affiliate_unrecorded_transfer`;

					it('"set credit aside" is refused while a credit payment to the same affiliate is in flight', async () => {
						const { holds, creditId } = await setAside();
						await leaveInFlight(holds, creditId, 1000);
						// A second batch for the same affiliate, held for credit.
						const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
						await sql`INSERT INTO affiliate_payout (id, affiliate_id, payout_reference, currency, amount_minor) VALUES ('po-b2', ${affiliate.id}, 'batch:b2', 'usd', 500)`;
						await sql`INSERT INTO affiliate_payout_batch (id, currency, total_minor, status, credit_planned_minor) VALUES ('b2', 'usd', 500, 'approved', 500)`;
						await sql`INSERT INTO payout_transfer (id, kind, batch_id, amount_minor, currency, status, failure_reason, idempotency_key)
							VALUES ('hold-b2', 'affiliate', 'b2', 500, 'usd', 'failed', 'credit_unbound_manual_review', 'affiliate-batch:b2:review')`;

						const split = await holds.splitCreditFromBatch({
							batchId: 'b2',
							expectedCreditMinor: 500,
							actorId: admin,
							client: fakeStripe().client,
							source: holdEnv
						});

						expect(split).toMatchObject({
							ok: false,
							message: expect.stringContaining('in flight')
						});
						expect(
							await sql`SELECT 1 FROM affiliate_credit_item WHERE source_batch_id = 'b2'`
						).toHaveLength(0);
						expect(
							(await sql`SELECT status FROM payout_transfer WHERE id = 'hold-b2'`)[0].status
						).toBe('failed');
					});

					it('cancel is refused for ten minutes after the last Stripe send, and says how long to wait', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000);
						restore();
						await sql`UPDATE payout_account SET stripe_account_id = 'acct_new' WHERE affiliate_id IS NOT NULL`;
						await pay(holds, creditId, stripe.client);

						const early = await holds.cancelCreditAttempt({
							creditId,
							expectedAttempt: 1,
							actorId: admin,
							client: stripe.client
						});

						expect(early).toMatchObject({
							ok: false,
							message: expect.stringMatching(/Try again in (9|10) minutes/)
						});
						expect((await sql`SELECT status FROM affiliate_credit_payment`)[0].status).toBe(
							'sending'
						);
					});

					it('a request taken over while it stalled sends nothing: its lease token no longer matches', async () => {
						const { holds, creditId } = await setAside();
						await leaveInFlight(holds, creditId, 1000);
						// R1 resumes but stalls before its send (here on the balance read).
						const slow = fakeStripe();
						let releaseBalance!: () => void;
						const balanceGate = new Promise<void>((resolve) => (releaseBalance = resolve));
						const retrieve = slow.client.balance.retrieve;
						slow.client.balance.retrieve = async () => {
							await balanceGate;
							return retrieve();
						};
						const first = pay(holds, creditId, slow.client);
						await new Promise((resolve) => setTimeout(resolve, 200));
						// The lease lapses; R2 takes over and its own send fails transiently, leaving the attempt in flight.
						await sql`UPDATE affiliate_credit_payment SET started_at = now() - interval '11 minutes'`;
						const flaky = fakeStripe();
						flaky.client.transfers.create = async () => {
							throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
						};
						expect((await pay(holds, creditId, flaky.client)).ok).toBe(false);

						releaseBalance();
						const late = await first;

						expect(late).toMatchObject({
							ok: false,
							message: expect.stringContaining('took over')
						});
						expect(slow.transfers).toHaveLength(0);
						expect((await sql`SELECT status FROM affiliate_credit_payment`)[0].status).toBe(
							'sending'
						);
					});

					it('a stalled create that lands after the attempt was cancelled is held, blocks the credit, and can be counted as paid', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, release, inCreate } = stallingStripe();
						const first = pay(holds, creditId, stripe.client, { amountMinor: 1000 });
						await inCreate;
						// Meanwhile: account changed, R2 holds it for review, the window passes, the admin cancels.
						await sql`UPDATE payout_account SET stripe_account_id = 'acct_new' WHERE affiliate_id IS NOT NULL`;
						await sql`UPDATE affiliate_credit_payment SET started_at = now() - interval '11 minutes'`;
						expect((await pay(holds, creditId, fakeStripe().client)).ok).toBe(false);
						await sql`UPDATE affiliate_credit_payment SET last_sent_at = now() - interval '11 minutes'`;
						expect(
							(
								await holds.cancelCreditAttempt({
									creditId,
									expectedAttempt: 1,
									actorId: admin,
									client: stripe.client
								})
							).ok
						).toBe(true);

						release();
						const late = await first;

						expect(late).toMatchObject({
							ok: false,
							message: expect.stringContaining('already closed')
						});
						expect(stripe.transfers).toHaveLength(1);
						expect(await unrecordedRows()).toEqual([
							{
								stripe_transfer_id: stripe.transfers[0].id,
								amount: 1000,
								destination: 'acct_2',
								reason: 'credit_transfer_after_close_manual_review',
								status: 'open',
								debt: 0
							}
						]);
						// The item is blocked until an admin decides.
						const blocked = await pay(holds, creditId, fakeStripe().client, { amountMinor: 500 });
						expect(blocked).toMatchObject({
							ok: false,
							message: expect.stringContaining('not recorded')
						});
						const [hold] = await sql`SELECT id FROM affiliate_unrecorded_transfer`;
						expect(
							(
								await holds.countUnrecordedTransferAsPaid({
									holdId: hold.id,
									expectedAmountMinor: 999,
									actorId: admin
								})
							).ok
						).toBe(false);

						const counted = await holds.countUnrecordedTransferAsPaid({
							holdId: hold.id,
							expectedAmountMinor: 1000,
							actorId: admin
						});

						expect(counted).toMatchObject({ ok: true, appliedMinor: 1000, debtMinor: 0 });
						expect(await itemRow()).toMatchObject({ status: 'held', settled: 1000 });
						expect(await balance()).toBe(-500);
						expect(
							await sql`SELECT amount_minor::int AS amount, approved_by FROM payout_transfer WHERE idempotency_key = ${'affiliate-unrecorded:' + stripe.transfers[0].id}`
						).toEqual([{ amount: 1000, approved_by: admin }]);
					});

					it('the unrecorded-transfer check raises a hold once; "Reversed at Stripe" needs a reason and frees the credit', async () => {
						const { holds, creditId } = await setAside();
						const stripe = fakeStripe();
						// A recorded credit payment is not raised; a stray one with our metadata is.
						expect(await pay(holds, creditId, stripe.client, { amountMinor: 500 })).toMatchObject({
							ok: true
						});
						stripe.transfers.push({
							id: 'tr_stray',
							amount: 700,
							destination: 'acct_2',
							source_transaction: 'ch_51',
							metadata: { credit_id: creditId, credit_attempt: '9', source_charge: 'ch_51' }
						});

						expect(await holds.findUnrecordedTransfers(stripe.client)).toMatchObject({
							ok: true,
							raised: 1
						});
						expect(await holds.findUnrecordedTransfers(stripe.client)).toMatchObject({
							ok: true,
							raised: 0
						});
						expect((await unrecordedRows()).map((row) => row.stripe_transfer_id)).toEqual([
							'tr_stray'
						]);
						const [hold] = await sql`SELECT id FROM affiliate_unrecorded_transfer`;
						const reverse = (reason: string) =>
							holds.markUnrecordedTransferReversed({
								holdId: hold.id,
								expectedAmountMinor: 700,
								reason,
								actorId: admin
							});
						expect((await reverse(' ')).ok).toBe(false);

						expect((await reverse('reversed in the dashboard')).ok).toBe(true);

						expect(
							await sql`SELECT status, resolved_by, resolved_reason FROM affiliate_unrecorded_transfer`
						).toEqual([
							{
								status: 'reversed',
								resolved_by: admin,
								resolved_reason: 'reversed in the dashboard'
							}
						]);
						expect(await itemRow()).toMatchObject({ settled: 500 });
						expect(
							await pay(holds, creditId, stripe.client, {
								amountMinor: 1000,
								expectedRemainingMinor: 1000
							})
						).toMatchObject({ ok: true, paidMinor: 1000 });
					});

					it('counting a transfer larger than what is owed records the excess as debt netted from later batches', async () => {
						const { holds, creditId } = await setAside();
						const stripe = fakeStripe();
						stripe.transfers.push({
							id: 'tr_big',
							amount: 2000,
							destination: 'acct_2',
							source_transaction: 'ch_51',
							metadata: { credit_id: creditId, credit_attempt: '9', source_charge: 'ch_51' }
						});
						await holds.findUnrecordedTransfers(stripe.client);
						const [hold] = await sql`SELECT id FROM affiliate_unrecorded_transfer`;

						const counted = await holds.countUnrecordedTransferAsPaid({
							holdId: hold.id,
							expectedAmountMinor: 2000,
							actorId: admin
						});

						expect(counted).toMatchObject({ ok: true, appliedMinor: 1500, debtMinor: 500 });
						expect(await itemRow()).toMatchObject({ status: 'paid', settled: 1500 });
						// The affiliate now owes $5 back: the next batch nets it.
						expect(await balance()).toBe(500);
						await commissionOf(2, 800, true);
						await jobs.runAffiliateBatch(holdEnv, stripe.client);
						expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([2000, 300]);
					});

					it('a resumed payment re-checks under lock: after a clawback it is not sent and the item is freed', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1500);
						restore();
						await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
							VALUES ('rvk2', 'k0', 'reversed', -1000, 'usd', 'commission:k0:reversal:refund:ch_y', 'refund')`;

						const resumed = await pay(holds, creditId, stripe.client);

						expect(resumed).toMatchObject({ ok: false, message: expect.stringContaining('$5.00') });
						expect(stripe.transfers).toHaveLength(0);
						const [attempt] =
							await sql`SELECT status, failure_reason FROM affiliate_credit_payment`;
						expect(attempt.status).toBe('failed');
						expect(attempt.failure_reason).toMatch(/^resume_check_failed;over_owed/);
						expect(await pay(holds, creditId, stripe.client, { amountMinor: 500 })).toMatchObject({
							ok: true,
							paidMinor: 500
						});
					});

					it('a resumed payment whose order was fully refunded since the claim is not sent', async () => {
						const { holds, creditId } = await setAside();
						const { stripe, restore } = await leaveInFlight(holds, creditId, 1000);
						restore();
						await sql`UPDATE "order" SET status = 'refunded' WHERE stripe_charge_id = 'ch_51'`;

						const resumed = await pay(holds, creditId, stripe.client);

						expect(resumed).toMatchObject({
							ok: false,
							message: expect.stringContaining('can no longer fund')
						});
						expect(stripe.transfers).toHaveLength(0);
						expect(
							(await sql`SELECT failure_reason FROM affiliate_credit_payment`)[0].failure_reason
						).toBe('resume_check_failed;order_not_eligible');
					});

					/** One shared fake Stripe for several senders: per-charge behaviour, and a leg that waits until released. */
					function legStripe(
						options: {
							stallCharge?: string;
							stallCalls?: number;
							refuse?: string[];
							transient?: string[];
						} = {}
					) {
						const stripe = fakeStripe();
						const create = stripe.client.transfers.create;
						let release!: () => void;
						const released = new Promise<void>((resolve) => (release = resolve));
						let entered!: () => void;
						const inStall = new Promise<void>((resolve) => (entered = resolve));
						let stallsLeft = options.stallCalls ?? 1;
						const keys: string[] = [];
						stripe.client.transfers.create = async (params, callOptions) => {
							keys.push(callOptions?.idempotencyKey ?? '');
							const charge = params.source_transaction ?? '';
							if (charge === options.stallCharge && stallsLeft > 0) {
								stallsLeft -= 1;
								entered();
								await released;
							} else if (options.refuse?.includes(charge)) {
								throw Object.assign(new Error('amount exceeds the charge'), {
									type: 'StripeInvalidRequestError',
									statusCode: 400,
									code: 'amount_too_large'
								});
							} else if (options.transient?.includes(charge)) {
								throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
							}
							return create(params, callOptions);
						};
						return { stripe, release, inStall, keys };
					}
					const batchRow = async () =>
						(
							await sql`SELECT id, status, send_lease_token AS token, send_amount_minor::int AS send FROM affiliate_payout_batch`
						)[0];
					const lapseLease = () =>
						sql`UPDATE affiliate_payout_batch SET send_started_at = now() - interval '11 minutes'`;
					const lapseSendWindow = () =>
						sql`UPDATE affiliate_payout_batch SET send_last_sent_at = now() - interval '11 minutes'`;

					it('the stalled-sender race: the takeover is refused on a leg, settle waits out the window, and the stalled sender creates nothing', async () => {
						const holds = await import('./payoutHolds');
						vi.spyOn(console, 'error').mockImplementation(() => {});
						await seedCommission(3); // $5 on ch_1, ch_2, ch_3: one $15 batch, three legs
						const { stripe, release, inStall } = legStripe({
							stallCharge: 'ch_1',
							refuse: ['ch_2']
						});

						// R1 claims and stalls inside leg A.
						const r1 = jobs.runAffiliateBatch(holdEnv, stripe.client);
						await inStall;
						const firstToken = (await batchRow()).token;
						// R2 takes the batch over after the lease, sends A (same key) and is refused on B: hold raised.
						await lapseLease();
						await jobs.runAffiliateBatch(holdEnv, stripe.client);
						expect((await batchRow()).token).not.toBe(firstToken);
						expect(stripe.transfers.map((transfer) => transfer.source_transaction)).toEqual([
							'ch_1'
						]);
						const batch = await batchRow();

						// Inside the window after R2's last send, settle is refused and says how long to wait.
						const settle = (expectedAmountMinor: number) =>
							holds.settleBatchOutsideStripe({
								batchId: batch.id,
								expectedAmountMinor,
								reason: 'paid by bank transfer',
								actorId: admin,
								client: stripe.client
							});
						expect(await settle(1000)).toMatchObject({
							ok: false,
							message: expect.stringMatching(/Try again in (9|10) minutes/)
						});

						await lapseSendWindow();
						expect(await settle(1000)).toMatchObject({
							ok: true,
							unsentMinor: 1000,
							stripeMinor: 500
						});

						// R1 wakes: its stalled create replays leg A under the same key, then it stops (token lost).
						release();
						await r1;

						expect(stripe.transfers.map((transfer) => transfer.source_transaction)).toEqual([
							'ch_1'
						]);
						const [{ outside }] =
							await sql`SELECT COALESCE(SUM(amount_minor), 0)::int AS outside FROM payout_transfer WHERE channel = 'outside_stripe'`;
						const atStripe = stripe.transfers.reduce((sum, transfer) => sum + transfer.amount, 0);
						expect(atStripe + outside).toBe(1500);
						expect((await batchRow()).status).toBe('paid');
						expect(await sql`SELECT 1 FROM affiliate_unrecorded_transfer`).toHaveLength(0);
					});

					it('a sender that created a leg after the batch was closed holds that leg for an admin, never records or drops it', async () => {
						const holds = await import('./payoutHolds');
						vi.spyOn(console, 'error').mockImplementation(() => {});
						await seedCommission(2); // legs on ch_1 and ch_2
						const { stripe, release, inStall } = legStripe({ stallCharge: 'ch_2' });
						// R1 creates leg A, passes the gate for B and stalls inside its create (past every check).
						const r1 = jobs.runAffiliateBatch(holdEnv, stripe.client);
						await inStall;
						expect(stripe.transfers.map((transfer) => transfer.source_transaction)).toEqual([
							'ch_1'
						]);
						// R2 takes over and is refused on B (hold); the admin settles after the window.
						await lapseLease();
						const r2 = legStripe({ refuse: ['ch_2'] });
						r2.stripe.transfers.push(...stripe.transfers);
						await jobs.runAffiliateBatch(holdEnv, r2.stripe.client);
						await lapseSendWindow();
						expect(
							await holds.settleBatchOutsideStripe({
								batchId: (await batchRow()).id,
								expectedAmountMinor: 500,
								reason: 'paid by bank transfer',
								actorId: admin,
								client: stripe.client
							})
						).toMatchObject({ ok: true, unsentMinor: 500 });

						// R1's create lands after the batch was closed.
						release();
						await r1;

						const createdB = stripe.transfers.find(
							(transfer) => transfer.source_transaction === 'ch_2'
						)!;
						expect(
							await sql`SELECT stripe_transfer_id, amount_minor::int AS amount, reason, status FROM affiliate_unrecorded_transfer`
						).toEqual([
							{
								stripe_transfer_id: createdB.id,
								amount: 500,
								reason: 'batch_transfer_unrecordable_manual_review',
								status: 'open'
							}
						]);
						expect((await batchRow()).status).toBe('paid');
						expect(
							await sql`SELECT 1 FROM payout_transfer WHERE stripe_transfer_id = ${createdB.id}`
						).toHaveLength(0);
					});

					it('a hold raised mid-run stops the sender before its next leg; the leg it sent is recorded', async () => {
						await seedCommission(2);
						const stripe = fakeStripe();
						const create = stripe.client.transfers.create;
						stripe.client.transfers.create = async (params, options) => {
							if (params.source_transaction === 'ch_1') {
								// An admin-side hold lands while leg A is being sent.
								const [batch] = await sql`SELECT id FROM affiliate_payout_batch`;
								await sql`INSERT INTO payout_transfer (id, kind, batch_id, amount_minor, currency, status, failure_reason, idempotency_key)
									VALUES ('hold-mid', 'affiliate', ${batch.id}, 1000, 'usd', 'failed', 'destination_changed_manual_review', ${'affiliate-batch:' + batch.id + ':review'})`;
							}
							return create(params, options);
						};

						await jobs.runAffiliateBatch(holdEnv, null); // built and approved, not sent
						const batchId = (await batchRow()).id as string;

						const outcome = await jobs.payApprovedAffiliateBatch(
							stripe.client,
							batchId,
							new Date(),
							holdEnv
						);

						expect(outcome).toBe('manual_review');

						expect(stripe.transfers.map((transfer) => transfer.source_transaction)).toEqual([
							'ch_1'
						]);
						expect(
							await sql`SELECT source_transaction, status FROM payout_transfer WHERE kind = 'affiliate' AND status = 'succeeded'`
						).toEqual([{ source_transaction: 'ch_1', status: 'succeeded' }]);
						expect((await batchRow()).status).toBe('sending');
					});

					it('a takeover after ten minutes resumes and never re-sends a leg Stripe already holds', async () => {
						vi.spyOn(console, 'error').mockImplementation(() => {});
						await seedCommission(2);
						const first = legStripe({ transient: ['ch_2'] });
						await jobs.runAffiliateBatch(holdEnv, first.stripe.client);
						expect(first.stripe.transfers.map((transfer) => transfer.source_transaction)).toEqual([
							'ch_1'
						]);
						const working = fakeStripe({ honorIdempotency: false });
						working.transfers.push(...first.stripe.transfers);

						// Inside the lease nothing happens.
						await jobs.runAffiliateBatch(holdEnv, working.client);
						expect(working.transfers).toHaveLength(1);

						await lapseLease();
						await jobs.runAffiliateBatch(holdEnv, working.client);

						expect(working.transfers.map((transfer) => transfer.source_transaction)).toEqual([
							'ch_1',
							'ch_2'
						]);
						expect((await batchRow()).status).toBe('paid');
						expect(
							await sql`SELECT source_transaction FROM payout_transfer WHERE kind = 'affiliate' AND status = 'succeeded' ORDER BY source_transaction`
						).toEqual([{ source_transaction: 'ch_1' }, { source_transaction: 'ch_2' }]);
					});

					it('settle re-lists when the batch keeps changing under it, and refuses cleanly after three rounds', async () => {
						const holds = await import('./payoutHolds');
						vi.spyOn(console, 'error').mockImplementation(() => {});
						await seedCommission(1);
						const { stripe } = legStripe({ refuse: ['ch_1'] });
						await jobs.runAffiliateBatch(holdEnv, stripe.client);
						await lapseSendWindow();
						// Every listing is followed by a sender taking the lease: the fingerprint never matches.
						const list = stripe.client.transfers.list;
						let listings = 0;
						stripe.client.transfers.list = async (params) => {
							listings += 1;
							await sql`UPDATE affiliate_payout_batch SET send_lease_token = ${'moved-' + listings}`;
							return list(params);
						};

						const result = await holds.settleBatchOutsideStripe({
							batchId: (await batchRow()).id,
							expectedAmountMinor: 500,
							reason: 'paid by bank transfer',
							actorId: admin,
							client: stripe.client
						});

						expect(result).toMatchObject({
							ok: false,
							message: expect.stringContaining('changed while Stripe was being checked')
						});
						expect(listings).toBe(3);
						expect((await batchRow()).status).toBe('sending');
						expect(
							await sql`SELECT 1 FROM payout_transfer WHERE channel = 'outside_stripe'`
						).toHaveLength(0);
					});

					it('settling outside Stripe records the leg Stripe already sent, then settles only the confirmed remainder', async () => {
						const holds = await import('./payoutHolds');
						await seedCommission(2); // $5 on ch_1 and $5 on ch_2: one $10 batch, two legs
						const stripe = fakeStripe();
						const create = stripe.client.transfers.create;
						// Leg 1 reaches Stripe; leg 2 is refused, so the run holds the batch before recording leg 1.
						stripe.client.transfers.create = async (params, options) => {
							if (params.source_transaction === 'ch_1') return create(params, options);
							throw Object.assign(new Error('amount exceeds the charge'), {
								type: 'StripeInvalidRequestError',
								statusCode: 400,
								code: 'amount_too_large'
							});
						};
						vi.spyOn(console, 'error').mockImplementation(() => {});
						await jobs.runAffiliateBatch(holdEnv, stripe.client);
						const [batch] = await sql`SELECT id, status FROM affiliate_payout_batch`;
						expect(batch.status).toBe('sending');
						expect(stripe.transfers).toHaveLength(1);
						// The ten-minute window after the run's last leg send has passed.
						await sql`UPDATE affiliate_payout_batch SET send_last_sent_at = now() - interval '11 minutes'`;
						const settle = (expectedAmountMinor: number) =>
							holds.settleBatchOutsideStripe({
								batchId: batch.id,
								expectedAmountMinor,
								reason: 'paid by bank transfer',
								actorId: admin,
								client: stripe.client
							});

						const wrong = await settle(1000);

						expect(wrong).toMatchObject({ ok: false, message: expect.stringContaining('$5.00') });
						const stripeLegs = () =>
							sql`SELECT source_transaction, amount_minor::int AS amount, stripe_transfer_id, channel FROM payout_transfer WHERE kind = 'affiliate' AND status = 'succeeded' AND channel = 'stripe'`;
						expect(await stripeLegs()).toEqual([
							{
								source_transaction: 'ch_1',
								amount: 500,
								stripe_transfer_id: stripe.transfers[0].id,
								channel: 'stripe'
							}
						]);

						const done = await settle(500);

						expect(done).toMatchObject({ ok: true, unsentMinor: 500, stripeMinor: 500 });
						expect(
							await sql`SELECT amount_minor::int AS amount, stripe_transfer_id, approved_by FROM payout_transfer WHERE channel = 'outside_stripe'`
						).toEqual([{ amount: 500, stripe_transfer_id: null, approved_by: admin }]);
						expect(stripe.transfers).toHaveLength(1);
						expect((await sql`SELECT status FROM affiliate_payout_batch`)[0].status).toBe('paid');
						expect(
							(
								await sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event WHERE event_type = 'paid'`
							)[0].n
						).toBe(2);
					});

					it('a credit batch already sending when the credit hold was raised is released: credit set aside, commissions sent', async () => {
						const holds = await import('./payoutHolds');
						const { stripe, batchId } = await heldWithCredit();
						// Claimed (credit applied, line fixed) by an earlier run before the hold was raised.
						await sql`UPDATE affiliate_payout_batch SET status = 'sending', credit_applied_minor = 1500, send_amount_minor = 7500,
						send_stripe_account_id = 'acct_2', send_started_at = now() - interval '1 hour' WHERE id = ${batchId}`;
						await sql`INSERT INTO affiliate_payout_batch_line (batch_id, commission_id, sent_minor) VALUES (${batchId}, 'k0', 6000)`;
						expect(
							(
								await holds.retryBatchAfterFix({
									batchId,
									expectedAmountMinor: 7500,
									actorId: admin
								})
							).ok
						).toBe(false);

						const result = await holds.splitCreditFromBatch({
							batchId,
							expectedCreditMinor: 1500,
							actorId: admin,
							client: stripe.client,
							source: holdEnv
						});

						expect(result).toMatchObject({ ok: true, batchStatus: 'sending' });
						expect(
							stripe.transfers.map((transfer) => [transfer.amount, transfer.source_transaction])
						).toEqual([[6000, 'ch_51']]);
						expect(
							(await sql`SELECT status FROM affiliate_payout_batch WHERE id = ${batchId}`)[0].status
						).toBe('paid');
						expect(await itemRow()).toMatchObject({ status: 'held', amount: 1500, settled: 0 });
						expect(await balance()).toBe(-1500);
					});

					it('a credit payment carrying its source batch id is never adopted as that batch payout', async () => {
						await seedCommission(0);
						await owedCredit(2000);
						await commissionOf(0, 60, false);
						const env = { ...batchEnv, AFFILIATE_PAYOUT_MINIMUM_MINOR: '1000' };
						await jobs.runAffiliateBatch(env, null);
						const [batch] = await sql`SELECT id FROM affiliate_payout_batch WHERE id <> 'old'`;
						await sql`UPDATE affiliate_payout_batch SET status = 'sending', send_amount_minor = 2000, credit_applied_minor = 2000,
						send_stripe_account_id = 'acct_2', send_started_at = now() - interval '1 hour' WHERE id = ${batch.id}`;
						const stripe = fakeStripe({ honorIdempotency: false });
						// Worst case: a credit payment that also carries the batch id (the shape before the rename).
						stripe.transfers.push({
							id: 'tr_credit_item',
							amount: 2000,
							destination: 'acct_2',
							source_transaction: 'ch_51',
							metadata: { credit_id: 'credit-1', batch_id: batch.id, source_charge: 'ch_51' }
						});

						await jobs.runAffiliateBatch(env, stripe.client);

						expect(stripe.transfers).toHaveLength(1);
						expect(
							(await sql`SELECT status FROM affiliate_payout_batch WHERE id = ${batch.id}`)[0]
								.status
						).toBe('sending');
						expect(
							await sql`SELECT 1 FROM payout_transfer WHERE stripe_transfer_id = 'tr_credit_item'`
						).toHaveLength(0);
						const [held] =
							await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate' AND status = 'failed'`;
						expect(held.failure_reason).toBe('credit_unbound_manual_review');
					});

					it('refuses another affiliate’s order, an order in another currency, and more than is owed', async () => {
						const { holds, creditId } = await setAside();
						const [affiliate] = await sql`SELECT id FROM affiliate LIMIT 1`;
						await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('u9','other','o@example.com','x')`;
						const [other] =
							await sql`INSERT INTO affiliate (user_id, affiliate_code) VALUES ('u9','OTHER') RETURNING id`;
						const insertCommission = async (
							id: string,
							affiliateId: number,
							orderId: number,
							currency: string
						) => {
							await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
								source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
								tier_code, tier_version, terms_version, disclosure_version)
								VALUES (${id}, ${affiliateId}, 1, ${orderId}, ${'d' + id}, ${'w' + id}, ${'r' + id}, ${currency}, 100, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
						};
						await insertCommission('x-other', other.id, await orderIdFor(80), 'usd');
						await insertCommission('x-eur', affiliate.id, await orderIdFor(81), 'eur');
						const stripe = fakeStripe();

						for (const over of [
							{ orderId: await orderIdFor(80) },
							{ orderId: await orderIdFor(81) },
							{ amountMinor: 1600 },
							{ expectedRemainingMinor: 1400 }
						]) {
							expect((await pay(holds, creditId, stripe.client, over)).ok).toBe(false);
						}
						expect(stripe.transfers).toHaveLength(0);
						expect(await itemRow()).toMatchObject({ status: 'held', settled: 0 });
					});

					it('a definitive Stripe refusal records nothing as paid and leaves the credit held with the refusal shown', async () => {
						const { holds, creditId } = await setAside();
						const stripe = fakeStripe();
						stripe.client.transfers.create = async () => {
							throw Object.assign(new Error('amount exceeds the charge'), {
								type: 'StripeInvalidRequestError',
								statusCode: 400,
								code: 'amount_too_large'
							});
						};
						vi.spyOn(console, 'error').mockImplementation(() => {});

						const result = await pay(holds, creditId, stripe.client);

						expect(result.ok).toBe(false);
						expect(await itemRow()).toMatchObject({ status: 'held', settled: 0 });
						expect((await itemRow()).hold_note).toContain('amount_too_large');
						expect(
							await sql`SELECT 1 FROM payout_transfer WHERE idempotency_key LIKE 'affiliate-credit:%'`
						).toHaveLength(0);
						expect(
							await sql`SELECT attempt, status FROM affiliate_credit_payment ORDER BY attempt`
						).toEqual([{ attempt: 1, status: 'failed' }]);

						// The refusal freed the item: the next payment is a new attempt under a new key.
						const working = fakeStripe();
						const keys: string[] = [];
						const create = working.client.transfers.create;
						working.client.transfers.create = async (params, options) => {
							keys.push(options?.idempotencyKey ?? '');
							return create(params, options);
						};
						expect(await pay(holds, creditId, working.client)).toMatchObject({ ok: true });
						expect(keys).toEqual([`affiliate-credit:${creditId}:2:v2`]);
					});

					it('writing it off needs a reason, records who and why, and clears what is owed', async () => {
						const { holds, creditId } = await setAside();

						expect(
							(
								await holds.writeOffCredit({
									creditId,
									expectedRemainingMinor: 1500,
									reason: ' ',
									actorId: admin
								})
							).ok
						).toBe(false);
						expect(await balance()).toBe(-1500);

						const done = await holds.writeOffCredit({
							creditId,
							expectedRemainingMinor: 1500,
							reason: 'goodwill waived by owner',
							actorId: admin
						});

						expect(done.ok).toBe(true);
						expect(await itemRow()).toMatchObject({
							status: 'written_off',
							// Waived, not sent: written off is kept apart from what was paid.
							settled: 0,
							written_off: 1500,
							closed_by: admin,
							closed_reason: 'goodwill waived by owner'
						});
						expect(await balance()).toBe(0);
						expect(
							(
								await holds.writeOffCredit({
									creditId,
									expectedRemainingMinor: 1500,
									reason: 'again',
									actorId: admin
								})
							).ok
						).toBe(false);
					});
				});

				describe('a refused leg', () => {
					async function refusedBatch() {
						await seedCommission(1);
						const refusing = fakeStripe();
						refusing.client.transfers.create = async () => {
							throw Object.assign(new Error('amount exceeds the charge'), {
								type: 'StripeInvalidRequestError',
								statusCode: 400,
								code: 'amount_too_large'
							});
						};
						vi.spyOn(console, 'error').mockImplementation(() => {});
						await jobs.runAffiliateBatch(holdEnv, refusing.client);
						const [batch] = await sql`SELECT id FROM affiliate_payout_batch`;
						await sql`UPDATE affiliate_payout_batch SET send_started_at = now() - interval '1 hour', send_last_sent_at = now() - interval '1 hour'`;
						return batch.id as string;
					}

					it('"Retry after fix" releases the hold and the leg is sent again under a fresh key', async () => {
						const holds = await import('./payoutHolds');
						const batchId = await refusedBatch();
						const keys: string[] = [];
						const working = fakeStripe();
						const create = working.client.transfers.create;
						working.client.transfers.create = async (params, options) => {
							keys.push(options?.idempotencyKey ?? '');
							return create(params, options);
						};

						// Held: a sweep sends nothing.
						await jobs.runAffiliateBatch(holdEnv, working.client);
						expect(working.transfers).toHaveLength(0);

						const released = await holds.retryBatchAfterFix({
							batchId,
							expectedAmountMinor: 500,
							actorId: admin
						});
						expect(released.ok).toBe(true);
						await jobs.runAffiliateBatch(holdEnv, working.client);

						expect(working.transfers.map((transfer) => transfer.amount)).toEqual([500]);
						expect(keys).toEqual([`affiliate-batch:${batchId}:ch_1:r1:v2`]);
						expect((await sql`SELECT status FROM affiliate_payout_batch`)[0].status).toBe('paid');
						expect(
							(
								await holds.retryBatchAfterFix({
									batchId,
									expectedAmountMinor: 500,
									actorId: admin
								})
							).ok
						).toBe(false);
					});

					it('a later hold reason cannot unlock it: the refused leg is not attempted again', async () => {
						const batchId = await refusedBatch();
						// The affiliate switches payout account and switches back: the destination hold would have replaced the refusal.
						await sql`UPDATE payout_account SET stripe_account_id = 'acct_other' WHERE affiliate_id IS NOT NULL`;
						const working = fakeStripe();
						await jobs.runAffiliateBatch(holdEnv, working.client);
						await sql`UPDATE payout_account SET stripe_account_id = 'acct_2' WHERE affiliate_id IS NOT NULL`;
						await jobs.runAffiliateBatch(holdEnv, working.client);

						expect(working.transfers).toHaveLength(0);
						const [hold] =
							await sql`SELECT status FROM payout_transfer WHERE idempotency_key = ${'affiliate-batch:' + batchId + ':review'}`;
						expect(hold.status).toBe('failed');
					});

					it('"Mark settled outside Stripe" needs a reason, pays the commissions and closes the batch', async () => {
						const holds = await import('./payoutHolds');
						const batchId = await refusedBatch();
						const stripe = fakeStripe();

						expect(
							(
								await holds.settleBatchOutsideStripe({
									batchId,
									expectedAmountMinor: 500,
									reason: '',
									actorId: admin,
									client: stripe.client
								})
							).ok
						).toBe(false);
						// Without Stripe the legs already sent cannot be checked, so nothing is settled.
						expect(
							(
								await holds.settleBatchOutsideStripe({
									batchId,
									expectedAmountMinor: 500,
									reason: 'paid by bank transfer',
									actorId: admin,
									client: null
								})
							).ok
						).toBe(false);
						const done = await holds.settleBatchOutsideStripe({
							batchId,
							expectedAmountMinor: 500,
							reason: 'paid by bank transfer',
							actorId: admin,
							client: stripe.client
						});

						expect(done.ok).toBe(true);
						expect((await sql`SELECT status FROM affiliate_payout_batch`)[0].status).toBe('paid');
						expect(
							(
								await sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event WHERE event_type = 'paid'`
							)[0].n
						).toBe(1);
						const [hold] =
							await sql`SELECT status, approved_by, failure_reason FROM payout_transfer WHERE idempotency_key = ${'affiliate-batch:' + batchId + ':review'}`;
						expect(hold).toMatchObject({ status: 'skipped', approved_by: admin });
						expect(hold.failure_reason).toContain('paid by bank transfer');
					});
				});

				it('a batch that planned no credit and then has some is blocked as credit_changed and needs approving again', async () => {
					await seedCommission(1);
					const stripe = fakeStripe();
					await jobs.runAffiliateBatch(
						{ ...batchEnv, AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR: '0' },
						null
					);
					const [waiting] = await sql`SELECT id FROM affiliate_payout_batch`;
					await owedCredit(700); // a dispute is won after the batch was prepared

					await jobs.approveAffiliateBatch(waiting.id, batchEnv, stripe.client, new Date(), admin);

					expect(stripe.transfers).toHaveLength(0);
					const [back] =
						await sql`SELECT status, blocked_reason, credit_planned_minor::int AS credit FROM affiliate_payout_batch WHERE id = ${waiting.id}`;
					expect(back).toEqual({
						status: 'pending_approval',
						blocked_reason: 'credit_changed',
						credit: 700
					});
				});
			});
		});

		describe('F: float against the Stripe available balance', () => {
			const floatEnv = { ...batchEnv, AFFILIATE_PAYOUT_FLOAT_MINOR: '1000' };
			const batchStatus = async () =>
				(await sql`SELECT status FROM affiliate_payout_batch`).map((row) => row.status);

			it('does not send, and creates no claim, when the available balance minus the batch would drop below the float', async () => {
				await seedCommission(2); // one batch of 1000
				const stripe = fakeStripe({ availableMinor: 1999 });

				await jobs.runAffiliateBatch(floatEnv, stripe.client);

				expect(stripe.transfers).toHaveLength(0);
				expect(await batchStatus()).toEqual(['approved']);
				const [blocked] =
					await sql`SELECT blocked_reason, blocked_at IS NOT NULL AS stamped FROM affiliate_payout_batch`;
				expect(blocked).toEqual({ blocked_reason: 'float', stamped: true });
				const claims = await sql`SELECT 1 FROM affiliate_payout_batch_line`;
				expect(claims).toHaveLength(0);
				expect(await sql`SELECT 1 FROM payout_transfer WHERE kind = 'affiliate'`).toHaveLength(0);

				// Balance is topped up: the same batch goes out on the next run (exactly at the float is enough).
				const topped = fakeStripe({ availableMinor: 2000 });
				await jobs.runAffiliateBatch(floatEnv, topped.client);
				expect(topped.transfers.map((transfer) => transfer.amount)).toEqual([500, 500]);
				expect(await batchStatus()).toEqual(['paid']);
				const [cleared] = await sql`SELECT blocked_reason FROM affiliate_payout_batch`;
				expect(cleared.blocked_reason).toBeNull();
			});

			it('fails closed when the balance cannot be read', async () => {
				await seedCommission(2);
				const stripe = fakeStripe({ availableMinor: 'unreadable' });

				await jobs.runAffiliateBatch(floatEnv, stripe.client);

				expect(stripe.transfers).toHaveLength(0);
				expect(await batchStatus()).toEqual(['approved']);
			});
		});

		describe('G: approval threshold and minimum', () => {
			it('a threshold of 0 sends nothing until a person approves, however small the batch', async () => {
				await seedCommission(2);
				const stripe = fakeStripe();
				const zeroEnv = { ...batchEnv, AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR: '0' };

				await jobs.runAffiliateBatch(zeroEnv, stripe.client);
				expect(stripe.transfers).toHaveLength(0);
				const [waiting] = await sql`SELECT id, status FROM affiliate_payout_batch`;
				expect(waiting.status).toBe('pending_approval');

				const approved = await jobs.approveAffiliateBatch(waiting.id, zeroEnv, stripe.client);
				expect(approved).toEqual({ paid: true, reason: 'paid' });
				expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([500, 500]);
			});

			it('a balance under the minimum rolls forward and goes out once it reaches it', async () => {
				const minimumEnv = {
					...batchEnv,
					AFFILIATE_PAYOUT_MINIMUM_MINOR: '5000',
					AFFILIATE_BATCH_APPROVAL_THRESHOLD_MINOR: '0'
				};
				await seedCommission(9); // 4500
				await jobs.runAffiliateBatch(minimumEnv, null);
				expect(await sql`SELECT 1 FROM affiliate_payout_batch`).toHaveLength(0);
				expect(
					await sql`SELECT 1 FROM affiliate_commission_ledger_event WHERE event_type = 'payable'`
				).toHaveLength(0);

				await addApprovedCommission(9); // 5000
				await jobs.runAffiliateBatch(minimumEnv, null);
				const batches =
					await sql`SELECT total_minor::int AS total, status FROM affiliate_payout_batch`;
				expect(batches).toEqual([{ total: 5000, status: 'pending_approval' }]);
			});
		});

		it('a crash between two bound legs resumes by sending only the leg Stripe does not hold', async () => {
			await seedCommission(2);
			const stripe = fakeStripe({ honorIdempotency: false });
			await jobs.runAffiliateBatch(batchEnv, null);
			const [batch] = await sql`SELECT id FROM affiliate_payout_batch`;
			await sql`UPDATE affiliate_payout_batch SET status = 'sending', send_amount_minor = 1000,
				send_stripe_account_id = 'acct_2', send_started_at = now() - interval '1 hour'`;
			// The claim fixed one line per commission before any money moved.
			await sql`INSERT INTO affiliate_payout_batch_line (batch_id, commission_id, sent_minor)
				VALUES (${batch.id}, 'c0', 500), (${batch.id}, 'c1', 500)`;
			// Crash state: the ch_1 leg reached Stripe, the ch_2 leg never did, nothing recorded locally.
			stripe.transfers.push({
				id: 'tr_leg1',
				amount: 500,
				destination: 'acct_2',
				source_transaction: 'ch_1',
				metadata: { batch_id: batch.id, source_charge: 'ch_1' }
			});

			await jobs.runAffiliateBatch(batchEnv, stripe.client);

			expect(stripe.transfers.map((transfer) => transfer.source_transaction)).toEqual([
				'ch_1',
				'ch_2'
			]);
			const rows =
				await sql`SELECT source_transaction, stripe_transfer_id FROM payout_transfer WHERE kind = 'affiliate' ORDER BY source_transaction`;
			expect(rows.map((row) => row.stripe_transfer_id)).toEqual(['tr_leg1', 'tr_2']);
			expect((await sql`SELECT status FROM affiliate_payout_batch`)[0].status).toBe('paid');
		});

		it('a leg Stripe definitively refuses holds the batch for a person and is not retried', async () => {
			await seedCommission(1);
			const refusing = fakeStripe();
			let attempts = 0;
			refusing.client.transfers.create = async () => {
				attempts += 1;
				throw Object.assign(new Error('amount exceeds the charge'), {
					type: 'StripeInvalidRequestError',
					statusCode: 400,
					code: 'amount_too_large'
				});
			};
			vi.spyOn(console, 'error').mockImplementation(() => {});

			await jobs.runAffiliateBatch(batchEnv, refusing.client);
			await sql`UPDATE affiliate_payout_batch SET send_started_at = now() - interval '1 hour'`;
			await jobs.runAffiliateBatch(batchEnv, refusing.client);

			expect(attempts).toBe(1);
			const [held] =
				await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate' AND status = 'failed'`;
			expect(held.failure_reason).toBe('transfer_refused_manual_review');
		});

		it('a pending row under the pre-leg key is superseded when the legs are written', async () => {
			await seedCommission(1);
			await jobs.runAffiliateBatch(batchEnv, null);
			const [batch] = await sql`SELECT id FROM affiliate_payout_batch`;
			await sql`INSERT INTO payout_transfer (id, kind, batch_id, amount_minor, currency, status, failure_reason, idempotency_key)
				VALUES ('pt-old', 'affiliate', ${batch.id}, 500, 'usd', 'pending', 'transfer_failed;x', ${'affiliate-batch:' + batch.id})`;

			await jobs.runAffiliateBatch(batchEnv, fakeStripe().client);

			const [old] =
				await sql`SELECT status, failure_reason FROM payout_transfer WHERE id = 'pt-old'`;
			expect(old).toEqual({ status: 'skipped', failure_reason: 'superseded_by_legs' });
		});

		it('a commission whose order has no recorded charge cannot be bound: the batch is held for a person and nothing is sent', async () => {
			await seedCommission(1);
			await sql`UPDATE "order" SET stripe_charge_id = NULL`;
			const stripe = fakeStripe();

			await jobs.runAffiliateBatch(batchEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(0);
			const [held] = await sql`SELECT failure_reason FROM payout_transfer WHERE kind = 'affiliate'`;
			expect(held.failure_reason).toBe('funding_charge_missing_manual_review');
		});

		it('a transfer sent before bound transfers existed is adopted, never repeated', async () => {
			await seedCommission(1);
			const stripe = fakeStripe({ honorIdempotency: false });
			await jobs.runAffiliateBatch(batchEnv, null);
			const [batch] = await sql`SELECT id FROM affiliate_payout_batch`;
			// Crash state: claimed (sending, amount fixed), transfer exists at Stripe, nothing recorded locally.
			await sql`UPDATE affiliate_payout_batch SET status = 'sending', send_amount_minor = 500,
				send_stripe_account_id = 'acct_2', send_started_at = now() - interval '1 hour'`;
			stripe.transfers.push({
				id: 'tr_crashed',
				amount: 500,
				destination: 'acct_2',
				transfer_group: `affiliate-batch:${batch.id}`,
				metadata: { batch_id: batch.id }
			});

			await jobs.runAffiliateBatch(batchEnv, stripe.client);

			expect(stripe.transfers).toHaveLength(1);
			const [done] = await sql`SELECT status FROM affiliate_payout_batch`;
			expect(done.status).toBe('paid');
			const [recorded] =
				await sql`SELECT stripe_transfer_id FROM payout_transfer WHERE kind = 'affiliate'`;
			expect(recorded.stripe_transfer_id).toBe('tr_crashed');
		});
	});

	describe('seller transfers need an approved total and a float', () => {
		beforeEach(() => vi.resetModules());
		const approvedEnv = { ...releasedEnv, AFFILIATE_PAYOUT_FLOAT_MINOR: '1000' };

		it('sends nothing when the approved total is not the current total', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe();
			const result = await jobs.approveSellerTransfers(approvedEnv, stripe.client, {
				approvedBy: 'admin-1',
				expectedByCurrency: { usd: 9199 }
			});
			expect(result).toMatchObject({ skipped: true, reason: 'needs_approval' });
			expect(stripe.transfers).toHaveLength(0);
			expect(await transferRows()).toHaveLength(0);
		});

		it('sends nothing when paying would take the Stripe available balance below the float', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe({ availableMinor: 9200 + 999 });
			const result = await jobs.approveSellerTransfers(approvedEnv, stripe.client, {
				approvedBy: 'admin-1',
				expectedByCurrency: { usd: 9200 }
			});
			expect(result).toMatchObject({ skipped: true, reason: 'float_blocked' });
			expect(stripe.transfers).toHaveLength(0);
			expect(await transferRows()).toHaveLength(0);
		});

		it('an approved total within the float is sent once and the approver is recorded', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const stripe = fakeStripe({ availableMinor: 9200 + 1000 });
			const result = await jobs.approveSellerTransfers(approvedEnv, stripe.client, {
				approvedBy: 'admin-1',
				expectedByCurrency: { usd: 9200 }
			});
			expect(result).toMatchObject({ skipped: false, transferred: 1 });
			expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([9200]);
			const [row] =
				await sql`SELECT status, approved_by, approved_at IS NOT NULL AS stamped FROM payout_transfer WHERE earning_id = 'e1'`;
			expect(row).toEqual({ status: 'succeeded', approved_by: 'admin-1', stamped: true });
		});
	});

	describe('debt older than the absorb window is written off', () => {
		beforeEach(() => vi.resetModules());
		const day = 24 * 60 * 60 * 1000;
		const at = (daysAgo: number) => new Date(Date.now() - daysAgo * day).toISOString();
		const book = (id: string, type: string, reason: string, minor: number, when: string) =>
			sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference, reason_code, created_at)
				VALUES (${id}, 'e1', ${type}, ${minor}, 'usd', ${'seller-earning:e1:' + id}, ${reason}, ${when}::timestamptz)`;
		const owe = (id: string, minor: number, daysAgo: number) =>
			book(id, 'debt', 'dispute_fee', minor, at(daysAgo));
		const owed = async () => {
			const ledger = await import('./sellerLedgerBalance');
			const [seller] = await sql`SELECT seller_id FROM seller_earning WHERE id = 'e1'`;
			return ledger.sellerNettableDebtMinor(
				(await import('$lib/server/db')).db,
				seller.seller_id,
				'usd'
			);
		};
		/** What the admin does: look at the total, confirm exactly that. */
		const writeOff = async (env: Record<string, string>, now = new Date(), admin = 'admin-1') => {
			const shown = await jobs.previewSellerDebtAbsorption(env, now);
			return jobs.absorbOldSellerDebt(
				env,
				{ approvedBy: admin, expectedTotalMinor: shown.absorbedMinor },
				now
			);
		};
		const paidSeller = (options: { netMinor?: number } = {}) =>
			resetAndSeedSeller({ transferGroup: 'draft-1', ...options }).then(
				() => sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, stripe_transfer_id)
				VALUES ('pt1','seller','e1','acct_1',9200,'usd','succeeded','seller-transfer:e1','tr_1')`
			);

		it('writes off only the old debt, returns the old part to zero, records the admin, and is idempotent', async () => {
			await paidSeller();
			await owe('old', 1500, 200);
			await owe('recent', 700, 10);
			expect(await owed()).toBe(2200);

			expect(await writeOff({})).toMatchObject({ absorbedMinor: 1500, sellers: 1 });
			expect(await owed()).toBe(700);
			expect(await writeOff({})).toMatchObject({ absorbedMinor: 0, sellers: 0 });
			expect(await owed()).toBe(700);
			const written =
				await sql`SELECT amount_delta_minor::int AS amount, reason_code, causation_reference FROM seller_earning_event WHERE reason_code = 'debt_absorbed'`;
			expect(written).toEqual([
				{ amount: -1500, reason_code: 'debt_absorbed', causation_reference: 'admin:admin-1' }
			]);

			// The window is configurable: at 5 days the recent debt is old too.
			expect(await writeOff({ PAYOUT_SELLER_DEBT_ABSORB_DAYS: '5' })).toMatchObject({
				absorbedMinor: 700
			});
			expect(await owed()).toBe(0);
		});

		it('writes nothing unless the admin confirms the total that is owed to be written off', async () => {
			await paidSeller();
			await owe('old', 1500, 200);
			const refused = await jobs.absorbOldSellerDebt(
				{},
				{ approvedBy: 'admin-1', expectedTotalMinor: 1499 }
			);
			expect(refused).toMatchObject({ absorbedMinor: 0, reason: 'needs_approval' });
			expect(await owed()).toBe(1500);
		});

		it('applies repayments oldest-first: a transfer that paid the old debt is not written off twice', async () => {
			// A 100 on day 0; C 50 on day 185; 60 settled on day 186; write-off on day 200 (cutoff day 20).
			await paidSeller();
			const dayZero = Date.now() - 300 * day;
			const on = (dayNumber: number) => new Date(dayZero + dayNumber * day).toISOString();
			await book('a', 'debt', 'dispute_fee', 10000, on(0));
			await book('c', 'debt', 'dispute_fee', 5000, on(185));
			await book('s', 'debt', 'debt_settled', -6000, on(186));
			expect(await owed()).toBe(9000);

			const result = await writeOff({}, new Date(dayZero + 200 * day));

			expect(result).toMatchObject({ absorbedMinor: 4000 });
			expect(await owed()).toBe(5000);
		});

		it('nets the debt against unpaid released earnings first, even when the account cannot be paid', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1' });
			await sql`UPDATE payout_account SET transfers_active = false`;
			await owe('old', 5000, 200);

			expect(await writeOff({})).toMatchObject({ absorbedMinor: 0, sellers: 0 });
			expect(await owed()).toBe(5000);
		});

		it('writes off only the part the unpaid earnings cannot cover', async () => {
			await resetAndSeedSeller({ transferGroup: 'draft-1', netMinor: 9200 });
			await owe('old', 15000, 200);

			expect(await writeOff({})).toMatchObject({ absorbedMinor: 5800 });
			expect(await owed()).toBe(9200);
		});
	});

	describe('an approved seller-transfer run sends only what was approved', () => {
		beforeEach(() => vi.resetModules());

		it('an earning released after the preview is not sent', async () => {
			const { sellerId } = await resetAndSeedSeller({ transferGroup: 'draft-1' });
			const preview = await jobs.previewSellerTransfers();
			expect(preview.earningIds).toEqual(['e1']);
			// Released between the admin looking at the page and the run.
			const [order2] = await sql`
				INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email, stripe_charge_id, transfer_group)
				VALUES ('A-2', '100.00', '100.00', 'c@example.com', 'ch_2', 'draft-2') RETURNING id`;
			await sql`INSERT INTO seller_earning (id, order_id, seller_id, currency, line_total_minor, fee_bps, fee_minor, net_minor)
				VALUES ('e2', ${order2.id}, ${sellerId}, 'usd', 10000, 800, 800, 9200)`;
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference)
				VALUES ('ev3','e2','pending',9200,'usd','seller-earning:e2:pending'),
				       ('ev4','e2','released',0,'usd','seller-earning:e2:released')`;

			const stripe = fakeStripe();
			await jobs.runSellerTransfers(releasedEnv, stripe.client, {
				approvedBy: 'admin-1',
				earningIds: new Set(preview.earningIds)
			});

			expect(stripe.transfers).toHaveLength(1);
			expect(await sql`SELECT 1 FROM payout_transfer WHERE earning_id = 'e2'`).toHaveLength(0);
		});
	});
});
