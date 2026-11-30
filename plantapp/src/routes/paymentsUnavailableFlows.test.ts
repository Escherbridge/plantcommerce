import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { buildCheckoutRequest, newCheckoutAttemptKey } from '$lib/commerce/checkoutRequest';

// No payment provider is connected (direct Stripe removed 2026-11-30): checkout answers "unavailable", writes
// nothing and calls nothing, while the cart keeps working. Real Postgres; skipped without FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$app/environment', () => ({
	dev: true,
	building: false,
	browser: false,
	version: 'test'
}));
// The retired release switch stays "on": it must no longer open a payment path.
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

describe.skipIf(!databaseUrl)(
	'checkout while payments are unavailable',
	{ timeout: 60_000 },
	() => {
		let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
		let user: { id: string; emailVerified: boolean; role: string };
		let productId: number;
		let outboundCalls: MockInstance<typeof fetch>;
		const cookies = { get: () => undefined, getAll: () => [], set: () => {}, delete: () => {} };

		beforeEach(async () => {
			vi.resetModules();
			({ sqlClient: sql } = await import('$lib/server/db'));
			outboundCalls = vi.spyOn(globalThis, 'fetch');
			await sql.unsafe(
				`TRUNCATE "user", product, product_category, cart, cart_item, checkout_draft, checkout_payment_attempt, "order" CASCADE`
			);
			const run = randomUUID().slice(0, 8);
			const numeric = 1_000_000 + Math.floor(Math.random() * 8_000_000);
			user = { id: `buyer-${run}`, emailVerified: true, role: 'customer' };
			productId = numeric;
			await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES (${user.id}, ${user.id}, ${user.id + '@example.com'}, 'x')`;
			await sql`INSERT INTO product_category (id, name, slug) VALUES (${numeric}, ${'Plants ' + run}, ${'plants-' + run})`;
			await sql`INSERT INTO product (id, name, slug, sku, price, category_id, track_inventory, stock_quantity, coming_soon)
			VALUES (${numeric}, ${'Fern ' + run}, ${'fern-' + run}, ${'fern-' + run}, '25.00', ${numeric}, true, 10, false)`;
		});

		afterAll(async () => {
			outboundCalls?.mockRestore();
			await sql?.end({ timeout: 2 });
		});

		async function cartCaller() {
			const { cartRouter } = await import('$lib/server/api/cart');
			return cartRouter.createCaller({
				event: { cookies } as never,
				user: user as never,
				session: { id: 's' } as never
			});
		}

		async function startCheckout(): Promise<{ status: number; message?: string }> {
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
				return { status: response.status };
			} catch (thrown) {
				const refusal = thrown as { status: number; body: { message: string } };
				return { status: refusal.status, message: refusal.body.message };
			}
		}

		const rowCount = async (table: string) =>
			Number((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0].n);

		it('a non-empty cart gets the unavailable answer, with no draft, attempt or order and no outbound call', async () => {
			const cart = await cartCaller();
			await cart.addItem({ productId, quantity: 2 });

			const result = await startCheckout();

			expect(result).toEqual({ status: 503, message: 'Payments are not available yet.' });
			expect(await rowCount('checkout_draft')).toBe(0);
			expect(await rowCount('checkout_payment_attempt')).toBe(0);
			expect(await rowCount('"order"')).toBe(0);
			expect(outboundCalls).not.toHaveBeenCalled();
		});

		it('adding, changing and removing cart items still works', async () => {
			const cart = await cartCaller();
			await cart.addItem({ productId, quantity: 3 });
			const [item] = await sql`SELECT id FROM cart_item WHERE product_id = ${productId}`;

			await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });
			expect((await sql`SELECT quantity::int AS q FROM cart_item WHERE id = ${item.id}`)[0].q).toBe(
				1
			);

			await cart.updateItemQuantity({ cartItemId: item.id, quantity: 0 });
			expect(await sql`SELECT id FROM cart_item WHERE id = ${item.id}`).toHaveLength(0);
		});

		it('a cart edit releases an earlier checkout draft that is past its expiry', async () => {
			const cart = await cartCaller();
			await cart.addItem({ productId, quantity: 3 });
			const [item] =
				await sql`SELECT id, cart_id AS "cartId" FROM cart_item WHERE product_id = ${productId}`;
			await sql`INSERT INTO checkout_draft (id, reference, user_id, source_cart_id, source_cart_updated_at, status, currency,
				subtotal_minor, tax_minor, shipping_minor, discount_minor, total_minor, snapshot_hash, expires_at)
			VALUES ('draft-old', 'ref-old', ${user.id}, ${item.cartId}, now() - interval '2 hours', 'checkout_created', 'usd',
				7500, 0, 0, 0, 7500, 'hash', now() - interval '1 hour')`;

			await cart.updateItemQuantity({ cartItemId: item.id, quantity: 1 });

			expect((await sql`SELECT status FROM checkout_draft WHERE id = 'draft-old'`)[0].status).toBe(
				'expired'
			);
		});
	}
);
