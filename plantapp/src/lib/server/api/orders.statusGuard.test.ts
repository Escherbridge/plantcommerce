import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Admin order status changes through the tRPC procedure, on real Postgres. Skipped without FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$env/dynamic/private', () => ({ env: { AFFILIATE_LEDGER_ENABLED: 'true' } }));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 5, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

describe.skipIf(!databaseUrl)('admin order status guard', { timeout: 30_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];

	beforeEach(async () => {
		vi.resetModules();
		sql = (await import('$lib/server/db')).sqlClient;
		await sql.unsafe(`TRUNCATE "order" CASCADE`);
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	const callerFor = async () => {
		const { ordersRouter } = await import('./orders');
		return ordersRouter.createCaller({
			event: {} as never,
			user: { id: 'admin', role: 'admin' } as never,
			session: { id: 's' } as never
		});
	};
	const insertOrder = async (status: string) =>
		(
			await sql`INSERT INTO "order" (order_number, total_amount, subtotal_amount, customer_email, status)
				VALUES (${'A-' + status}, '10.00', '10.00', 'c@example.com', ${status}) RETURNING id`
		)[0].id as number;

	it.each(['refunded', 'cancelled'])('a %s order cannot be moved to shipped', async (status) => {
		const id = await insertOrder(status);
		const caller = await callerFor();
		await expect(caller.updateOrderStatus({ orderId: id, status: 'shipped' })).rejects.toThrow(
			/cannot change status/
		);
		expect((await sql`SELECT status FROM "order" WHERE id = ${id}`)[0].status).toBe(status);
	});

	it('a confirmed order still ships', async () => {
		const id = await insertOrder('confirmed');
		await (await callerFor()).updateOrderStatus({ orderId: id, status: 'shipped' });
		expect((await sql`SELECT status FROM "order" WHERE id = ${id}`)[0].status).toBe('shipped');
	});
});
