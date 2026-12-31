import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ db: {}, sqlClient: null }));

const attribution = vi.hoisted(() => ({ enabled: false }));
vi.mock('$lib/server/affiliateAttribution', () => ({
	isAffiliateAttributionEnabled: () => attribution.enabled
}));

vi.mock('$app/stores', () => ({
	page: {
		subscribe: (run: (value: unknown) => void) => (
			run({ url: new URL('https://aevani.com/affiliate/join') }),
			() => {}
		)
	}
}));

const store = vi.hoisted(() => ({ rows: [] as { userId: string }[] }));
vi.mock('$lib/server/services/affiliate', () => ({
	default: {
		createOrGetAffiliate: async (userId: string) => {
			const affiliate = { id: store.rows.length + 1, userId, status: 'pending', isActive: false };
			store.rows.push(affiliate);
			return { created: true, affiliate };
		}
	},
	AffiliateAccessError: class extends Error {},
	isActiveApprovedAffiliate: () => false
}));
vi.mock('$lib/server/catalogTruth/publicCatalog', () => ({
	getPublicCatalogAvailability: () => ({ status: 'available', reason: null })
}));

import { affiliateRouter } from '$lib/server/api/affiliate';
import JoinPage from './+page.svelte';
import { load } from './+page.server';

async function renderJoin(enabled: boolean): Promise<string> {
	attribution.enabled = enabled;
	const serverData = await (load as () => Promise<Record<string, unknown>>)();
	const data = { ...serverData, user: null, affiliate: null };
	return render(JoinPage, { props: { data: data as never } }).body;
}

describe('affiliate join page', () => {
	it('shows the closed notice and no apply calls to action while the program is closed', async () => {
		const body = await renderJoin(false);

		expect(body).toContain('The referral program is not open.');
		expect(body).not.toMatch(/Create an account|>Sign in</);
		expect(body).not.toContain('Affiliate application');
	});

	it('invites visitors to sign in or create an account when the program is open', async () => {
		const body = await renderJoin(true);

		expect(body).toContain('Affiliate application');
		expect(body).toContain('Create an account');
		expect(body).not.toContain('The referral program is not open.');
	});

	it('refuses the application mutation while closed and accepts it when open', async () => {
		const caller = affiliateRouter.createCaller({
			user: { id: 'user-1', role: 'customer', emailVerified: true },
			session: { id: 'session-1' },
			event: { url: new URL('https://aevani.com/affiliate/join') }
		} as never);
		const application = {
			audience: 'Garden readers',
			promotionMethod: 'website' as const,
			monthlyTraffic: 'under-1000' as const,
			whyJoin: 'I will share catalogue links.',
			agreeTerms: true as const
		};

		attribution.enabled = false;
		await expect(caller.submitApplication(application)).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: 'The referral program is not open. Applications are not being accepted.'
		});
		await expect(caller.createAffiliate({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(store.rows).toEqual([]);

		attribution.enabled = true;
		await caller.submitApplication(application);
		expect(store.rows).toHaveLength(1);
	});
});
