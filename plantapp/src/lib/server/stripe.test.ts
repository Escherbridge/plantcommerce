import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));

import {
	STRIPE_API_VERSION,
	assertKeyModesAgree,
	configuredStripeMode,
	getStripeClient,
	stripeKeyMode
} from './stripe';

beforeEach(() => {
	for (const key of Object.keys(mockEnv)) delete mockEnv[key];
});

describe('mode guard', () => {
	it.each([
		['sk_test_abc', 'test'],
		['rk_live_abc', 'live'],
		['pk_live_abc', 'live'],
		['whsec_abc', null],
		[undefined, null]
	])('%s names mode %s', (key, mode) => {
		expect(stripeKeyMode(key)).toBe(mode);
	});

	it('refuses a secret key and a publishable key from different modes', () => {
		mockEnv.STRIPE_SECRET_KEY = 'sk_test_abc';
		mockEnv.STRIPE_PUBLISHABLE_KEY = 'pk_live_abc';
		expect(() => getStripeClient()).toThrow(/disagree on mode/);
	});

	it('starts with matching keys, with only the secret key, and reads the mode without throwing when nothing is set', () => {
		expect(configuredStripeMode()).toBeNull();
		expect(() => assertKeyModesAgree(undefined, undefined)).not.toThrow();
		mockEnv.STRIPE_SECRET_KEY = 'sk_test_abc';
		expect(getStripeClient()).toBeDefined();
		mockEnv.STRIPE_PUBLISHABLE_KEY = 'pk_test_abc';
		expect(getStripeClient()).toBeDefined();
		expect(configuredStripeMode()).toBe('test');
	});
});

describe('API version', () => {
	it("equals the installed SDK's own default", () => {
		const sdk = readFileSync(
			join(import.meta.dirname, '..', '..', '..', 'node_modules', 'stripe', 'esm', 'apiVersion.js'),
			'utf8'
		);
		expect(/ApiVersion = '([^']+)'/.exec(sdk)?.[1]).toBe(STRIPE_API_VERSION);
	});
});
