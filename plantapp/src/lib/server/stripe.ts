import Stripe from 'stripe';
import { env } from '$env/dynamic/private';

let stripeClient: Stripe | null = null;
let stripeClientKey: string | null = null;

/** The SDK's own latest version type: a bump makes the literal below fail typecheck. */
type SdkApiVersion = NonNullable<
	NonNullable<ConstructorParameters<typeof Stripe>[1]>['apiVersion']
>;

/** Equals the installed SDK's default (stripe 22.0.0, node_modules/stripe/esm/apiVersion.js). */
export const STRIPE_API_VERSION = '2026-03-25.dahlia' satisfies SdkApiVersion;

export type StripeMode = 'live' | 'test';

/** The mode a Stripe key names (`sk_`/`rk_`/`pk_` + `live`/`test`), or null for anything else. */
export function stripeKeyMode(key: string | undefined | null): StripeMode | null {
	const match = /^(?:sk|rk|pk)_(live|test)_/.exec(key?.trim() ?? '');
	return match ? (match[1] as StripeMode) : null;
}

/** The mode of the configured secret key, read without throwing (null when unset or unrecognised). */
export function configuredStripeMode(): StripeMode | null {
	return stripeKeyMode(env.STRIPE_SECRET_KEY);
}

/** Refuses a secret and publishable key from different modes. Only checks when both are set. */
export function assertKeyModesAgree(
	secretKey: string | undefined | null,
	publishableKey: string | undefined | null
): void {
	const secretMode = stripeKeyMode(secretKey);
	const publishableMode = stripeKeyMode(publishableKey);
	if (secretMode && publishableMode && secretMode !== publishableMode) {
		throw new Error(
			`Stripe keys disagree on mode: the secret key is ${secretMode}, the publishable key is ${publishableMode}`
		);
	}
}

function configuredStripeKey(): string {
	const key = env.STRIPE_SECRET_KEY?.trim();
	if (!key || key.startsWith('sk_test_placeholder') || key.startsWith('sk_test_replace')) {
		throw new Error('Stripe is unavailable because STRIPE_SECRET_KEY is not configured');
	}

	return key;
}

/** Create the Stripe client only when a configured payment path actually uses it. */
export function getStripeClient(): Stripe {
	const key = configuredStripeKey();
	assertKeyModesAgree(key, env.STRIPE_PUBLISHABLE_KEY);
	if (!stripeClient || stripeClientKey !== key) {
		stripeClient = new Stripe(key, {
			apiVersion: STRIPE_API_VERSION,
			typescript: true
		});
		stripeClientKey = key;
	}

	return stripeClient;
}
