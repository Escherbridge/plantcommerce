import type { Cookies } from '@sveltejs/kit';
import { isHttpError } from '@sveltejs/kit';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCheckoutRequest, newCheckoutAttemptKey } from '$lib/commerce/checkoutRequest';

// Route-level checkout flows: the cart's exact request -> POST /api/checkout -> guest grant cookie -> paid webhook
// -> /checkout/success exactly as a browser sends the cookie. Only Stripe is fake. The Postgres half is skipped
// without FLOW_TEST_DATABASE_URL (see src/lib/server/AGENTS.md, "Payout flow tests").
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$app/environment', () => ({ dev: true, building: false, browser: false, version: 'test' }));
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

/** The Stripe edge: sessions live in memory. */
const sessions = new Map<string, Record<string, unknown>>();
vi.mock('$lib/server/services/stripeCheckout', () => ({
	StripeCheckoutService: {
		createCheckoutSession: async (params: {
			draftReference: string;
			currency: string;
			expiresAt: Date;
			lineItems: { unitPriceMinor: number; quantity: number }[];
		}) => {
			const id = `cs_route_${sessions.size + 1}`;
			const session = {
				id,
				mode: 'payment',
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
		expireCheckoutSession: async (id: string) => sessions.get(id)
	},
	buildCheckoutSessionCreateParams: () => ({})
}));

/** Cookies as SvelteKit hands them over: stored raw, sent URL-encoded, decoded on read. */
class BrowserJar {
	readonly stored = new Map<string, string>();
	asServerCookies(): Cookies {
		const stored = this.stored;
		return {
			get: (name: string) =>
				stored.has(name) ? decodeURIComponent(encodeURIComponent(stored.get(name)!)) : undefined,
			getAll: () => [...stored].map(([name, value]) => ({ name, value })),
			set: (name: string, value: string) => void stored.set(name, value),
			delete: (name: string) => void stored.delete(name),
			serialize: (name: string, value: string) => `${name}=${encodeURIComponent(value)}`
		} as unknown as Cookies;
	}
	/** The Cookie header the browser sends back for this jar. */
	header(): string {
		return [...this.stored]
			.map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
			.join('; ');
	}
	/** A fresh jar rebuilt from the Cookie header, i.e. what the server sees on the next request. */
	static fromHeader(header: string): BrowserJar {
		const jar = new BrowserJar();
		for (const part of header.split('; ').filter(Boolean)) {
			const [name, ...rest] = part.split('=');
			jar.stored.set(name, decodeURIComponent(rest.join('=')));
		}
		return jar;
	}
}

function checkoutEvent(jar: BrowserJar, init: RequestInit) {
	const url = new URL('http://localhost:5173/api/checkout');
	return {
		request: new Request(url, init),
		url,
		cookies: jar.asServerCookies(),
		locals: { user: null, session: null },
		getClientAddress: () => '127.0.0.1'
	};
}

async function postCheckout(event: ReturnType<typeof checkoutEvent>) {
	const { POST } = await import('./api/checkout/+server');
	return await POST(event as never);
}

async function statusOf(run: () => Promise<unknown>): Promise<{ status: number; message: string }> {
	try {
		await run();
	} catch (cause) {
		if (isHttpError(cause)) return { status: cause.status, message: cause.body.message };
		throw cause;
	}
	throw new Error('expected an HTTP error');
}

const jsonHeaders = { 'content-type': 'application/json' };

describe('POST /api/checkout request validation', () => {
	it.each([
		['an empty body (what the cart used to send)', { method: 'POST', headers: jsonHeaders }],
		['a body that is not JSON', { method: 'POST', body: '{nope', headers: jsonHeaders }],
		['JSON without a key', { method: 'POST', body: '{}', headers: jsonHeaders }],
		['JSON null', { method: 'POST', body: 'null', headers: jsonHeaders }],
		['a key that is not a string', { method: 'POST', body: '{"idempotencyKey":42}', headers: jsonHeaders }]
	])('%s is a clean 400, not a thrown parse error', async (_label, init) => {
		const { status, message } = await statusOf(() => postCheckout(checkoutEvent(new BrowserJar(), init)));
		expect(status).toBe(400);
		expect(message).toMatch(/checkout request/i);
		expect(message).not.toMatch(/unexpected end of json/i);
	});
});

describe.skipIf(!databaseUrl)('guest checkout through the routes', { timeout: 60_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
	let jar: BrowserJar;

	beforeEach(async () => {
		vi.resetModules();
		sessions.clear();
		({ sqlClient: sql } = await import('$lib/server/db'));
		await sql.unsafe(
			`TRUNCATE "order", order_item, product, product_category, cart, cart_item, checkout_draft, checkout_draft_item,
			 checkout_payment_attempt, guest_order_access_grant, checkout_inventory_reservation, stripe_webhook_event,
			 order_balance_hold, seller_earning, seller_earning_event, affiliate_commission_ledger, affiliate_commission_ledger_event CASCADE`
		);
		await sql`INSERT INTO product_category (id, name, slug) VALUES (1, 'Plants', 'plants')`;
		await sql`INSERT INTO product (id, name, slug, sku, price, category_id, track_inventory, coming_soon)
			VALUES (1, 'Fern', 'fern', 'fern-1', '25.00', 1, false, false)`;
		// The browser's guest cart cookie is minted by the same helper the adapter uses.
		jar = new BrowserJar();
		const { getOrCreateGuestCartSessionId } = await import('$lib/server/guestCart');
		const guestSessionId = getOrCreateGuestCartSessionId(jar.asServerCookies());
		const [cart] = await sql`INSERT INTO cart (session_id) VALUES (${guestSessionId}) RETURNING id`;
		await sql`INSERT INTO cart_item (cart_id, product_id, quantity, unit_price) VALUES (${cart.id}, 1, 2, '25.00')`;
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	type SuccessPage = {
		status: string;
		databaseOrder: { orderNumber: string; items: unknown[] } | null;
	};
	async function loadSuccess(reference: string, browser: BrowserJar): Promise<SuccessPage> {
		const { load } = await import('./checkout/success/+page.server');
		return (await load({
			url: new URL(`http://localhost:5173/checkout/success?draft=${reference}`),
			cookies: browser.asServerCookies(),
			locals: { user: null, session: null },
			getClientAddress: () => '127.0.0.1'
		} as never)) as SuccessPage;
	}

	it('the exact request the cart sends starts a session; the same key twice returns the same session', async () => {
		const key = newCheckoutAttemptKey();
		const first = await postCheckout(checkoutEvent(jar, buildCheckoutRequest(key)));
		const second = await postCheckout(checkoutEvent(jar, buildCheckoutRequest(key)));
		const firstBody = await first.json();
		expect(first.status).toBe(200);
		expect(firstBody.url).toMatch(/^https:\/\/checkout\.stripe\.test\/cs_route_/);
		expect((await second.json()).url).toBe(firstBody.url);
		const [{ attempts }] = await sql`SELECT count(*)::int AS attempts FROM checkout_payment_attempt`;
		expect(attempts).toBe(1);
	});

	it('a guest who paid sees their order on /checkout/success with the cookie exactly as the browser sends it', async () => {
		await postCheckout(checkoutEvent(jar, buildCheckoutRequest(newCheckoutAttemptKey())));
		const [draft] = await sql`SELECT reference FROM checkout_draft`;
		const [attempt] =
			await sql`SELECT stripe_session_id, amount_minor::int AS amount FROM checkout_payment_attempt`;
		const sessionId = attempt.stripe_session_id as string;
		const browser = () => BrowserJar.fromHeader(jar.header());

		// The grant cookie is URL-encoded on the wire; nothing in it may stop the page from recognising it.
		expect((await loadSuccess(draft.reference, browser())).status).toBe('processing');

		sessions.set(sessionId, {
			...sessions.get(sessionId),
			payment_status: 'paid',
			amount_total: attempt.amount,
			payment_intent: { id: 'pi_route_1', latest_charge: 'ch_route_1' },
			customer_details: {
				email: 'guest@example.com',
				name: 'Guest',
				address: { line1: '1 Main St', city: 'Austin', state: 'TX', postal_code: '78701', country: 'US' }
			}
		});
		const { StripeWebhookService } = await import('$lib/server/services/stripeWebhook');
		const paid = { id: 'evt_route_paid', type: 'checkout.session.completed', data: { object: { id: sessionId } } };
		expect(
			await StripeWebhookService.processVerifiedEvent(paid as never, Buffer.from(JSON.stringify(paid)))
		).toBe('processed');

		const page = await loadSuccess(draft.reference, browser());
		expect(page.status).toBe('complete');
		expect(page.databaseOrder?.orderNumber).toMatch(/^ORD-/);
		expect(page.databaseOrder?.items).toHaveLength(1);
	});

	it('a grant already issued in the padded 44-character form keeps working until it expires', async () => {
		await postCheckout(checkoutEvent(jar, buildCheckoutRequest(newCheckoutAttemptKey())));
		const [draft] = await sql`SELECT id, reference FROM checkout_draft`;
		const legacyToken = `${'A'.repeat(43)}=`;
		const { createHash } = await import('node:crypto');
		const digest = createHash('sha256')
			.update('aevani:guest-order-confirmation\0')
			.update(legacyToken)
			.digest('hex');
		await sql`UPDATE guest_order_access_grant SET token_hash = ${digest} WHERE draft_id = ${draft.id}`;
		const browser = new BrowserJar();
		browser.stored.set('aevani_order_access', legacyToken);
		const [{ id: orderId }] = await sql`INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email, checkout_draft_id)
			VALUES ('ORD-LEGACY', '50.00', '50.00', 'guest@example.com', ${draft.id}) RETURNING id`;
		expect(orderId).toBeTruthy();
		expect((await loadSuccess(draft.reference, BrowserJar.fromHeader(browser.header()))).status).toBe('complete');
	});

	it('a different browser (no cookie) is still refused', async () => {
		await postCheckout(checkoutEvent(jar, buildCheckoutRequest(newCheckoutAttemptKey())));
		const [draft] = await sql`SELECT reference FROM checkout_draft`;
		expect((await loadSuccess(draft.reference, new BrowserJar())).status).toBe('access_required');
	});
});
