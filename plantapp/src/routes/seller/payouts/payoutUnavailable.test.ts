import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { load } from './+page.server';
import PayoutsPage from './+page.svelte';

// Seller payout setup while no payment provider is connected: the page renders, says so, and links nowhere.
const event = (user: { id: string; role: string } | null) =>
	({ locals: { user }, url: new URL('http://localhost/seller/payouts') }) as never;

describe('seller payouts page', () => {
	it('renders the unavailable state for a signed-in seller, with no setup form or outside link', async () => {
		const data = await load(event({ id: 's1', role: 'seller' }));
		const { body } = render(PayoutsPage, { props: { data } as never });

		expect(body).toContain('Payout setup is not available yet.');
		expect(body).not.toContain('<form');
		expect(body).not.toMatch(/stripe/i);
	});

	it.each([
		['a signed-out visitor', null, '/login?redirect=%2Fseller%2Fpayouts'],
		['a customer', { id: 'c1', role: 'customer' }, '/']
	])('%s is sent away instead of seeing the page', async (_label, user, location) => {
		await expect(load(event(user))).rejects.toMatchObject({ status: 303, location });
	});
});
