import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Real-Postgres flows for the 2026-11-28 payout policies: shipping passthrough, shipping and tax refunds, no
// self-referral, and a won dispute restoring a commission. Only Stripe is fake. Skipped unless
// FLOW_TEST_DATABASE_URL points at a throwaway database (see src/lib/server/AGENTS.md, "Payout flow tests").
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

// The return window is scoped to the tests that need it (set in the test, cleared after), not file-wide.
const mockEnv = vi.hoisted(() => ({
	env: { AFFILIATE_LEDGER_ENABLED: 'true', AFFILIATE_COMMISSION_BPS: '500' } as Record<string, string>
}));
vi.mock('$env/dynamic/private', () => mockEnv);
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 10, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

describe.skipIf(!databaseUrl)('payout policy flows on Postgres', { timeout: 30_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
	let db: Awaited<typeof import('$lib/server/db')>['db'];
	let ledger: typeof import('./sellerLedgerBalance');
	let apply: typeof import('./refundApply').applyMoneyEvent;
	let allocation: typeof import('./refundAllocation');

	beforeEach(async () => {
		vi.resetModules();
		const dbModule = await import('$lib/server/db');
		sql = dbModule.sqlClient;
		db = dbModule.db;
		ledger = await import('./sellerLedgerBalance');
		apply = (await import('./refundApply')).applyMoneyEvent;
		allocation = await import('./refundAllocation');
		await sql.unsafe(
			`TRUNCATE "order", "user", seller, payout_account, seller_earning, seller_earning_event, order_balance_hold,
			 payout_transfer, order_item, product, refund_allocation, refund_allocation_line, cart, cart_item, affiliate,
			 affiliate_link, affiliate_commission_ledger, affiliate_commission_ledger_event, affiliate_payout, affiliate_payout_batch, checkout_draft,
			 checkout_draft_item, checkout_inventory_reservation CASCADE`
		);
	});

	afterEach(() => {
		delete mockEnv.env.PAYOUT_HOLD_DAYS_AFTER_DELIVERY;
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	/** An order charged through the same earnings writer the Stripe webhook uses. Sellers are numbered 1..n. */
	async function chargeOrder(input: {
		lines: { seller: number | null; totalMinor: number }[];
		shippingMinor: number;
		taxMinor?: number;
	}) {
		const taxMinor = input.taxMinor ?? 0;
		const itemsMinor = input.lines.reduce((sum, line) => sum + line.totalMinor, 0);
		const decimal = (minor: number) => (minor / 100).toFixed(2);
		const sellerIds = new Map<number, number>();
		for (const line of input.lines) {
			if (line.seller === null || sellerIds.has(line.seller)) continue;
			const userId = `u${line.seller}`;
			await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES (${userId}, ${userId}, ${userId + '@example.com'}, 'x')`;
			const [seller] =
				await sql`INSERT INTO seller (user_id, display_name) VALUES (${userId}, ${userId}) RETURNING id`;
			sellerIds.set(line.seller, seller.id as number);
		}
		const [order] = await sql`
			INSERT INTO "order" (order_number, total_amount, subtotal_amount, tax_amount, shipping_amount, customer_email, stripe_charge_id, transfer_group)
			VALUES ('A-1', ${decimal(itemsMinor + taxMinor + input.shippingMinor)}, ${decimal(itemsMinor)}, ${decimal(taxMinor)},
				${decimal(input.shippingMinor)}, 'c@example.com', 'ch_1', 'draft-1') RETURNING id`;
		await sql`INSERT INTO product (id, name, slug, sku, price, category_id) VALUES (1,'p','p','p','1.00',1)`;
		for (const [index, line] of input.lines.entries()) {
			await sql`INSERT INTO order_item (id, order_id, product_id, product_name, product_sku, quantity, unit_price, total_price, seller_id)
				VALUES (${index + 1}, ${order.id}, 1, ${'item' + index}, 's', 1, ${decimal(line.totalMinor)}, ${decimal(line.totalMinor)},
				${line.seller === null ? null : (sellerIds.get(line.seller) ?? null)})`;
		}
		const { recordSellerEarnings } = await import('./sellerEarningLedger');
		await db.transaction((tx) =>
			recordSellerEarnings(tx, {
				orderId: order.id,
				currency: 'usd',
				shippingMinor: input.shippingMinor,
				lines: input.lines.map((line) => ({
					sellerId: line.seller === null ? null : sellerIds.get(line.seller)!,
					totalPriceMinor: line.totalMinor
				}))
			})
		);
		const earnings = await sql`SELECT id, seller_id, line_total_minor::int AS line, shipping_passthrough_minor::int AS shipping,
			fee_minor::int AS fee, net_minor::int AS net FROM seller_earning ORDER BY seller_id`;
		for (const earning of earnings) {
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference)
				VALUES (${'rel' + earning.id}, ${earning.id}, 'released', 0, 'usd', ${'seller-earning:' + earning.id + ':released'})`;
		}
		return { orderId: order.id as number, earnings };
	}

	const clawed = async (earningId: string) =>
		ledger.earningBalance(await ledger.loadEarningEvents(db, earningId)).clawedBackMinor;

	describe('A: shipping passes to the seller', () => {
		it('a single-seller order nets item total minus the 8% fee plus all of the shipping', async () => {
			const { earnings } = await chargeOrder({ lines: [{ seller: 1, totalMinor: 10000 }], shippingMinor: 995 });
			expect(earnings).toMatchObject([{ line: 10000, shipping: 995, fee: 800, net: 10195 }]);
			const events = await ledger.loadEarningEvents(db, earnings[0].id);
			expect(ledger.earningBalance(events).netMinor).toBe(10195);
		});

		it('a multi-seller order splits the shipping pro rata and the parts sum to the charge exactly', async () => {
			const { earnings } = await chargeOrder({
				lines: [
					{ seller: 1, totalMinor: 3333 },
					{ seller: 2, totalMinor: 3333 },
					{ seller: 3, totalMinor: 3334 }
				],
				shippingMinor: 1000
			});
			const parts = earnings.map((earning) => earning.shipping);
			expect(parts.reduce((sum, part) => sum + part, 0)).toBe(1000);
			// 333.3 / 333.3 / 333.4: the two equal remainders tie, the earlier seller takes the spare cent.
			expect(parts).toEqual([333, 333, 334]);
		});

		it('house lines keep their share of the shipping; the sellers get only theirs', async () => {
			const { earnings } = await chargeOrder({
				lines: [
					{ seller: 1, totalMinor: 5000 },
					{ seller: null, totalMinor: 5000 }
				],
				shippingMinor: 1001
			});
			// Largest remainder over 5000:5000 gives the odd cent to the first group (the seller).
			expect(earnings.map((earning) => earning.shipping)).toEqual([501]);
		});
	});

	describe('B: shipping refunds come back from the sellers who got the shipping; tax refunds never do', () => {
		const twoSellers = {
			lines: [
				{ seller: 1, totalMinor: 6000 },
				{ seller: 2, totalMinor: 4000 }
			],
			shippingMinor: 1000,
			taxMinor: 800
		};
		const refunded = (amount: number) => ({ id: 'ch_1', amount_refunded: amount });
		const waiting = async () => (await allocation.listAllocationsNeedingAction())[0];

		it('a shipping refund debits each seller by their persisted shipping share, and holds nothing once assigned', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			expect(earnings.map((earning) => earning.shipping)).toEqual([600, 400]);
			await apply('charge.refunded', refunded(501), null);
			expect(await clawed(earnings[0].id)).toBe(0);

			const result = await allocation.allocateRefund({
				allocationId: (await waiting()).allocationId,
				lines: [],
				shippingMinor: 501,
				actorId: 'admin',
				client: null
			});

			expect(result).toEqual({ ok: true });
			// 501 over 600:400 is 300.6 / 200.4: seller 1 takes the spare cent.
			expect([await clawed(earnings[0].id), await clawed(earnings[1].id)]).toEqual([301, 200]);
			const [{ open }] = await sql`SELECT count(*)::int AS open FROM order_balance_hold WHERE status = 'open'`;
			expect(open).toBe(0);
		});

		it('an already-paid seller owes the shipping share as nettable debt', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await sql`INSERT INTO payout_transfer (id, kind, earning_id, stripe_account_id, amount_minor, currency, status, idempotency_key, stripe_transfer_id)
				VALUES ('pt2','seller',${earnings[1].id},'acct_2',4120,'usd','succeeded','seller-transfer:2','tr_2')`;
			await apply('charge.refunded', refunded(500), null);
			await allocation.allocateRefund({
				allocationId: (await waiting()).allocationId,
				lines: [],
				shippingMinor: 500,
				actorId: 'admin',
				client: null
			});
			expect(await ledger.sellerNettableDebtMinor(db, earnings[1].seller_id, 'usd')).toBe(200);
			expect(await ledger.sellerNettableDebtMinor(db, earnings[0].seller_id, 'usd')).toBe(0);
		});

		it('items, shipping and tax in one refund: items size on the item net, shipping follows the shipping, tax is store-carried', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await apply('charge.refunded', refunded(1500), null);
			await allocation.allocateRefund({
				allocationId: (await waiting()).allocationId,
				lines: [{ orderItemId: 1, amountMinor: 1000 }],
				shippingMinor: 300,
				taxMinor: 200,
				actorId: 'admin',
				client: null
			});
			// Seller 1: 1000 of a 6000 line on an item net of 5520 = 920, plus 300 * 600/1000 = 180 of shipping.
			expect(await clawed(earnings[0].id)).toBe(920 + 180);
			expect(await clawed(earnings[1].id)).toBe(120);
		});

		it('a tax-only refund (exactly the tax charged) is assigned at once: no seller debit, no hold, nothing waiting', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await apply('charge.refunded', refunded(800), null);
			expect(await allocation.listAllocationsNeedingAction()).toHaveLength(0);
			const rows = await sql`SELECT event_type FROM seller_earning_event WHERE event_type IN ('reversed','debt')`;
			expect(rows).toHaveLength(0);
			expect(await clawed(earnings[0].id)).toBe(0);
			const [{ open }] = await sql`SELECT count(*)::int AS open FROM order_balance_hold WHERE status = 'open'`;
			expect(open).toBe(0);
			const [row] = await sql`SELECT tax_allocated_minor::int AS tax, status FROM refund_allocation`;
			expect(row).toEqual({ tax: 800, status: 'allocated' });
		});

		it('a shipping-only refund (exactly the shipping charged) is assigned at once to the sellers who received it', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await apply('charge.refunded', refunded(1000), null);
			expect(await allocation.listAllocationsNeedingAction()).toHaveLength(0);
			expect([await clawed(earnings[0].id), await clawed(earnings[1].id)]).toEqual([600, 400]);
		});

		it('a refund of every item is assigned at once: each seller loses the item net, shipping and tax are kept', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await apply('charge.refunded', refunded(10000), null);
			expect(await allocation.listAllocationsNeedingAction()).toHaveLength(0);
			// Item nets: 6000 - 480 and 4000 - 320.
			expect([await clawed(earnings[0].id), await clawed(earnings[1].id)]).toEqual([5520, 3680]);
		});

		it('an amount that could be items from either seller still waits for an admin', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await apply('charge.refunded', refunded(3000), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 3000 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('a shipping amount equal to one plant price waits, so it cannot be mis-assigned to shipping', async () => {
			const { earnings } = await chargeOrder({
				lines: [
					{ seller: 1, totalMinor: 1200 },
					{ seller: 2, totalMinor: 3000 }
				],
				shippingMinor: 1200
			});
			await apply('charge.refunded', refunded(1200), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 1200 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('a shipping amount that two plants add up to waits', async () => {
			const { earnings } = await chargeOrder({
				lines: [
					{ seller: 1, totalMinor: 600 },
					{ seller: 1, totalMinor: 600 },
					{ seller: 2, totalMinor: 3000 }
				],
				shippingMinor: 1200
			});
			await apply('charge.refunded', refunded(1200), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 1200 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('if the automatic step throws, the need and its hold stay and the webhook still commits', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await sql`CREATE OR REPLACE FUNCTION fail_auto_allocation() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$ LANGUAGE plpgsql`;
			await sql`CREATE TRIGGER fail_auto_allocation BEFORE UPDATE ON refund_allocation FOR EACH ROW WHEN (NEW.status = 'allocated') EXECUTE FUNCTION fail_auto_allocation()`;
			// The flow-test database runs with session_replication_role = replica, which skips ordinary triggers.
			await sql`ALTER TABLE refund_allocation ENABLE ALWAYS TRIGGER fail_auto_allocation`;
			try {
				await expect(apply('charge.refunded', refunded(800), null)).resolves.toBe('processed');
			} finally {
				await sql`DROP TRIGGER fail_auto_allocation ON refund_allocation`;
			}
			const [row] = await sql`SELECT status, allocated_minor::int AS allocated FROM refund_allocation`;
			expect(row).toEqual({ status: 'needs_allocation', allocated: 0 });
			const [{ open }] = await sql`SELECT count(*)::int AS open FROM order_balance_hold WHERE status = 'open'`;
			expect(open).toBe(1);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('tax and shipping of the same amount make that amount ambiguous: it waits', async () => {
			const { earnings } = await chargeOrder({ ...twoSellers, taxMinor: 1000 });
			await apply('charge.refunded', refunded(1000), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 1000 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('refuses a shipping or tax part larger than what was charged, and writes nothing', async () => {
			const { earnings } = await chargeOrder(twoSellers);
			await apply('charge.refunded', refunded(1200), null);
			const tooMuchShipping = await allocation.allocateRefund({
				allocationId: (await waiting()).allocationId,
				lines: [],
				shippingMinor: 1200,
				actorId: 'admin',
				client: null
			});
			const tooMuchTax = await allocation.allocateRefund({
				allocationId: (await waiting()).allocationId,
				lines: [],
				taxMinor: 1200,
				actorId: 'admin',
				client: null
			});
			expect(tooMuchShipping.ok).toBe(false);
			expect(tooMuchTax.ok).toBe(false);
			expect(await clawed(earnings[0].id)).toBe(0);
			expect((await waiting()).unallocatedMinor).toBe(1200);
		});
	});

	describe('H1/M1: a single-seller order with shipping and tax is allocated too', () => {
		const single = { lines: [{ seller: 1, totalMinor: 10000 }], shippingMinor: 1000, taxMinor: 880 };
		const refunded = (amount: number) => ({ id: 'ch_1', amount_refunded: amount });

		async function seedCommission(orderId: number) {
			// A different account from the seller: this order is not a self-referral.
			await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('aff','aff','aff@example.com','x')`;
			await sql`INSERT INTO affiliate (user_id, affiliate_code) VALUES ('aff','C1')`;
			const [affiliate] = await sql`SELECT id FROM affiliate`;
			await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
				source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
				tier_code, tier_version, terms_version, disclosure_version)
				VALUES ('c1', ${affiliate.id}, 1, ${orderId}, 'd1', 'w1', 'r1', 'usd', 500, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('p1','c1','pending',500,'usd','commission:c1:pending','initial_accrual')`;
		}
		const commissionNet = async () =>
			(await sql`SELECT COALESCE(SUM(amount_delta_minor), 0)::int AS net FROM affiliate_commission_ledger_event`)[0].net as number;

		it('a tax-only refund debits the seller nothing and leaves the commission alone', async () => {
			const { orderId, earnings } = await chargeOrder(single);
			await seedCommission(orderId);
			await apply('charge.refunded', refunded(880), null);
			expect(await clawed(earnings[0].id)).toBe(0);
			expect(await commissionNet()).toBe(500);
			expect(await allocation.listAllocationsNeedingAction()).toHaveLength(0);
		});

		it('a shipping-only refund debits the seller exactly the shipping, with the commission untouched', async () => {
			const { orderId, earnings } = await chargeOrder(single);
			await seedCommission(orderId);
			await apply('charge.refunded', refunded(1000), null);
			expect(await clawed(earnings[0].id)).toBe(1000);
			expect(await commissionNet()).toBe(500);
		});

		it('refunding every item reverses the whole commission, not a share of it', async () => {
			const { orderId, earnings } = await chargeOrder(single);
			await seedCommission(orderId);
			await apply('charge.refunded', refunded(10000), null);
			expect(await commissionNet()).toBe(0);
			// Items only: the item net (10000 - 800 fee), not the shipping the seller also holds.
			expect(await clawed(earnings[0].id)).toBe(9200);
		});

		it('a partial amount on a single-seller order waits while tax or shipping is still unrefunded', async () => {
			const { orderId, earnings } = await chargeOrder(single);
			await seedCommission(orderId);
			await apply('charge.refunded', refunded(2500), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 2500 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
			expect(await commissionNet()).toBe(500);
			const [{ open }] = await sql`SELECT count(*)::int AS open FROM order_balance_hold WHERE status = 'open'`;
			expect(open).toBe(1);
		});

		it('once tax and shipping are fully refunded, a partial amount is assigned to the items', async () => {
			const { orderId, earnings } = await chargeOrder(single);
			await seedCommission(orderId);
			await apply('charge.refunded', refunded(880), null); // all the tax
			await apply('charge.refunded', refunded(1880), null); // plus all the shipping
			await apply('charge.refunded', refunded(3880), null); // 2000 more: nothing but items is left
			expect(await allocation.listAllocationsNeedingAction()).toHaveLength(0);
			// Shipping 1000 plus 2000 of 10000 items on an item net of 9200 (1840).
			expect(await clawed(earnings[0].id)).toBe(1000 + 1840);
			expect(await commissionNet()).toBe(400);
		});

		it('an amount equal to tax plus shipping waits', async () => {
			const { earnings } = await chargeOrder(single);
			await apply('charge.refunded', refunded(1880), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 1880 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('an amount equal to the tax and to an item line waits', async () => {
			const { earnings } = await chargeOrder({
				lines: [
					{ seller: 1, totalMinor: 880 },
					{ seller: 1, totalMinor: 9120 }
				],
				shippingMinor: 1000,
				taxMinor: 880
			});
			await apply('charge.refunded', refunded(880), null);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 880 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
		});

		it('a partial dispute always waits for an admin, even when its amount equals the tax', async () => {
			const { earnings } = await chargeOrder(single);
			await apply(
				'charge.dispute.closed',
				{ id: 'dp_9', charge: 'ch_1', amount: 880, status: 'lost' },
				null
			);
			expect(await allocation.listAllocationsNeedingAction()).toMatchObject([{ unallocatedMinor: 880 }]);
			expect(await clawed(earnings[0].id)).toBe(0);
			const [{ open }] = await sql`SELECT count(*)::int AS open FROM order_balance_hold WHERE status = 'open'`;
			expect(open).toBe(1);
		});

		it('a full refund still claws back the whole net and the whole commission', async () => {
			const { orderId, earnings } = await chargeOrder(single);
			await seedCommission(orderId);
			await apply('charge.refunded', refunded(11880), null);
			expect(await clawed(earnings[0].id)).toBe(10200);
			expect(await commissionNet()).toBe(0);
		});
	});

	describe('M-B: commission reverses against the base it was quoted on', () => {
		// Seller 1's account is also the affiliate: its 10000 line earns nothing, the other 10000 line earned 500.
		async function ownLineOrder() {
			const charged = await chargeOrder({
				lines: [
					{ seller: 1, totalMinor: 10000 },
					{ seller: 2, totalMinor: 10000 }
				],
				shippingMinor: 0
			});
			const [affiliate] = await sql`INSERT INTO affiliate (user_id, affiliate_code, status) VALUES ('u1','C1','active') RETURNING id`;
			await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
				source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
				tier_code, tier_version, terms_version, disclosure_version)
				VALUES ('c1', ${affiliate.id}, 1, ${charged.orderId}, 'd1', 'w1', 'r1', 'usd', 500, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('p1','c1','pending',500,'usd','commission:c1:pending','initial_accrual')`;
			await apply('charge.refunded', { id: 'ch_1', amount_refunded: 10000 }, null);
			const [waiting] = await allocation.listAllocationsNeedingAction();
			return waiting.allocationId as string;
		}
		const commissionNet = async () =>
			(await sql`SELECT COALESCE(SUM(amount_delta_minor), 0)::int AS net FROM affiliate_commission_ledger_event`)[0].net as number;

		it('refunding only the affiliate own-seller line reverses none of the commission', async () => {
			const allocationId = await ownLineOrder();
			await allocation.allocateRefund({ allocationId, lines: [{ orderItemId: 1, amountMinor: 10000 }], actorId: 'admin', client: null });
			expect(await commissionNet()).toBe(500);
		});

		it('refunding only the eligible line reverses all of the commission', async () => {
			const allocationId = await ownLineOrder();
			await allocation.allocateRefund({ allocationId, lines: [{ orderItemId: 2, amountMinor: 10000 }], actorId: 'admin', client: null });
			expect(await commissionNet()).toBe(0);
		});
	});

	describe('C: no self-referral', () => {
		async function seedCart(input: { buyer: string; sellerUser: string | null; affiliateUser: string }) {
			for (const userId of new Set([input.buyer, input.affiliateUser, input.sellerUser ?? input.buyer])) {
				await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES (${userId}, ${userId}, ${userId + '@example.com'}, 'x') ON CONFLICT DO NOTHING`;
			}
			const [affiliate] =
				await sql`INSERT INTO affiliate (user_id, affiliate_code, status) VALUES (${input.affiliateUser}, 'C1', 'active') RETURNING id`;
			const [seller] = input.sellerUser
				? await sql`INSERT INTO seller (user_id, display_name) VALUES (${input.sellerUser}, 's') RETURNING id`
				: [{ id: null }];
			const [other] = await sql`INSERT INTO seller (user_id, display_name) VALUES ('someone-else', 'o') RETURNING id`;
			await sql`INSERT INTO product (id, name, slug, sku, price, category_id, seller_id, track_inventory, stock_quantity, coming_soon)
				VALUES (1,'own','own','own','100.00',1,${seller.id},false,5,false), (2,'other','other','other','100.00',1,${other.id},false,5,false)`;
			const [link] = await sql`INSERT INTO affiliate_link (affiliate_id, product_id, link_code, original_url, affiliate_url)
				VALUES (${affiliate.id}, 1, 'L1', '/p', '/p?a=1') RETURNING id`;
			const [cart] = await sql`INSERT INTO cart (user_id, affiliate_link_id) VALUES (${input.buyer}, ${link.id}) RETURNING id`;
			return cart.id as number;
		}
		async function draftFor(buyer: string, productIds: number[], cartId: number) {
			for (const productId of productIds) {
				await sql`INSERT INTO cart_item (cart_id, product_id, quantity, unit_price) VALUES (${cartId}, ${productId}, 1, '100.00')`;
			}
			const { CheckoutDraftService } = await import('./checkoutDraft');
			await CheckoutDraftService.createFromCart({ buyer: { kind: 'user', userId: buyer } });
			const [draft] = await sql`SELECT affiliate_commission_minor::int AS commission, affiliate_skip_reason AS reason FROM checkout_draft`;
			return draft;
		}

		it('control: another buyer, another seller, the affiliate is paid 5% of the subtotal', async () => {
			const cartId = await seedCart({ buyer: 'buyer', sellerUser: 'seller-user', affiliateUser: 'aff' });
			expect(await draftFor('buyer', [1, 2], cartId)).toEqual({ commission: 1000, reason: null });
		});

		it('the affiliate buying through their own link earns nothing, and the reason is recorded', async () => {
			const cartId = await seedCart({ buyer: 'aff', sellerUser: 'seller-user', affiliateUser: 'aff' });
			expect(await draftFor('aff', [1, 2], cartId)).toEqual({ commission: 0, reason: 'self_referral_buyer' });
		});

		it('lines sold by the affiliate own seller account earn nothing; the rest of the order still does', async () => {
			const cartId = await seedCart({ buyer: 'buyer', sellerUser: 'aff', affiliateUser: 'aff' });
			expect(await draftFor('buyer', [1, 2], cartId)).toEqual({
				commission: 500,
				reason: 'self_referral_seller'
			});
		});
	});

	describe('D: a won dispute restores what the lost dispute reversed', () => {
		const dispute = (status: string) => ({ id: 'dp_1', charge: 'ch_1', amount: 10000, status });

		async function seedOrderWithCommission() {
			await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('u1','a','a@example.com','x'), ('u2','s','s@example.com','x')`;
			const [affiliate] = await sql`INSERT INTO affiliate (user_id, affiliate_code) VALUES ('u1','C1') RETURNING id`;
			const [seller] = await sql`INSERT INTO seller (user_id, display_name) VALUES ('u2','s') RETURNING id`;
			await sql`INSERT INTO "order" (id, order_number, total_amount, subtotal_amount, customer_email, stripe_charge_id)
				VALUES (7, 'A-7', '100.00', '100.00', 'c@example.com', 'ch_1')`;
			await sql`INSERT INTO seller_earning (id, order_id, seller_id, currency, line_total_minor, fee_bps, fee_minor, net_minor)
				VALUES ('e1', 7, ${seller.id}, 'usd', 10000, 800, 800, 9200)`;
			await sql`INSERT INTO seller_earning_event (id, earning_id, event_type, amount_delta_minor, currency, event_reference)
				VALUES ('ev1','e1','pending',9200,'usd','seller-earning:e1:pending')`;
			await sql`INSERT INTO affiliate_commission_ledger (id, affiliate_id, affiliate_link_id, source_order_id, source_checkout_draft_id,
				source_stripe_webhook_event_id, source_reference, currency, quoted_amount_minor, commission_rate_bps, draft_snapshot_hash,
				tier_code, tier_version, terms_version, disclosure_version)
				VALUES ('c1', ${affiliate.id}, 1, 7, 'd1', 'w1', 'r1', 'usd', 500, 500, ${'a'.repeat(64)}, 'unset', 0, 't', 'd')`;
			await sql`INSERT INTO affiliate_commission_ledger_event (id, commission_id, event_type, amount_delta_minor, currency, event_reference, reason_code)
				VALUES ('p1','c1','pending',500,'usd','commission:c1:pending','initial_accrual')`;
		}
		const commissionNet = async () => {
			const [row] = await sql`SELECT COALESCE(SUM(amount_delta_minor), 0)::int AS net FROM affiliate_commission_ledger_event WHERE commission_id = 'c1'`;
			return row.net as number;
		};
		const creditRows = async () =>
			sql`SELECT amount_delta_minor::int AS amount, reason_code, causation_reference FROM affiliate_commission_ledger_event WHERE event_type = 'reversal_credited'`;

		it('lost then won restores the commission once; replayed webhooks change nothing', async () => {
			await seedOrderWithCommission();

			await apply('charge.dispute.closed', dispute('lost'), null);
			expect(await commissionNet()).toBe(0);

			await apply('charge.dispute.funds_reinstated', dispute('won'), null);
			expect(await commissionNet()).toBe(500);
			expect(await creditRows()).toEqual([
				{ amount: 500, reason_code: 'dispute_won', causation_reference: 'dp_1' }
			]);

			await Promise.all([
				apply('charge.dispute.closed', dispute('won'), null),
				apply('charge.dispute.funds_reinstated', dispute('won'), null)
			]);
			await apply('charge.dispute.closed', dispute('lost'), null);
			expect(await commissionNet()).toBe(500);
			expect(await creditRows()).toHaveLength(1);
		});

		it('seller earnings reversed by the same dispute are credited back too (already symmetric)', async () => {
			await seedOrderWithCommission();
			await apply('charge.dispute.closed', dispute('lost'), null);
			expect(await clawed('e1')).toBe(9200);
			await apply('charge.dispute.funds_reinstated', dispute('won'), null);
			expect(await clawed('e1')).toBe(0);
		});

		it('a commission restored by a won dispute is approved when the order is delivered and the return window has passed', async () => {
			mockEnv.env.PAYOUT_HOLD_DAYS_AFTER_DELIVERY = '14';
			await seedOrderWithCommission();
			await sql`UPDATE "order" SET status = 'delivered', delivered_at = now() - interval '30 days' WHERE id = 7`;
			await apply('charge.dispute.closed', dispute('lost'), null);
			expect(await commissionNet()).toBe(0);
			await apply('charge.dispute.funds_reinstated', dispute('won'), null);
			const approved = await sql`SELECT 1 FROM affiliate_commission_ledger_event WHERE event_type = 'approved'`;
			expect(approved).toHaveLength(1);
			expect(await commissionNet()).toBe(500);
		});

		it('inside the return window the restored commission waits for the hold job, not approved early', async () => {
			mockEnv.env.PAYOUT_HOLD_DAYS_AFTER_DELIVERY = '14';
			await seedOrderWithCommission();
			await sql`UPDATE "order" SET status = 'delivered', delivered_at = now() - interval '2 days' WHERE id = 7`;
			await apply('charge.dispute.closed', dispute('lost'), null);
			await apply('charge.dispute.funds_reinstated', dispute('won'), null);
			expect(await sql`SELECT 1 FROM affiliate_commission_ledger_event WHERE event_type = 'approved'`).toHaveLength(0);
		});

		it('a lost webhook replayed after a win and a partial refund neither throws nor writes rows', async () => {
			await seedOrderWithCommission();
			await apply('charge.dispute.closed', dispute('lost'), null);
			await apply('charge.dispute.funds_reinstated', dispute('won'), null);
			// This order has no tax or shipping and one seller, so the partial refund takes the proportional path
			// through reverseCommissions; the 150 reversal row proves it got there and changed the remaining amount.
			await apply('charge.refunded', { id: 'ch_1', amount_refunded: 3000 }, null);
			const reversals = async () =>
				sql`SELECT event_reference, amount_delta_minor::int AS amount FROM affiliate_commission_ledger_event WHERE event_type = 'reversed' ORDER BY event_reference`;
			expect(await reversals()).toEqual([
				{ event_reference: 'commission:c1:reversal:chargeback:dp_1', amount: -500 },
				{ event_reference: 'commission:c1:reversal:refund:ch_1:3000', amount: -150 }
			]);
			const everything = async () => [
				(await sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event`)[0].n,
				(await sql`SELECT count(*)::int AS n FROM seller_earning_event`)[0].n
			];
			const before = await everything();
			await expect(apply('charge.dispute.closed', dispute('lost'), null)).resolves.toBe('processed');
			expect(await everything()).toEqual(before);
			expect(await reversals()).toHaveLength(2);
		});

		it('a refund after the restore can still reverse the commission (credited room is available again)', async () => {
			await seedOrderWithCommission();
			await apply('charge.dispute.closed', dispute('lost'), null);
			await apply('charge.dispute.funds_reinstated', dispute('won'), null);
			await apply('charge.refunded', { id: 'ch_1', amount_refunded: 10000 }, null);
			expect(await commissionNet()).toBe(0);
		});
	});

	describe('H-A: outstanding credit is visible', () => {
		it('the console reports credit owed to an affiliate, including one below the payout minimum', async () => {
			await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('u1','a','a@example.com','x')`;
			const [affiliate] = await sql`INSERT INTO affiliate (user_id, affiliate_code, status) VALUES ('u1','C1','active') RETURNING id`;
			await sql`INSERT INTO affiliate_payout (id, affiliate_id, payout_reference, currency, amount_minor) VALUES ('po1', ${affiliate.id}, 'batch:old', 'usd', 1)`;
			await sql`INSERT INTO affiliate_payout_batch (id, currency, total_minor, status, debt_applied_minor) VALUES ('old', 'usd', 1, 'paid', 300)`;
			const { loadPayoutConsole } = await import('./payoutConsole');
			const consoleData = await loadPayoutConsole();
			expect(consoleData.affiliateCredits).toEqual([
				{ affiliateId: affiliate.id, currency: 'usd', creditMinor: 300 }
			]);
		});
	});
});
