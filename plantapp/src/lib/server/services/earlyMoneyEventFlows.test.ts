import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A dispute or refund can reach us milliseconds after checkout.session.completed STARTED, before the order row
// exists. Driven through the webhook handler on real Postgres; only Stripe is fake. Skipped without
// FLOW_TEST_DATABASE_URL (see src/lib/server/AGENTS.md, "Payout flow tests").
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$app/environment', () => ({
	dev: true,
	building: false,
	browser: false,
	version: 'test'
}));
vi.mock('$env/dynamic/private', () => ({
	env: { AFFILIATE_LEDGER_ENABLED: 'true', AFFILIATE_COMMISSION_BPS: '500' }
}));
vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_BASE_URL: 'http://localhost:5173' } }));
// Disputes here are unstamped objects created before stamping began: Stripe knows the PaymentIntent, no brand on it.
vi.mock('$lib/server/stripe', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/stripe')>()),
	getStripeClient: () => ({
		paymentIntents: {
			retrieve: async (id: string) => ({ id, created: 1_700_000_000, metadata: {} })
		}
	})
}));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 10, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

const sessions = new Map<string, Record<string, unknown>>();
vi.mock('./stripeCheckout', () => ({
	StripeCheckoutService: {
		createCheckoutSession: async (params: {
			draftReference: string;
			currency: string;
			expiresAt: Date;
			lineItems: { unitPriceMinor: number; quantity: number }[];
		}) => {
			const session = {
				id: 'cs_early_1',
				mode: 'payment',
				url: 'https://checkout.stripe.test/cs_early_1',
				currency: params.currency,
				expires_at: Math.floor(params.expiresAt.getTime() / 1000),
				amount_total: params.lineItems.reduce(
					(sum, item) => sum + item.unitPriceMinor * item.quantity,
					0
				),
				metadata: { checkout_draft_reference: params.draftReference },
				payment_status: 'unpaid'
			};
			sessions.set(session.id, session);
			return session;
		},
		getCheckoutSession: async (id: string) => sessions.get(id),
		expireCheckoutSession: async (id: string) => sessions.get(id)
	},
	buildCheckoutSessionCreateParams: () => ({})
}));

