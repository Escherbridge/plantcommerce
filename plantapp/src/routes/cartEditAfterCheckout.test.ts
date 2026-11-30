import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCheckoutRequest, newCheckoutAttemptKey } from '$lib/commerce/checkoutRequest';

// A cart edited after checkout started: the browser edits through the cart tRPC router and checks out through
// POST /api/checkout, on real Postgres. Only Stripe is fake. Skipped without FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$app/environment', () => ({
	dev: true,
	building: false,
	browser: false,
	version: 'test'
}));
vi.mock('$env/dynamic/private', () => ({ env: { SECURE_CHECKOUT_ENABLED: 'true' } }));
vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_BASE_URL: 'http://localhost:5173' } }));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 5, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

/** The Stripe edge: Checkout Sessions live in memory, and one can be made to refuse expiry (already paid). */
const sessions = new Map<string, Record<string, unknown>>();
const stripeBehaviour = { refuseExpiry: false };
vi.mock('$lib/server/services/stripeCheckout', () => ({
	StripeCheckoutService: {
		createCheckoutSession: async (params: {
			draftReference: string;
			currency: string;
			expiresAt: Date;
			lineItems: { unitPriceMinor: number; quantity: number }[];
		}) => {
			const id = `cs_cart_${sessions.size + 1}`;
			const session = {
				id,
				mode: 'payment',
				status: 'open',
				url: `https://checkout.stripe.test/${id}`,
				currency: params.currency,
				expires_at: Math.floor(params.expiresAt.getTime() / 1000),
				amount_total: params.lineItems.reduce(
					(sum, item) => sum + item.unitPriceMinor * item.quantity,
					0
				),
				metadata: { checkout_draft_reference: params.draftReference },
				payment_status: 'unpaid'
			};
			sessions.set(id, session);
			return session;
		},
		getCheckoutSession: async (id: string) => sessions.get(id),
		expireCheckoutSession: async (id: string) => {
			if (stripeBehaviour.refuseExpiry) {
				throw new Error('Only open sessions can be expired.');
			}
			const session = { ...sessions.get(id), status: 'expired' };
			sessions.set(id, session);
			return session;
		}
	},
	buildCheckoutSessionCreateParams: () => ({})
}));

describe.skipIf(!databaseUrl)('a cart edited after checkout started', { timeout: 60_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
	const user = { id: 'buyer', emailVerified: true, role: 'customer' };

	beforeEach(async () => {
		vi.resetModules();
		sessions.clear();
		stripeBehaviour.refuseExpiry = false;
		({ sqlClient: sql } = await import('$lib/server/db'));
		await sql.unsafe(
			`TRUNCATE "order", order_item, product, product_category, cart, cart_item, "user", checkout_draft,
			 checkout_draft_item, checkout_payment_attempt, checkout_inventory_reservation, stripe_webhook_event CASCADE`
		);
		await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('buyer', 'buyer', 'buyer@example.com', 'x')`;
		await sql`INSERT INTO product_category (id, name, slug) VALUES (1, 'Plants', 'plants')`;
		await sql`INSERT INTO product (id, name, slug, sku, price, category_id, track_inventory, stock_quantity, coming_soon)
			VALUES (1, 'Fern', 'fern', 'fern-1', '25.00', 1, true, 10, false)`;
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	const cookies = { get: () => undefined, getAll: () => [], set: () => {}, delete: () => {} };

	async function cartCaller() {
		const { cartRouter } = await import('$lib/server/api/cart');
		return cartRouter.createCaller({
			event: { cookies } as never,
			user: user as never,
			session: { id: 's' } as never
		});
	}

	async function checkout(): Promise<{ status: number; body: { url?: string; message?: string } }> {
		const { POST } = await import('./api/checkout/+server');
		const url = new URL('http://localhost:5173/api/checkout');
		try {
			const response = await POST({
				request: new Request(url, buildCheckoutRequest(newCheckoutAttemptKey())),
				url,
				cookies,
				locals: { user, session: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			return { status: response.status, body: await response.json() };
		} catch (thrown) {
			const refusal = thrown as { status: number; body: { message: string } };
			return { status: refusal.status, body: { message: refusal.body.message } };
		}
	}

	const lineQuantity = async () =>
		(
			await sql`SELECT d.status, i.quantity::int AS quantity FROM checkout_draft d
			JOIN checkout_draft_item i ON i.draft_id = d.id ORDER BY d.created_at`
		).map((row) => ({
			status: row.status as string,
			quantity: row.quantity as number
		}));

	it('expires the old session at Stripe, and the next checkout charges the current cart', async () => {
		const cart = await cartCaller();
		await cart.addItem({ productId: 1, quantity: 3 });
		const first = await checkout();
		expect(first.status).toBe(200);
		expect(first.body.url).toBe('https://checkout.stripe.test/cs_cart_1');
		const threeChargedMinor = sessions.get('cs_cart_1')!.amount_total as number;
		const [{ reserved }] =
			await sql`SELECT reserved_quantity::int AS reserved FROM product WHERE id = 1`;
		expect(reserved).toBe(3);

		// The shopper goes back to the cart and drops to one plant while the first Checkout page is still open.
		const [item] = await sql`SELECT id FROM cart_item`;
		await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

		expect(sessions.get('cs_cart_1')!.status).toBe('expired');
		expect(await lineQuantity()).toEqual([{ status: 'expired', quantity: 3 }]);
		const [{ released }] =
			await sql`SELECT reserved_quantity::int AS released FROM product WHERE id = 1`;
		expect(released).toBe(0);

		const second = await checkout();
		expect(second.status).toBe(200);
		expect(second.body.url).toBe('https://checkout.stripe.test/cs_cart_2');
		expect(sessions.get('cs_cart_2')!.status).toBe('open');
		expect(sessions.get('cs_cart_2')!.amount_total).toBeLessThan(threeChargedMinor);
		expect(await lineQuantity()).toEqual([
			{ status: 'expired', quantity: 3 },
			{ status: 'checkout_created', quantity: 1 }
		]);
	});

	it('refuses to hand back the stale session when Stripe will not expire it', async () => {
		const cart = await cartCaller();
		await cart.addItem({ productId: 1, quantity: 3 });
		await checkout();

		// The first session was already paid, so Stripe refuses to expire it.
		stripeBehaviour.refuseExpiry = true;
		sessions.set('cs_cart_1', {
			...sessions.get('cs_cart_1'),
			status: 'complete',
			payment_status: 'paid'
		});
		const [item] = await sql`SELECT id FROM cart_item`;
		await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

		const retry = await checkout();
		expect(retry.status).toBe(400);
		expect(retry.body.message).toMatch(/still being confirmed/);
		expect(sessions.size).toBe(1);
		expect(await lineQuantity()).toEqual([{ status: 'checkout_created', quantity: 3 }]);
	});
});
