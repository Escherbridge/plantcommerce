import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ db: {}, sqlClient: null }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/stripe', () => ({
	getStripeClient: () => {
		throw new Error('Stripe must not be called while onboarding is off');
	}
}));

import {
	beginOnboarding,
	connectOnboardingEnabled,
	connectWebhookSecret
} from './connectOnboarding';

// The account and link shapes are asserted where they matter: what the fake Stripe received, in
// src/routes/connectOnboardingFlows.test.ts.
describe('hosted Connect onboarding switch', () => {
	it('is off unless the owner turns it on', () => {
		expect(connectOnboardingEnabled({})).toBe(false);
		expect(connectOnboardingEnabled({ CONNECT_ONBOARDING_ENABLED: 'false' })).toBe(false);
		expect(connectOnboardingEnabled({ CONNECT_ONBOARDING_ENABLED: 'true' })).toBe(true);
		expect(connectWebhookSecret({})).toBeNull();
		expect(connectWebhookSecret({ STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_replace_me' })).toBeNull();
	});

	it('does not call Stripe when onboarding is off', async () => {
		await expect(
			beginOnboarding({
				enabled: false,
				userId: 'user_1',
				email: 'seller@example.com',
				role: 'seller',
				owner: 'seller',
				refreshUrl: 'https://aevani.com/seller/payouts/refresh',
				returnUrl: 'https://aevani.com/seller/payouts/return'
			})
		).resolves.toEqual({ kind: 'disabled' });
	});
});
