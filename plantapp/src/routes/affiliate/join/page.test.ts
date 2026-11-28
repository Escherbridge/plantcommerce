import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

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
});
