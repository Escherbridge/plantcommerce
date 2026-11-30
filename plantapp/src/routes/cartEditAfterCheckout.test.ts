import { randomUUID } from 'node:crypto';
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
let runTag = '';
const sessionId = (n: number) => `cs_cart_${runTag}_${n}`;
vi.mock('$lib/server/services/stripeCheckout', () => ({
	StripeCheckoutService: {
		createCheckoutSession: async (params: {
			draftReference: string;
			currency: string;
			expiresAt: Date;
			lineItems: { unitPriceMinor: number; quantity: number }[];
		}) => {
			const id = sessionId(sessions.size + 1);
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
	// Every id is unique to this run, so the file is safe next to others on one shared database.
	let user: { id: string; emailVerified: boolean; role: string };
	let productId: number;

	beforeEach(async () => {
		vi.resetModules();
		sessions.clear();
		stripeBehaviour.refuseExpiry = false;
		({ sqlClient: sql } = await import('$lib/server/db'));
		const run = randomUUID().slice(0, 8);
		runTag = run;
		const numeric = 1_000_000 + Math.floor(Math.random() * 8_000_000);
		user = { id: `buyer-${run}`, emailVerified: true, role: 'customer' };
		productId = numeric;
		await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES (${user.id}, ${user.id}, ${user.id + '@example.com'}, 'x')`;
		await sql`INSERT INTO product_category (id, name, slug) VALUES (${numeric}, ${'Plants ' + run}, ${'plants-' + run})`;
		await sql`INSERT INTO product (id, name, slug, sku, price, category_id, track_inventory, stock_quantity, coming_soon)
			VALUES (${numeric}, ${'Fern ' + run}, ${'fern-' + run}, ${'fern-' + run}, '25.00', ${numeric}, true, 10, false)`;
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
			JOIN checkout_draft_item i ON i.draft_id = d.id WHERE d.user_id = ${user.id} ORDER BY d.created_at`
		).map((row) => ({
			status: row.status as string,
			quantity: row.quantity as number
		}));

	it('expires the old session at Stripe, and the next checkout charges the current cart', async () => {
		const cart = await cartCaller();
		await cart.addItem({ productId, quantity: 3 });
		const first = await checkout();
		expect(first.status).toBe(200);
		expect(first.body.url).toBe(`https://checkout.stripe.test/${sessionId(1)}`);
		const threeChargedMinor = sessions.get(sessionId(1))!.amount_total as number;
		const [{ reserved }] =
			await sql`SELECT reserved_quantity::int AS reserved FROM product WHERE id = ${productId}`;
		expect(reserved).toBe(3);

		// The shopper goes back to the cart and drops to one plant while the first Checkout page is still open.
		const [item] = await sql`SELECT id FROM cart_item WHERE product_id = ${productId}`;
		await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

		expect(sessions.get(sessionId(1))!.status).toBe('expired');
		expect(await lineQuantity()).toEqual([{ status: 'expired', quantity: 3 }]);
		const [{ released }] =
			await sql`SELECT reserved_quantity::int AS released FROM product WHERE id = ${productId}`;
		expect(released).toBe(0);

		const second = await checkout();
		expect(second.status).toBe(200);
		expect(second.body.url).toBe(`https://checkout.stripe.test/${sessionId(2)}`);
		expect(sessions.get(sessionId(2))!.status).toBe('open');
		expect(sessions.get(sessionId(2))!.amount_total).toBeLessThan(threeChargedMinor);
		expect(await lineQuantity()).toEqual([
			{ status: 'expired', quantity: 3 },
			{ status: 'checkout_created', quantity: 1 }
		]);
	});

	it('refuses to hand back the stale session when Stripe will not expire it', async () => {
		const cart = await cartCaller();
		await cart.addItem({ productId, quantity: 3 });
		await checkout();

		// The first session was already paid, so Stripe refuses to expire it.
		stripeBehaviour.refuseExpiry = true;
		sessions.set(sessionId(1), {
			...sessions.get(sessionId(1)),
			status: 'complete',
			payment_status: 'paid'
		});
		const [item] = await sql`SELECT id FROM cart_item WHERE product_id = ${productId}`;
		await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

		const retry = await checkout();
		expect(retry.status).toBe(400);
		expect(retry.body.message).toMatch(/still being confirmed/);
		expect(sessions.size).toBe(1);
		expect(await lineQuantity()).toEqual([{ status: 'checkout_created', quantity: 3 }]);
	});

	/** Rewinds the first attempt to how an earlier checkout can be left behind. */
	async function leaveFirstAttempt(state: {
		attempt: string;
		draft: string;
		noSession?: boolean;
		ageMinutes?: number;
	}) {
		await sql`UPDATE checkout_payment_attempt SET status = ${state.attempt},
			stripe_session_id = CASE WHEN ${state.noSession ?? false} THEN NULL ELSE stripe_session_id END,
			updated_at = now() - make_interval(mins => ${state.ageMinutes ?? 0})
			WHERE draft_id IN (SELECT id FROM checkout_draft WHERE user_id = ${user.id})`;
		await sql`UPDATE checkout_draft SET status = ${state.draft} WHERE user_id = ${user.id}`;
	}

	it.each([
		['in flight (a minute old)', 1, 400],
		['abandoned (ten minutes old, no session was ever recorded)', 10, 200]
	])(
		'a session create that failed ambiguously, %s, only blocks until it is abandoned',
		async (_label, ageMinutes, expectedStatus) => {
			const cart = await cartCaller();
			await cart.addItem({ productId, quantity: 3 });
			await checkout();
			await leaveFirstAttempt({
				attempt: 'pending_session',
				draft: 'pending_session',
				noSession: true,
				ageMinutes
			});
			const [item] = await sql`SELECT id FROM cart_item WHERE product_id = ${productId}`;
			await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

			const retry = await checkout();
			expect(retry.status).toBe(expectedStatus);
			if (expectedStatus === 200) {
				expect((await lineQuantity()).at(-1)).toEqual({ status: 'checkout_created', quantity: 1 });
			} else {
				expect(retry.body.message).toMatch(/still being confirmed/);
			}
		}
	);

	it('a draft past its own expiry never blocks, even when its session create is still pending', async () => {
		const cart = await cartCaller();
		await cart.addItem({ productId, quantity: 3 });
		await checkout();
		await leaveFirstAttempt({
			attempt: 'pending_session',
			draft: 'pending_session',
			noSession: true
		});
		await sql`UPDATE checkout_draft SET expires_at = now() - interval '1 minute' WHERE user_id = ${user.id}`;
		const [item] = await sql`SELECT id FROM cart_item WHERE product_id = ${productId}`;
		await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

		expect((await checkout()).status).toBe(200);
	});

	it.each([
		['fulfilled', 'paid', 'fulfilled', 200, undefined],
		['paid, not yet fulfilled', 'paid', 'paid', 400, /already been paid/],
		['quarantined', 'quarantined', 'quarantined', 400, /reconciliation/]
	] as const)(
		'an earlier attempt that is %s: the later cart checks out only when nothing is unresolved',
		async (_label, attempt, draft, expectedStatus, message) => {
			const cart = await cartCaller();
			await cart.addItem({ productId, quantity: 3 });
			await checkout();
			await leaveFirstAttempt({ attempt, draft });
			await cart.addItem({ productId, quantity: 1 });

			const retry = await checkout();
			expect(retry.status).toBe(expectedStatus);
			if (message) expect(retry.body.message).toMatch(message);
		}
	);
});
