import { env } from '$env/dynamic/private';

export type AzoaEnvironment = 'test' | 'live';

export interface AzoaCommerceConfig {
	baseUrl: string;
	apiKey: string;
	subProductId: string;
	environment: AzoaEnvironment;
	webhookSecret: string;
	hostedPayoutSetupUrl: string | null;
}

export type AzoaEnvSource = Readonly<{
	AZOA_COMMERCE_ENABLED?: string;
	AZOA_API_BASE_URL?: string;
	AZOA_API_KEY?: string;
	AZOA_SUB_PRODUCT_ID?: string;
	AZOA_ENVIRONMENT?: string;
	AZOA_WEBHOOK_SECRET?: string;
	AZOA_HOSTED_PAYOUT_SETUP_URL?: string;
	[key: string]: string | undefined;
}>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function trimmed(value: string | undefined): string | null {
	const normalized = value?.trim();
	return normalized ? normalized : null;
}

function validateServiceUrl(raw: string, name: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`${name} must be a valid URL`);
	}
	if (parsed.username || parsed.password) {
		throw new Error(`${name} must not contain embedded credentials`);
	}
	const isHttps = parsed.protocol === 'https:';
	const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
	if (!isHttps && !isLoopbackHttp) {
		throw new Error(`${name} must use https:// (http:// is allowed only for loopback hosts)`);
	}
	return raw.replace(/\/+$/, '');
}

/** Return true only when AZOA_COMMERCE_ENABLED is strictly set to "true". */
export function isAzoaCommerceEnabled(source: AzoaEnvSource = env): boolean {
	return source.AZOA_COMMERCE_ENABLED === 'true';
}

/** Read the webhook HMAC secret without requiring the full commerce config. */
export function readAzoaWebhookSecret(source: AzoaEnvSource = env): string | null {
	return trimmed(source.AZOA_WEBHOOK_SECRET);
}

/**
 * Read and validate the AZOA commerce configuration.
 * Returns null without throwing when AZOA_COMMERCE_ENABLED is unset or not "true".
 * Throws with a descriptive message when enabled but required values are missing or invalid.
 */
export function readAzoaCommerceConfig(source: AzoaEnvSource = env): AzoaCommerceConfig | null {
	if (!isAzoaCommerceEnabled(source)) {
		return null;
	}

	const rawBaseUrl = trimmed(source.AZOA_API_BASE_URL);
	if (!rawBaseUrl) {
		throw new Error('AZOA_API_BASE_URL is required when AZOA_COMMERCE_ENABLED=true');
	}
	const baseUrl = validateServiceUrl(rawBaseUrl, 'AZOA_API_BASE_URL');

	const apiKey = trimmed(source.AZOA_API_KEY);
	if (!apiKey) {
		throw new Error('AZOA_API_KEY is required when AZOA_COMMERCE_ENABLED=true');
	}

	const subProductId = trimmed(source.AZOA_SUB_PRODUCT_ID);
	if (!subProductId) {
		throw new Error('AZOA_SUB_PRODUCT_ID is required when AZOA_COMMERCE_ENABLED=true');
	}

	const rawEnvironment = trimmed(source.AZOA_ENVIRONMENT) ?? 'test';
	if (rawEnvironment !== 'test' && rawEnvironment !== 'live') {
		throw new Error('AZOA_ENVIRONMENT must be "test" or "live"');
	}
	const environment: AzoaEnvironment = rawEnvironment;

	const webhookSecret = trimmed(source.AZOA_WEBHOOK_SECRET);
	if (!webhookSecret) {
		throw new Error('AZOA_WEBHOOK_SECRET is required when AZOA_COMMERCE_ENABLED=true');
	}

	const rawHostedUrl = trimmed(source.AZOA_HOSTED_PAYOUT_SETUP_URL);
	const hostedPayoutSetupUrl = rawHostedUrl
		? validateServiceUrl(rawHostedUrl, 'AZOA_HOSTED_PAYOUT_SETUP_URL')
		: null;

	return {
		baseUrl,
		apiKey,
		subProductId,
		environment,
		webhookSecret,
		hostedPayoutSetupUrl
	};
}
