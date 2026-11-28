import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The payouts page as an admin loads it, on real Postgres: a refund the system assigned itself is shown with its
// stored shipping and tax parts, not collapsed into one label; failed transfers carry their reason. Skipped
// without FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/stripe', () => ({ getStripeClient: () => ({}) }));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 5, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

describe.skipIf(!databaseUrl)('payouts console data', { timeout: 30_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];

	beforeEach(async () => {
		vi.resetModules();
		sql = (await import('$lib/server/db')).sqlClient;
		await sql.unsafe(
			`TRUNCATE "order", "user", seller, payout_account, seller_earning, seller_earning_event, payout_transfer,
			 refund_allocation, refund_allocation_line, order_balance_hold CASCADE`
		);
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	const loadAsAdmin = async () => {
		const { load } = await import('./+page.server');
		return (await load({ locals: { user: { id: 'admin', role: 'admin' } } } as never)) as {
			autoResolved: { orderNumber: string; amount: string; parts: { name: string; amount: string }[] }[];
		};
	};

	it('a $10.84 refund of $5.00 shipping and $5.84 tax lists both parts', async () => {
		const [order] = await sql`INSERT INTO "order" (order_number, total_amount, subtotal_amount, tax_amount, shipping_amount, customer_email, stripe_charge_id)
			VALUES ('A-1', '110.84', '100.00', '5.84', '5.00', 'c@example.com', 'ch_1') RETURNING id`;
		await sql`INSERT INTO refund_allocation (id, order_id, charge_id, source_key, refunded_minor, allocated_minor, shipping_allocated_minor, tax_allocated_minor, status, resolved_by, resolved_at)
			VALUES ('ra1', ${order.id}, 'ch_1', 'refund:ch_1', 1084, 1084, 500, 584, 'allocated', 'auto', now())`;
		const page = await loadAsAdmin();
		expect(page.autoResolved).toHaveLength(1);
		expect(page.autoResolved[0].amount).toBe('$10.84');
		expect(page.autoResolved[0].parts).toEqual([
			{ name: 'shipping', amount: '$5.00', minor: 500 },
			{ name: 'tax', amount: '$5.84', minor: 584 }
		]);
	});
});
