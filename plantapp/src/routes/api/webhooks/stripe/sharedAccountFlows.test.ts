import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The real webhook route on real Postgres, signed events, one Stripe account shared with other brands.
// Only Stripe is fake. Skipped without FLOW_TEST_DATABASE_URL (see src/lib/server/AGENTS.md, "Shared Stripe account").
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

const hoisted = vi.hoisted(() => ({
	env: {
		AFFILIATE_LEDGER_ENABLED: 'true',
		AFFILIATE_COMMISSION_BPS: '500',
		STRIPE_SECRET_KEY: 'sk_test_signing_only',
		STRIPE_WEBHOOK_SECRET: 'whsec_shared_account_test'
	} as Record<string, string | undefined>,
	retrieve: vi.fn()
}));

vi.mock('$app/environment', () => ({
	dev: true,
	building: false,
	browser: false,
	version: 'test'
}));
vi.mock('$env/dynamic/private', () => ({ env: hoisted.env }));
vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_BASE_URL: 'http://localhost:5173' } }));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 10, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});
vi.mock('$lib/server/stripe', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/stripe')>()),
	getStripeClient: () => ({ paymentIntents: { retrieve: hoisted.retrieve } })
}));

const sessions = new Map<string, Record<string, unknown>>();
vi.mock('$lib/server/services/stripeCheckout', async () => {
	const { default: StripeSdk } = await import('stripe');
	const signing = new StripeSdk('sk_test_signing_only');
	return {
		StripeCheckoutService: {
			// Real signature verification; only the network is absent.
			constructWebhookEvent: (payload: Buffer, signature: string, secret: string) =>
				signing.webhooks.constructEvent(payload, signature, secret),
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
	};
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

describe.skipIf(!databaseUrl)(
	'shared Stripe account: the webhook route',
	{ timeout: 60_000 },
	() => {
		let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
		let route: typeof import('./+server');
		let eventCounter = 0;

		beforeEach(async () => {
			vi.resetModules();
			sessions.clear();
			hoisted.retrieve.mockReset();
			hoisted.env.STRIPE_SECRET_KEY = 'sk_test_signing_only';
			sql = (await import('$lib/server/db')).sqlClient;
			route = await import('./+server');
			await sql.unsafe(
				`TRUNCATE "order", "user", seller, payout_account, seller_earning, seller_earning_event, order_balance_hold,
			 payout_transfer, order_item, product, product_category, refund_allocation, refund_allocation_line, cart, cart_item,
			 affiliate, affiliate_link, affiliate_commission_ledger, affiliate_commission_ledger_event, checkout_draft,
			 checkout_draft_item, checkout_payment_attempt, checkout_inventory_reservation, stripe_webhook_event,
			 pending_money_event CASCADE`
			);
			await sql`DROP TRIGGER IF EXISTS fail_boom_dispute ON order_balance_hold`;
		});

		afterAll(async () => {
			await sql?.end({ timeout: 2 });
		});

		const count = async (query: Promise<{ n: number }[]>) => (await query)[0].n;

		/** Signs the event and posts it to the real route; returns the HTTP status the route answered. */
		async function deliver(
			type: string,
			object: Record<string, unknown>,
			options: { id?: string; livemode?: boolean } = {}
		): Promise<number> {
			eventCounter += 1;
			const payload = JSON.stringify({
				id: options.id ?? `evt_shared_${eventCounter}`,
				object: 'event',
				type,
				livemode: options.livemode ?? false,
				data: { object }
			});
			// Stripe's scheme: t=<seconds>,v1=HMAC-SHA256(secret, "<t>.<payload>").
			const timestamp = nowSeconds();
			const digest = createHmac('sha256', hoisted.env.STRIPE_WEBHOOK_SECRET!)
				.update(`${timestamp}.${payload}`)
				.digest('hex');
			const signature = `t=${timestamp},v1=${digest}`;
			const request = new Request('http://localhost/api/webhooks/stripe', {
				method: 'POST',
				headers: { 'stripe-signature': signature },
				body: payload
			});
			try {
				const response = await route.POST({ request } as never);
				return response.status;
			} catch (thrown) {
				return (thrown as { status: number }).status;
			}
		}

		/** A buyer's cart of one seller-owned product and a Checkout Session for it: a checkout in flight. */
		async function startCheckout() {
			for (const userId of ['buyer', 'seller-user']) {
				await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES (${userId}, ${userId}, ${userId + '@example.com'}, 'x')`;
			}
			const [seller] =
				await sql`INSERT INTO seller (user_id, display_name) VALUES ('seller-user', 's') RETURNING id`;
			await sql`INSERT INTO product_category (id, name, slug) VALUES (1, 'Plants', 'plants')`;
			await sql`INSERT INTO product (id, name, slug, sku, price, category_id, seller_id, track_inventory, stock_quantity, coming_soon)
			VALUES (1, 'Fern', 'fern', 'fern', '100.00', 1, ${seller.id}, false, 5, false)`;
			const [cart] = await sql`INSERT INTO cart (user_id) VALUES ('buyer') RETURNING id`;
			await sql`INSERT INTO cart_item (cart_id, product_id, quantity, unit_price) VALUES (${cart.id}, 1, 1, '100.00')`;
			const { CheckoutPaymentService } = await import('$lib/server/services/checkoutPayment');
			await CheckoutPaymentService.createOrReuseSession({ kind: 'user', userId: 'buyer' });
			const [attempt] = await sql`SELECT amount_minor::int AS amount FROM checkout_payment_attempt`;
			return { totalMinor: attempt.amount as number };
		}

		async function payTheSession(totalMinor: number) {
			sessions.set('cs_early_1', {
				...sessions.get('cs_early_1'),
				payment_status: 'paid',
				amount_total: totalMinor,
				payment_intent: { id: 'pi_early', latest_charge: 'ch_early' },
				customer_details: {
					email: 'buyer@example.com',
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
			return await deliver('checkout.session.completed', { id: 'cs_early_1' });
		}

		const nothingWritten = async () => {
			expect(await count(sql`SELECT count(*)::int AS n FROM pending_money_event`)).toBe(0);
			expect(await count(sql`SELECT count(*)::int AS n FROM order_balance_hold`)).toBe(0);
			expect(await count(sql`SELECT count(*)::int AS n FROM refund_allocation`)).toBe(0);
			expect(await count(sql`SELECT count(*)::int AS n FROM seller_earning_event`)).toBe(0);
			expect(await count(sql`SELECT count(*)::int AS n FROM stripe_webhook_event`)).toBe(0);
		};

		const dispute = (extra: Record<string, unknown> = {}) => ({
			id: 'dp_x',
			charge: 'ch_x',
			payment_intent: 'pi_x',
			amount: 10000,
			status: 'needs_response',
			reason: 'general',
			...extra
		});

		describe("another brand's money while an Aevani checkout is open", () => {
			it.each([
				[
					'a dispute whose PaymentIntent is stamped glitxz',
					'charge.dispute.created',
					dispute(),
					{ id: 'pi_x', created: nowSeconds(), metadata: { eb_brand: 'glitxz' } }
				],
				[
					'a refund of a charge stamped glitxz (no Stripe call at all)',
					'charge.refunded',
					{
						id: 'ch_x',
						payment_intent: 'pi_x',
						amount_refunded: 500,
						metadata: { eb_brand: 'glitxz' }
					},
					null
				]
			])(
				'%s is acknowledged and nothing is written or parked',
				async (_name, type, object, intent) => {
					await startCheckout();
					hoisted.retrieve.mockResolvedValue(intent);
					const info = vi.spyOn(console, 'info').mockImplementation(() => {});

					expect(await deliver(type, object as Record<string, unknown>)).toBe(200);

					await nothingWritten();
					expect(hoisted.retrieve).toHaveBeenCalledTimes(intent ? 1 : 0);
					// One id-only line, no payload.
					expect(info).toHaveBeenCalledTimes(1);
					expect(JSON.stringify(info.mock.calls[0])).not.toContain('amount');
					info.mockRestore();
				}
			);

			it.each([
				[
					'an unstamped PaymentIntent created after stamping began',
					{ id: 'pi_x', created: nowSeconds(), metadata: {} }
				],
				[
					'a PaymentIntent this account has never heard of',
					Object.assign(new Error('no such'), { code: 'resource_missing' })
				]
			])(
				'a refund for %s with no local record is foreign: 2xx, nothing written',
				async (_name, outcome) => {
					await startCheckout();
					if (outcome instanceof Error) hoisted.retrieve.mockRejectedValue(outcome);
					else hoisted.retrieve.mockResolvedValue(outcome);
					vi.spyOn(console, 'info').mockImplementation(() => {});

					expect(
						await deliver('charge.refunded', {
							id: 'ch_x',
							payment_intent: 'pi_x',
							amount_refunded: 500
						})
					).toBe(200);

					await nothingWritten();
				}
			);

			it('a refund.* event of another brand is acknowledged with no row, like charge.refunded', async () => {
				await startCheckout();
				hoisted.retrieve.mockResolvedValue({ id: 'pi_x', created: nowSeconds(), metadata: {} });
				vi.spyOn(console, 'info').mockImplementation(() => {});

				expect(
					await deliver('refund.created', {
						id: 're_x',
						charge: 'ch_x',
						payment_intent: 'pi_x',
						amount: 500
					})
				).toBe(200);

				await nothingWritten();
			});

			describe('checkout.session.* of another brand', () => {
				const draftKey = { checkout_draft_reference: 'someone-elses-draft' };

				it('an unstamped session that names a draft we do not hold is ignored, not an error', async () => {
					sessions.set('cs_foreign', { id: 'cs_foreign', mode: 'payment', metadata: draftKey });
					vi.spyOn(console, 'info').mockImplementation(() => {});

					expect(await deliver('checkout.session.completed', { id: 'cs_foreign' })).toBe(200);

					expect(await count(sql`SELECT count(*)::int AS n FROM "order"`)).toBe(0);
				});

				it('a session stamped glitxz is dropped before anything is claimed', async () => {
					vi.spyOn(console, 'info').mockImplementation(() => {});
					expect(
						await deliver('checkout.session.completed', {
							id: 'cs_g',
							metadata: { eb_brand: 'glitxz' }
						})
					).toBe(200);
					expect(await count(sql`SELECT count(*)::int AS n FROM stripe_webhook_event`)).toBe(0);
				});

				it('a session stamped aevani that names an unknown draft is still an error', async () => {
					sessions.set('cs_ours', {
						id: 'cs_ours',
						mode: 'payment',
						metadata: { ...draftKey, eb_brand: 'aevani' }
					});
					vi.spyOn(console, 'error').mockImplementation(() => {});

					expect(await deliver('checkout.session.completed', { id: 'cs_ours' })).toBe(500);
				});
			});

			it('an event whose ownership cannot be established answers non-2xx so Stripe retries', async () => {
				await startCheckout();
				hoisted.retrieve.mockRejectedValue(new Error('connection reset'));
				vi.spyOn(console, 'error').mockImplementation(() => {});

				expect(
					await deliver('charge.refunded', {
						id: 'ch_x',
						payment_intent: 'pi_x',
						amount_refunded: 500
					})
				).toBe(500);
				await nothingWritten();
			});
		});

		describe("Aevani's own money", () => {
			const ours = { eb_brand: 'aevani', eb_ref: 'draft:abc', eb_kind: 'checkout' };

			it('a stamped refund of our paid order still applies, with no Stripe lookup', async () => {
				const { totalMinor } = await startCheckout();
				expect(await payTheSession(totalMinor)).toBe(200);

				expect(
					await deliver('charge.refunded', {
						id: 'ch_early',
						payment_intent: 'pi_early',
						amount_refunded: totalMinor,
						metadata: ours
					})
				).toBe(200);

				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'reversed' AND reason_code = 'refund'`
					)
				).toBe(1);
				expect(hoisted.retrieve).not.toHaveBeenCalled();
			});

			it('a stamped dispute whose order is not written yet is parked even with no checkout in flight, then applied', async () => {
				// Nothing in flight: the pre-stamping guess would drop this. The stamp says it is ours, so it waits.
				expect(
					await deliver(
						'charge.dispute.created',
						dispute({ charge: 'ch_early', payment_intent: 'pi_early', metadata: ours })
					)
				).toBe(200);
				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'pending'`
					)
				).toBe(1);
			});

			it('an event of ours that throws while applying answers non-2xx, and succeeds on the retry', async () => {
				const { totalMinor } = await startCheckout();
				expect(await payTheSession(totalMinor)).toBe(200);
				await sql`CREATE OR REPLACE FUNCTION fail_boom_dispute() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$ LANGUAGE plpgsql`;
				await sql`CREATE TRIGGER fail_boom_dispute BEFORE INSERT ON order_balance_hold FOR EACH ROW WHEN (NEW.stripe_object_id = 'dp_boom') EXECUTE FUNCTION fail_boom_dispute()`;
				await sql`ALTER TABLE order_balance_hold ENABLE ALWAYS TRIGGER fail_boom_dispute`;
				vi.spyOn(console, 'error').mockImplementation(() => {});
				const boom = dispute({
					id: 'dp_boom',
					charge: 'ch_early',
					payment_intent: 'pi_early',
					amount: totalMinor,
					metadata: ours
				});

				expect(await deliver('charge.dispute.created', boom, { id: 'evt_boom' })).toBe(500);
				expect(await count(sql`SELECT count(*)::int AS n FROM order_balance_hold`)).toBe(0);

				await sql`DROP TRIGGER fail_boom_dispute ON order_balance_hold`;
				expect(await deliver('charge.dispute.created', boom, { id: 'evt_boom' })).toBe(200);
				expect(await count(sql`SELECT count(*)::int AS n FROM order_balance_hold`)).toBe(1);
			});

			it('an early dispute for an Aevani order that pre-dates stamping is still parked, then applied with the order', async () => {
				const { totalMinor } = await startCheckout();
				// Created in 2023, long before stamping: unstamped, unknown locally, in-flight guess says ours.
				hoisted.retrieve.mockResolvedValue({
					id: 'pi_early',
					created: 1_700_000_000,
					metadata: {}
				});
				const early = (status: string, extra: Record<string, unknown> = {}) =>
					dispute({
						id: 'dp_early',
						charge: 'ch_early',
						payment_intent: 'pi_early',
						amount: totalMinor,
						status,
						...extra
					});

				expect(await deliver('charge.dispute.created', early('needs_response'))).toBe(200);
				expect(
					await deliver(
						'charge.dispute.closed',
						early('lost', { balance_transactions: [{ fee: 1500 }] })
					)
				).toBe(200);
				expect(await count(sql`SELECT count(*)::int AS n FROM "order"`)).toBe(0);
				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'pending'`
					)
				).toBe(2);

				expect(await payTheSession(totalMinor)).toBe(200);

				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'reversed' AND reason_code = 'chargeback'`
					)
				).toBe(1);
				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM pending_money_event WHERE status = 'applied'`
					)
				).toBe(2);
			});
		});

		describe('test and live mode', () => {
			it('an event from the other mode is acknowledged and ignored; the same event in our mode applies', async () => {
				const { totalMinor } = await startCheckout();
				expect(await payTheSession(totalMinor)).toBe(200);
				const refund = {
					id: 'ch_early',
					payment_intent: 'pi_early',
					amount_refunded: totalMinor,
					metadata: { eb_brand: 'aevani' }
				};
				vi.spyOn(console, 'info').mockImplementation(() => {});
				const reversals = () =>
					count(
						sql`SELECT count(*)::int AS n FROM seller_earning_event WHERE event_type = 'reversed'`
					);

				// The key is a test key, so a live event is not ours to act on.
				expect(await deliver('charge.refunded', refund, { livemode: true })).toBe(200);
				expect(await reversals()).toBe(0);
				expect(
					await count(
						sql`SELECT count(*)::int AS n FROM stripe_webhook_event WHERE event_type = 'charge.refunded'`
					)
				).toBe(0);

				expect(await deliver('charge.refunded', refund, { livemode: false })).toBe(200);
				expect(await reversals()).toBe(1);
			});
		});
	}
);