describe.skipIf(!databaseUrl)(
	'money events that arrive before their order',
	{ timeout: 60_000 },
	() => {
		let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
		let webhook: typeof import('./stripeWebhook').StripeWebhookService;

		beforeEach(async () => {
			vi.resetModules();
			sessions.clear();
			sql = (await import('$lib/server/db')).sqlClient;
			webhook = (await import('./stripeWebhook')).StripeWebhookService;
			await sql.unsafe(
				`TRUNCATE "order", "user", seller, payout_account, seller_earning, seller_earning_event, order_balance_hold,
			 payout_transfer, order_item, product, product_category, refund_allocation, refund_allocation_line, cart, cart_item,
			 affiliate, affiliate_link, affiliate_commission_ledger, affiliate_commission_ledger_event, checkout_draft,
			 checkout_draft_item, checkout_payment_attempt, checkout_inventory_reservation, stripe_webhook_event,
			 pending_money_event CASCADE`
			);
		});

		afterAll(async () => {
			await sql?.end({ timeout: 2 });
		});

		/** A buyer's cart of one seller-owned product reached via an affiliate link, and a Checkout Session for it. */
		async function startCheckout(options: { guest?: boolean } = {}) {
			for (const userId of ['buyer', 'aff', 'seller-user']) {
				await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES (${userId}, ${userId}, ${userId + '@example.com'}, 'x')`;
			}
			const [affiliate] =
				await sql`INSERT INTO affiliate (user_id, affiliate_code, status) VALUES ('aff', 'C1', 'active') RETURNING id`;
			const [seller] =
				await sql`INSERT INTO seller (user_id, display_name) VALUES ('seller-user', 's') RETURNING id`;
			await sql`INSERT INTO product_category (id, name, slug) VALUES (1, 'Plants', 'plants')`;
			await sql`INSERT INTO product (id, name, slug, sku, price, category_id, seller_id, track_inventory, stock_quantity, coming_soon)
			VALUES (1, 'Fern', 'fern', 'fern', '100.00', 1, ${seller.id}, false, 5, false)`;
			const [link] =
				await sql`INSERT INTO affiliate_link (affiliate_id, product_id, link_code, original_url, affiliate_url)
			VALUES (${affiliate.id}, 1, 'L1', '/p', '/p?a=1') RETURNING id`;
			const [cart] = options.guest
				? await sql`INSERT INTO cart (session_id, affiliate_link_id) VALUES ('guest-session', ${link.id}) RETURNING id`
				: await sql`INSERT INTO cart (user_id, affiliate_link_id) VALUES ('buyer', ${link.id}) RETURNING id`;
			await sql`INSERT INTO cart_item (cart_id, product_id, quantity, unit_price) VALUES (${cart.id}, 1, 1, '100.00')`;
			const { CheckoutPaymentService } = await import('./checkoutPayment');
			await CheckoutPaymentService.createOrReuseSession(
				options.guest
					? { kind: 'guest', guestCartSessionId: 'guest-session' }
					: { kind: 'user', userId: 'buyer' }
			);
			const [draft] = await sql`SELECT reference FROM checkout_draft`;
			const [attempt] = await sql`SELECT amount_minor::int AS amount FROM checkout_payment_attempt`;
			return { reference: draft.reference as string, totalMinor: attempt.amount as number };
		}

		const send = (id: string, type: string, object: Record<string, unknown>) => {
			const event = { id, type, data: { object } };
			return webhook.processVerifiedEvent(event as never, Buffer.from(JSON.stringify(event)));
		};

		const payTheSession = (totalMinor: number, email = 'buyer@example.com') => {
			sessions.set('cs_early_1', {
				...sessions.get('cs_early_1'),
				payment_status: 'paid',
				amount_total: totalMinor,
				payment_intent: { id: 'pi_early', latest_charge: 'ch_early' },
				customer_details: {
					email,
					name: 'Buyer',
					address: {
						line1: '1 Main St',
						city: 'Austin',
						state: 'TX',
						postal_code: '78701',
						country: 'US'
					}
				}
			});
			return send('evt_completed', 'checkout.session.completed', { id: 'cs_early_1' });
		};

		const count = async (query: Promise<{ n: number }[]>) => (await query)[0].n;

		it('a dispute lost before the order exists is applied once, when the order is created', async () => {
			const { totalMinor } = await startCheckout();
			const dispute = (status: string, extra: Record<string, unknown> = {}) => ({
				id: 'dp_early',
				charge: 'ch_early',
				payment_intent: 'pi_early',
				amount: totalMinor,
				status,
				reason: 'product_not_received',
				...extra
			});

			// Stripe's dispute test card: created and closed-as-lost land before the paid session is fulfilled.
			expect(
				await send('evt_dp_created', 'charge.dispute.created', dispute('needs_response'))
			).toBe('processed');
			expect(
				await send(
					'evt_dp_lost',
					'charge.dispute.closed',
					dispute('lost', { balance_transactions: [{ fee: 1500 }] })
				)
			).toBe('processed');
			expect(await count(sql`SELECT count(*)::int AS n FROM "order"`)).toBe(0);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'pending'`
				)
			).toBe(2);

			expect(await payTheSession(totalMinor)).toBe('processed');

			const reversed =
				await sql`SELECT amount_delta_minor::int AS amount FROM seller_earning_event WHERE event_type = 'reversed' AND reason_code = 'chargeback'`;
			expect(reversed).toHaveLength(1);
			expect(reversed[0].amount).toBeLessThan(0);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'debt' AND reason_code = 'dispute_fee'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event WHERE event_type = 'reversed'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM order_balance_hold WHERE stripe_object_id = 'dp_early'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'applied'`
				)
			).toBe(2);

			// Replays: the same Stripe events, and a fresh event for the same dispute, change nothing.
			expect(
				await send(
					'evt_dp_lost',
					'charge.dispute.closed',
					dispute('lost', { balance_transactions: [{ fee: 1500 }] })
				)
			).toBe('already_complete');
			expect(
				await send(
					'evt_dp_lost_again',
					'charge.dispute.closed',
					dispute('lost', { balance_transactions: [{ fee: 1500 }] })
				)
			).toBe('processed');
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'reversed'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE reason_code = 'dispute_fee'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event WHERE event_type = 'reversed'`
				)
			).toBe(1);
		});

		it.each([
			['a stranger', 'someone@else.com', true],
			['the affiliate, any capitals', 'Aff@Example.com', false],
			['the affiliate with a +tag', 'aff+shop@example.com', false]
		])('a guest checkout by %s %s an affiliate commission', async (_who, email, paid) => {
			const { totalMinor } = await startCheckout({ guest: true });
			await payTheSession(totalMinor, email);

			expect(await count(sql`SELECT count(*)::int AS n FROM "order"`)).toBe(1);
			expect(
				await count(sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event`)
			).toBe(paid ? 1 : 0);
			const [order] = await sql`SELECT affiliate_commission::text AS commission FROM "order"`;
			expect(Number(order.commission) > 0).toBe(paid);
		});

		it('a Stripe retry of one event id rendered differently is a replay: 2xx, applied once', async () => {
			const { totalMinor } = await startCheckout();
			await payTheSession(totalMinor);
			const refund = { id: 'ch_early', payment_intent: 'pi_early', amount_refunded: totalMinor };
			expect(await send('evt_refund_once', 'charge.refunded', refund)).toBe('processed');
			const reversals = () =>
				count(
					sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'reversed' AND reason_code = 'refund'`
				);
			expect(await reversals()).toBe(1);

			const rerendered = { ...refund, api_version_only_field: { shape: 'changed' } };
			expect(await send('evt_refund_once', 'charge.refunded', rerendered)).toBe('already_complete');
			expect(await reversals()).toBe(1);
			// The same id under a different event type is not a replay.
			await expect(send('evt_refund_once', 'charge.dispute.closed', rerendered)).rejects.toThrow(
				/different event type/
			);
		});

		it('a full refund that arrives before the order exists is applied when the order is created', async () => {
			const { reference, totalMinor } = await startCheckout();
			// A Charge carries the draft reference as its transfer group: that is how it is recognised as ours.
			expect(
				await send('evt_refund', 'charge.refunded', {
					id: 'ch_early',
					payment_intent: 'pi_early',
					transfer_group: reference,
					amount_refunded: totalMinor
				})
			).toBe('processed');
			expect(await count(sql`SELECT count(*)::int AS n FROM "order"`)).toBe(0);

			await payTheSession(totalMinor);

			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'reversed' AND reason_code = 'refund'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM affiliate_commission_ledger_event WHERE event_type = 'reversed'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'applied'`
				)
			).toBe(1);
		});

		const dispute = (id: string, extra: Record<string, unknown> = {}) => ({
			id,
			charge: 'ch_early',
			payment_intent: 'pi_early',
			status: 'needs_response',
			reason: 'general',
			...extra
		});

		it('a parked event that cannot be applied is marked failed; the order and the other parked events still commit', async () => {
			const { totalMinor } = await startCheckout();
			await sql`CREATE OR REPLACE FUNCTION fail_bad_dispute() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$ LANGUAGE plpgsql`;
			await sql`CREATE TRIGGER fail_bad_dispute BEFORE INSERT ON order_balance_hold FOR EACH ROW WHEN (NEW.stripe_object_id = 'dp_bad') EXECUTE FUNCTION fail_bad_dispute()`;
			await sql`ALTER TABLE order_balance_hold ENABLE ALWAYS TRIGGER fail_bad_dispute`;
			const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				await send('evt_bad', 'charge.dispute.created', dispute('dp_bad', { amount: totalMinor }));
				await send('evt_ok', 'charge.dispute.created', dispute('dp_ok', { amount: totalMinor }));

				expect(await payTheSession(totalMinor)).toBe('processed');

				expect(await count(sql`SELECT count(*)::int AS n FROM "order"`)).toBe(1);
				expect(await count(sql`SELECT count(*)::int AS n FROM seller_earning`)).toBe(1);
				const rows =
					await sql`SELECT id, status, failure_reason FROM pending_money_event ORDER BY seq`;
				expect(rows.map((row) => [row.id, row.status])).toEqual([
					['evt_bad', 'failed'],
					['evt_ok', 'applied']
				]);
				expect(rows[0].failure_reason).toMatch(/^apply_failed;error=/);
				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM order_balance_hold WHERE stripe_object_id = 'dp_ok'`
					)
				).toBe(1);
			} finally {
				errorLog.mockRestore();
				await sql`DROP TRIGGER fail_bad_dispute ON order_balance_hold`;
			}
		});

		it('an event parked 50 hours before its order is created is still applied', async () => {
			const { totalMinor } = await startCheckout();
			const { applyMoneyEvent } = await import('./refundApply');
			const longAgo = new Date(Date.now() - 50 * 3_600_000);
			expect(
				await applyMoneyEvent(
					'charge.dispute.created',
					dispute('dp_old', { amount: totalMinor }),
					null,
					longAgo,
					'evt_old'
				)
			).toBe('parked');
			await sql`UPDATE pending_money_event SET status = 'expired'`;

			await payTheSession(totalMinor);

			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM order_balance_hold WHERE stripe_object_id = 'dp_old'`
				)
			).toBe(1);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'applied'`
				)
			).toBe(1);
		});

		it('a foreign dispute parked while a checkout is in flight is not applied to the order made afterwards, and shows in the console', async () => {
			const { totalMinor } = await startCheckout();
			const foreign = {
				id: 'dp_foreign',
				charge: 'ch_other',
				payment_intent: 'pi_other',
				amount: 1000,
				status: 'needs_response'
			};
			expect(await send('evt_foreign', 'charge.dispute.created', foreign)).toBe('processed');

			await payTheSession(totalMinor);

			expect(await count(sql`SELECT count(*)::int AS n FROM order_balance_hold`)).toBe(0);
			expect(
				await count(
					sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'pending'`
				)
			).toBe(1);

			// It outlives its age limit: the console must list it rather than let it disappear.
			await sql`UPDATE pending_money_event SET created_at = now() - interval '3 days', expires_at = now() - interval '1 day'`;
			const { loadPayoutConsole } = await import('./payoutConsole');
			const consoleData = await loadPayoutConsole();
			expect(consoleData.moneyEventsNeedingAttention.map((row) => [row.id, row.status])).toEqual([
				['evt_foreign', 'expired']
			]);
		});

		it('a checkout that is already an order no longer makes a foreign dispute look like ours', async () => {
			const { totalMinor } = await startCheckout();
			await payTheSession(totalMinor);
			expect(
				await send('evt_foreign2', 'charge.dispute.created', {
					id: 'dp_f2',
					charge: 'ch_other',
					payment_intent: 'pi_other',
					amount: 1000,
					status: 'needs_response'
				})
			).toBe('ignored');
		});

		it('an event for a charge this system does not know is still ignored, and nothing is parked', async () => {
			// No checkout in flight at all.
			expect(
				await send('evt_x1', 'charge.dispute.created', {
					id: 'dp_x',
					charge: 'ch_other',
					payment_intent: 'pi_other',
					amount: 1000,
					status: 'needs_response'
				})
			).toBe('ignored');
			// A checkout is in flight, but the charge names a different transfer group.
			const { totalMinor } = await startCheckout();
			expect(
				await send('evt_x2', 'charge.refunded', {
					id: 'ch_other',
					payment_intent: 'pi_other',
					transfer_group: 'some-other-store-draft',
					amount_refunded: 1000
				})
			).toBe('ignored');
			expect(await count(sql`SELECT count(*)::int AS n FROM pending_money_event`)).toBe(0);
			expect(totalMinor).toBeGreaterThan(0);
		});
	}
);
