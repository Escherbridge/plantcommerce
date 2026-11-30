import { createHmac } from 'node:crypto';
import Stripe from 'stripe';
import { isRedirect } from '@sveltejs/kit';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createConnectStripeFake,
	type FakeConnectStripe
} from '$lib/server/services/connectStripeFake';

// Payout setup and readiness the way sellers, affiliates and the admin meet them: the page actions, the signed
// Connect webhook route, and the seller / affiliate / admin pages, on real Postgres. Only Stripe is fake, and the fake
// refuses the v2 and platform-liable shapes real Stripe refused (see src/lib/server/AGENTS.md "Connected accounts").
// Skipped without FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

const hoisted = vi.hoisted(() => ({ stripe: null as unknown }));
const CONNECT_SECRET = 'whsec_connect_flow_test';
vi.mock('$env/dynamic/private', () => ({
	env: {
		CONNECT_ONBOARDING_ENABLED: 'true',
		STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect_flow_test'
	}
}));
vi.mock('$lib/server/stripe', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/stripe')>()),
	getStripeClient: () => hoisted.stripe
}));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 5, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

describe.skipIf(!databaseUrl)('payout setup and readiness', { timeout: 60_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
	let fake: FakeConnectStripe;
	let eventCounter = 0;
	const signing = new Stripe('sk_test_signing_only');

	beforeEach(async () => {
		vi.resetModules();
		fake = createConnectStripeFake();
		hoisted.stripe = { ...fake.client, webhooks: signing.webhooks };
		sql = (await import('$lib/server/db')).sqlClient;
		await sql.unsafe(
			`TRUNCATE "user", seller, seller_application, affiliate, payout_account, stripe_webhook_event CASCADE`
		);
		await sql`INSERT INTO "user" (id, username, email, password_hash, role) VALUES
			('seller-user', 'northglass', 'seller@example.com', 'x', 'seller'),
			('aff-user', 'affiliate1', 'aff@example.com', 'x', 'affiliate')`;
		await sql`INSERT INTO seller_application (name, email, business_name, offerings, location, message)
			VALUES ('Pat Grower', 'Seller@Example.com', 'North Glasshouse', 'ferns', 'Oregon', 'hello')`;
		await sql`INSERT INTO affiliate (user_id, affiliate_code, status, is_active) VALUES ('aff-user', 'AFF1', 'active', true)`;
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	const sellerUser = { id: 'seller-user', email: 'seller@example.com', role: 'seller' };
	const affiliateUser = { id: 'aff-user', email: 'aff@example.com', role: 'affiliate' };

	/** Submits a page action; returns the redirect target, or the action's own result. */
	async function submit(
		page: 'seller' | 'affiliate',
		action: 'setup' | 'dashboard'
	): Promise<{ redirect: string } | { notice: string }> {
		const route =
			page === 'seller'
				? await import('./seller/payouts/+page.server')
				: await import('./affiliate/settings/+page.server');
		const path = page === 'seller' ? '/seller/payouts' : '/affiliate/settings';
		try {
			return (await route.actions[action]({
				locals: { user: page === 'seller' ? sellerUser : affiliateUser },
				url: new URL(`http://localhost:5173${path}?/${action}`),
				request: new Request(`http://localhost:5173${path}?/${action}`, { method: 'POST' })
			} as never)) as { notice: string };
		} catch (thrown) {
			if (isRedirect(thrown)) return { redirect: thrown.location };
			throw thrown;
		}
	}

	async function pageStatus(page: 'seller' | 'affiliate'): Promise<string> {
		const route =
			page === 'seller'
				? await import('./seller/payouts/+page.server')
				: await import('./affiliate/settings/+page.server');
		const data = (await route.load({
			locals: { user: page === 'seller' ? sellerUser : affiliateUser },
			url: new URL('http://localhost:5173/x')
		} as never)) as { payoutStatus: string };
		return data.payoutStatus;
	}

	async function adminStillSettingUp(): Promise<string[]> {
		const { load } = await import('./admin/payouts/+page.server');
		const data = (await load({ locals: { user: { id: 'admin', role: 'admin' } } } as never)) as {
			accountsNeedingSetup: { ownerType: string }[];
		};
		return data.accountsNeedingSetup.map((account) => account.ownerType);
	}

	/** A signed account.updated through the real Connect webhook route; returns the HTTP status. */
	async function deliverAccountUpdated(
		account: Record<string, unknown>,
		stripeAccountId: string
	): Promise<number> {
		eventCounter += 1;
		const payload = JSON.stringify({
			id: `evt_connect_${eventCounter}`,
			object: 'event',
			type: 'account.updated',
			livemode: false,
			account: stripeAccountId,
			data: { object: { id: stripeAccountId, object: 'account', ...account } }
		});
		const timestamp = Math.floor(Date.now() / 1000);
		const route = await import('./api/webhooks/stripe/connect/+server');
		const request = new Request('http://localhost/api/webhooks/stripe/connect', {
			method: 'POST',
			headers: {
				// Stripe's scheme: t=<seconds>,v1=HMAC-SHA256(secret, "<t>.<payload>").
				'stripe-signature': `t=${timestamp},v1=${createHmac('sha256', CONNECT_SECRET)
					.update(`${timestamp}.${payload}`)
					.digest('hex')}`
			},
			body: payload
		});
		try {
			return (await route.POST({ request } as never)).status;
		} catch (thrown) {
			return (thrown as { status: number }).status;
		}
	}

	const ready = {
		country: 'US',
		capabilities: { transfers: 'active' },
		requirements: { currently_due: [] }
	};

	it('a seller starts payout setup and Stripe receives the Stripe-managed-risk v1 account', async () => {
		const result = await submit('seller', 'setup');

		expect(result).toEqual({ redirect: 'https://connect.stripe.test/setup/acct_fake_1' });
		const [payoutAccount] = await sql`SELECT id, stripe_account_id, country FROM payout_account`;
		expect(payoutAccount).toMatchObject({ stripe_account_id: 'acct_fake_1', country: 'US' });
		expect(fake.accounts).toHaveLength(1);
		expect(fake.accounts[0].params).toEqual({
			country: 'US',
			controller: {
				stripe_dashboard: { type: 'express' },
				requirement_collection: 'stripe',
				losses: { payments: 'stripe' },
				fees: { payer: 'application' }
			},
			capabilities: { transfers: { requested: true } },
			metadata: {
				payout_account_id: payoutAccount.id,
				owner_type: 'seller',
				eb_brand: 'aevani',
				eb_ref: `payout_account:${payoutAccount.id}`,
				eb_kind: 'connect_account'
			}
		});
		expect(fake.accountLinkCalls).toEqual([
			{
				account: 'acct_fake_1',
				type: 'account_onboarding',
				refresh_url: 'http://localhost:5173/seller/payouts/refresh',
				return_url: 'http://localhost:5173/seller/payouts/return'
			}
		]);
		expect(fake.v2Calls).toEqual({ create: [], accountLink: [] });
		expect(await pageStatus('seller')).toBe('setting_up');
	});

	it('a seller is named by their username, and an application by a stranger under their email changes nothing', async () => {
		// /sell needs no login: anyone can submit an application under any email address.
		await sql`INSERT INTO seller_application (name, email, business_name, offerings, location, message)
			VALUES ('Mallory', 'seller@example.com', 'Totally Official Store', 'x', 'y', 'z')`;
		await submit('seller', 'setup');
		const [seller] = await sql`SELECT display_name FROM seller`;
		expect(seller.display_name).toBe('northglass');
	});

	it('a retried setup reuses the same account, even when the first attach was lost', async () => {
		const first = await submit('seller', 'setup');
		const second = await submit('seller', 'setup');
		expect(second).toEqual(first);
		expect(fake.accounts).toHaveLength(1);

		// The create reached Stripe but the account id was never saved: the retry gets the same account back.
		await sql`UPDATE payout_account SET stripe_account_id = NULL`;
		expect(await submit('seller', 'setup')).toEqual(first);
		expect(fake.accounts).toHaveLength(1);
		const [row] = await sql`SELECT stripe_account_id FROM payout_account`;
		expect(row.stripe_account_id).toBe('acct_fake_1');
	});

	it('a lost attach after the idempotency window adopts the account Stripe already has', async () => {
		const first = await submit('seller', 'setup');
		await sql`UPDATE payout_account SET stripe_account_id = NULL`;
		fake.forgetIdempotencyKeys();
		expect(await submit('seller', 'setup')).toEqual(first);
		expect(fake.accounts).toHaveLength(1);
		const [row] = await sql`SELECT stripe_account_id FROM payout_account`;
		expect(row.stripe_account_id).toBe('acct_fake_1');
	});

	it.each(['seller', 'affiliate'] as const)(
		'returning from onboarding reads the account from Stripe when no webhook arrived (%s)',
		async (page) => {
			await submit(page, 'setup');
			fake.report('acct_fake_1', { id: 'acct_fake_1', object: 'account', ...ready });
			expect(await adminStillSettingUp()).toEqual([page]);

			const route =
				page === 'seller'
					? await import('./seller/payouts/return/+page.server')
					: await import('./affiliate/payouts/return/+page.server');
			const data = (await route.load({
				locals: { user: page === 'seller' ? sellerUser : affiliateUser }
			} as never)) as { payoutStatus: string };

			expect(data.payoutStatus).toBe('ready');
			expect(fake.retrieveCalls).toEqual(['acct_fake_1']);
			expect(await adminStillSettingUp()).toEqual([]);
		}
	);

	it('the payout page catches up on its own once the account has gone quiet, and not before', async () => {
		await submit('seller', 'setup');
		fake.report('acct_fake_1', { id: 'acct_fake_1', object: 'account', ...ready });
		expect(await pageStatus('seller')).toBe('setting_up');
		expect(fake.retrieveCalls).toEqual([]);

		await sql`UPDATE payout_account SET updated_at = now() - interval '5 minutes'`;
		expect(await pageStatus('seller')).toBe('ready');
		expect(fake.retrieveCalls).toEqual(['acct_fake_1']);
	});

	it('the Express dashboard link opens for an account that was set up', async () => {
		await submit('seller', 'setup');
		expect(await submit('seller', 'dashboard')).toEqual({
			redirect: 'https://connect.stripe.test/express/acct_fake_1'
		});
	});

	it.each([
		['seller', 'seller'],
		['affiliate', 'affiliate']
	] as const)(
		'a %s account reported ready shows as ready and leaves the admin "still setting up" list',
		async (page, ownerType) => {
			await submit(page, 'setup');
			expect(await pageStatus(page)).toBe('setting_up');
			expect(await adminStillSettingUp()).toEqual([ownerType]);

			expect(await deliverAccountUpdated(ready, 'acct_fake_1')).toBe(200);

			expect(await pageStatus(page)).toBe('ready');
			expect(await adminStillSettingUp()).toEqual([]);
			const [row] = await sql`SELECT transfers_active, requirements_due FROM payout_account`;
			expect(row).toMatchObject({ transfers_active: true, requirements_due: false });
		}
	);

	it('an affiliate account is created with the affiliate owner type', async () => {
		await submit('affiliate', 'setup');
		expect((fake.accounts[0].params.metadata as Record<string, string>).owner_type).toBe(
			'affiliate'
		);
	});

	it.each([
		['something is still due', { ...ready, requirements: { currently_due: ['external_account'] } }],
		[
			'Stripe disabled it',
			{ ...ready, requirements: { currently_due: [], disabled_reason: 'requirements.past_due' } }
		],
		['transfers is still pending', { ...ready, capabilities: { transfers: 'pending' } }]
	])('an account is not ready while %s', async (_label, report) => {
		await submit('seller', 'setup');
		expect(await deliverAccountUpdated(report, 'acct_fake_1')).toBe(200);
		expect(await pageStatus('seller')).toBe('setting_up');
		expect(await adminStillSettingUp()).toEqual(['seller']);
	});
});
