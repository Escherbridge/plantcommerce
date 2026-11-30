import Stripe from 'stripe';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The seller's "Set up payouts" and "Open payout dashboard" forms, submitted to the real page actions on real
// Postgres, while Stripe answers the way an account without Connect does. Skipped without
// FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

const stripeFake = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('$env/dynamic/private', () => ({ env: { CONNECT_ONBOARDING_ENABLED: 'true' } }));
vi.mock('$lib/server/stripe', () => ({ getStripeClient: () => stripeFake.client }));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 5, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

const stripeRefusal = (message: string) =>
	new Stripe.errors.StripeInvalidRequestError({
		type: 'invalid_request_error',
		message,
		statusCode: 400
	});

describe.skipIf(!databaseUrl)(
	'seller payout setup when Stripe refuses',
	{ timeout: 30_000 },
	() => {
		let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
		let errorLog: ReturnType<typeof vi.spyOn>;

		beforeEach(async () => {
			vi.resetModules();
			errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
			sql = (await import('$lib/server/db')).sqlClient;
			await sql.unsafe(`TRUNCATE "user", seller, payout_account CASCADE`);
			await sql`INSERT INTO "user" (id, username, email, password_hash, role) VALUES ('u1', 'seller', 'seller@example.com', 'x', 'seller')`;
		});

		afterAll(async () => {
			await sql?.end({ timeout: 2 });
		});

		const submit = async (action: 'setup' | 'dashboard') => {
			const { actions } = await import('./+page.server');
			return await actions[action]({
				locals: { user: { id: 'u1', email: 'seller@example.com', role: 'seller' } },
				url: new URL('http://localhost:5173/seller/payouts?/' + action),
				request: new Request('http://localhost:5173/seller/payouts?/' + action, { method: 'POST' })
			} as never);
		};

		it.each([
			[
				'the platform may not create these accounts',
				`This platform cannot create connected accounts (key ${['rk', 'test', 'Zy9Xw8Vu7Ts6Rq5Po4Nm'].join('_')}). Contact support.`
			],
			[
				'Connect is not signed up',
				"You can only create new accounts if you've signed up for Connect, which you can learn how to do at https://stripe.com/docs/connect."
			]
		])(
			'%s: the seller gets a plain notice, not a 500, and the reason is logged once',
			async (_label, reason) => {
				stripeFake.client = {
					accounts: {
						list: async () => ({ data: [], has_more: false }),
						create: async () => {
							throw stripeRefusal(reason);
						},
						createLoginLink: async () => ({ url: 'x' })
					},
					accountLinks: { create: async () => ({ url: 'x' }) }
				};
				const result = (await submit('setup')) as { notice: string };
				expect(result.notice).toBe('Payout setup is not available yet.');
				expect(result.notice).not.toMatch(/stripe|connect/i);
				expect(errorLog).toHaveBeenCalledTimes(1);
				expect(String(errorLog.mock.calls[0][0])).toContain(reason.slice(0, 30));
				expect(String(errorLog.mock.calls[0][0])).not.toContain('Zy9Xw8Vu7Ts6Rq5Po4Nm');
			}
		);

		it('a Stripe refusal of the dashboard link is handled the same way', async () => {
			await sql`INSERT INTO seller (id, user_id, display_name) VALUES (1, 'u1', 'Seller')`;
			await sql`INSERT INTO payout_account (id, owner_type, seller_id, stripe_account_id) VALUES ('pa1', 'seller', 1, 'acct_1')`;
			stripeFake.client = {
				accounts: {
					createLoginLink: async () => {
						throw stripeRefusal('Connect is not enabled');
					}
				}
			};
			const result = (await submit('dashboard')) as { notice: string };
			expect(result.notice).toBe('Payout setup is not available yet.');
			expect(errorLog).toHaveBeenCalledTimes(1);
		});

		it('a Stripe idempotency mismatch is not silent: setup is unavailable and the log names the error', async () => {
			stripeFake.client = {
				accounts: {
					list: async () => ({ data: [], has_more: false }),
					create: async () => {
						throw new Stripe.errors.StripeIdempotencyError({
							type: 'idempotency_error',
							code: 'idempotency_key_in_use',
							message: 'Keys for idempotent requests can only be used with the same parameters.',
							statusCode: 400
						});
					},
					createLoginLink: async () => ({ url: 'x' })
				},
				accountLinks: { create: async () => ({ url: 'x' }) }
			};
			const result = (await submit('setup')) as { notice: string };
			expect(result.notice).toBe('Payout setup is not available yet.');
			expect(String(errorLog.mock.calls[0][0])).toMatch(
				/StripeIdempotencyError idempotency_key_in_use .*same parameters/
			);
		});

		it('an error that is not Stripe is not swallowed', async () => {
			stripeFake.client = {
				accounts: {
					list: async () => ({ data: [], has_more: false }),
					create: async () => {
						throw new TypeError('our bug');
					},
					createLoginLink: async () => ({ url: 'x' })
				},
				accountLinks: { create: async () => ({ url: 'x' }) }
			};
			await expect(submit('setup')).rejects.toThrow('our bug');
		});
	}
);
