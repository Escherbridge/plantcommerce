import { createHmac } from 'node:crypto';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '$lib/server/db/schema';
import PayoutSetup from '$lib/components/payouts/PayoutSetup.svelte';

const mockEnv = vi.hoisted(() => ({}) as Record<string, string | undefined>);
const mockPublicEnv = vi.hoisted(
	() => ({ PUBLIC_BASE_URL: 'https://aevani.test' }) as Record<string, string | undefined>
);
const mockRecordSellerEarnings = vi.hoisted(() => vi.fn(async () => 1));
const mockRecordPaidCommission = vi.hoisted(() => vi.fn(async () => null));
const mockReverseCommissionsForOrder = vi.hoisted(() => vi.fn(async () => 1));
const mockAffiliateLedgerEnabled = vi.hoisted(() => vi.fn(() => false));
const mockClawbackEarning = vi.hoisted(() => vi.fn(async () => {}));
const mockSendOperatorAlert = vi.hoisted(() => vi.fn(async () => true));
const mockLogEvent = vi.hoisted(() => vi.fn());
const mockGetAffiliateByUserId = vi.hoisted(() =>
	vi.fn(async () => null as Record<string, unknown> | null)
);
const mockSupersedeStaleCheckout = vi.hoisted(() => vi.fn(async () => ({ blocked: false })));
const mockCreateFromCart = vi.hoisted(() => vi.fn());
const mockGetWithItems = vi.hoisted(() => vi.fn());
const mockReleaseReservations = vi.hoisted(() => vi.fn(async () => true));
const mockIssueForDraft = vi.hoisted(() =>
	vi.fn(async () => ({ token: 'guest_tok_1', expiresAt: new Date('2026-12-31T00:00:00Z') }))
);
const mockSetGuestCookie = vi.hoisted(() => vi.fn());

const mockTxState = vi.hoisted(() => ({
	draft: null as Record<string, unknown> | null,
	draftItems: [] as Array<Record<string, unknown>>,
	existingOrder: null as { id: number; status?: string; totalAmount?: string } | null,
	sellerEarnings: [] as Array<Record<string, unknown>>,
	buyerUser: null as { email: string } | null,
	cartRow: null as { id: number; updatedAt: Date } | null,
	sellers: [] as Array<{ id: number; userId: string }>,
	affiliates: [] as Array<{ id: number; userId: string }>,
	attempts: [] as Array<Record<string, unknown>>,
	reservations: [] as Array<Record<string, unknown>>,
	products: [] as Array<Record<string, unknown>>,
	inserted: [] as Array<{ table: unknown; values: unknown }>,
	updated: [] as Array<{ table: unknown; values: unknown }>,
	deleted: [] as Array<{ table: unknown }>,
	nextOrderId: 42
}));

function makeQueryChain(rows: unknown[]) {
	const chain: Record<string, unknown> = {
		from: () => chain,
		innerJoin: () => chain,
		where: () => chain,
		orderBy: () => chain,
		limit: () => chain,
		for: () => Promise.resolve(rows),
		then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
			Promise.resolve(rows).then(resolve, reject)
	};
	return chain;
}

function selectFromTable(tbl: unknown) {
	if (tbl === schema.checkoutDraft) {
		return makeQueryChain(mockTxState.draft ? [mockTxState.draft] : []);
	}
	if (tbl === schema.checkoutDraftItem) {
		return makeQueryChain(mockTxState.draftItems);
	}
	if (tbl === schema.order) {
		return makeQueryChain(mockTxState.existingOrder ? [mockTxState.existingOrder] : []);
	}
	if (tbl === schema.sellerEarning) {
		return makeQueryChain(mockTxState.sellerEarnings);
	}
	if (tbl === schema.user) {
		return makeQueryChain(mockTxState.buyerUser ? [mockTxState.buyerUser] : []);
	}
	if (tbl === schema.seller) {
		return makeQueryChain(mockTxState.sellers);
	}
	if (tbl === schema.affiliate || tbl === schema.affiliateLink) {
		return makeQueryChain(mockTxState.affiliates);
	}
	if (tbl === schema.checkoutPaymentAttempt) {
		return makeQueryChain(mockTxState.attempts);
	}
	if (tbl === schema.checkoutInventoryReservation) {
		return makeQueryChain(mockTxState.reservations);
	}
	if (tbl === schema.product) {
		return makeQueryChain(mockTxState.products);
	}
	if (tbl === schema.cart) {
		return makeQueryChain(mockTxState.cartRow ? [mockTxState.cartRow] : []);
	}
	return makeQueryChain([]);
}

const mockTx = {
	select: () => ({
		from: selectFromTable
	}),
	insert: (tbl: unknown) => ({
		values: (values: unknown) => {
			mockTxState.inserted.push({ table: tbl, values });
			const returned =
				tbl === schema.order && values && typeof values === 'object'
					? [{ id: mockTxState.nextOrderId, ...(values as Record<string, unknown>) }]
					: tbl === schema.checkoutPaymentAttempt && values && typeof values === 'object'
						? [{ ...(values as Record<string, unknown>) }]
						: [];
			return {
				returning: async () => returned,
				onConflictDoNothing: async () => []
			};
		}
	}),
	update: (tbl: unknown) => ({
		set: (values: unknown) => {
			mockTxState.updated.push({ table: tbl, values });
			return {
				where: async () => []
			};
		}
	}),
	delete: (tbl: unknown) => ({
		where: async () => {
			mockTxState.deleted.push({ table: tbl });
			return [];
		}
	})
};

vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));
vi.mock('$env/dynamic/public', () => ({ env: mockPublicEnv }));
vi.mock('$lib/server/db', () => ({
	db: {
		select: () => ({ from: selectFromTable }),
		update: (tbl: unknown) => mockTx.update(tbl),
		transaction: async <T>(fn: (tx: typeof mockTx) => Promise<T>) => fn(mockTx)
	}
}));
vi.mock('$lib/server/services/sellerEarningLedger', () => ({
	recordSellerEarnings: mockRecordSellerEarnings
}));
vi.mock('$lib/server/services/refundCore', () => ({
	clawbackEarning: mockClawbackEarning
}));
vi.mock('$lib/server/services/alerts', () => ({
	sendOperatorAlert: mockSendOperatorAlert
}));
vi.mock('$lib/server/logger', () => ({
	logEvent: mockLogEvent
}));
vi.mock('$lib/server/services/affiliateCommission', () => ({
	AffiliateCommissionService: {
		isEnabled: mockAffiliateLedgerEnabled,
		recordPaidCommission: mockRecordPaidCommission,
		reverseCommissionsForOrder: mockReverseCommissionsForOrder
	}
}));
vi.mock('$lib/server/services/affiliate', () => ({
	AffiliateService: {
		getAffiliateByUserId: mockGetAffiliateByUserId
	}
}));
vi.mock('$lib/server/services/checkoutPayment', () => ({
	CheckoutPaymentService: {
		supersedeStaleCheckout: mockSupersedeStaleCheckout
	}
}));
vi.mock('$lib/server/services/checkoutDraft', async () => {
	const actual = await vi.importActual<typeof import('$lib/server/services/checkoutDraft')>(
		'$lib/server/services/checkoutDraft'
	);
	return {
		...actual,
		CheckoutDraftService: {
			createFromCart: mockCreateFromCart,
			getWithItems: mockGetWithItems,
			releaseReservations: mockReleaseReservations
		}
	};
});
vi.mock('$lib/server/guestCart', () => ({
	getOrCreateGuestCartSessionId: () => 'guest_cart_sess_1'
}));
vi.mock('$lib/server/guestOrderAccess', () => ({
	GuestOrderAccessService: {
		issueForDraft: mockIssueForDraft,
		setCookie: mockSetGuestCookie
	}
}));

import { isAzoaCommerceEnabled, readAzoaCommerceConfig, readAzoaWebhookSecret } from './config';
import { AzoaApiError, AzoaCommerceClient, buildHostedPayoutSetupUrl } from './client';
import { startAzoaCheckout } from './checkout';
import { processAzoaWebhookEvent, verifyAzoaSignature } from './webhook';
import { POST as webhookPost } from '../../../routes/api/webhooks/azoa/+server';
import {
	load as sellerPayoutsLoad,
	actions as sellerPayoutsActions
} from '../../../routes/seller/payouts/+page.server';
import { load as affiliatePayoutsLoad } from '../../../routes/affiliate/payouts/+page.server';
import { load as affiliateSettingsLoad } from '../../../routes/affiliate/settings/+page.server';

const VALID_CONFIG = {
	AZOA_COMMERCE_ENABLED: 'true',
	AZOA_API_BASE_URL: 'https://azoa.example.org/',
	AZOA_API_KEY: 'azoa_secret_key_for_tests',
	AZOA_SUB_PRODUCT_ID: 'aevani-store',
	AZOA_ENVIRONMENT: 'test',
	AZOA_WEBHOOK_SECRET: 'whsec_test_secret_value_123456',
	AZOA_HOSTED_PAYOUT_SETUP_URL: 'https://azoa.example.org/payouts/onboarding'
};

function sign(
	body: string | Uint8Array,
	timestamp: string,
	secret: string,
	prefix = 'sha256='
): string {
	const rawBytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
	const tsBytes = Buffer.from(timestamp, 'utf8');
	const lenPrefix = Buffer.alloc(4);
	lenPrefix.writeUInt32BE(tsBytes.length, 0);
	const digest = createHmac('sha256', secret)
		.update(lenPrefix)
		.update(tsBytes)
		.update(rawBytes)
		.digest('hex');
	return `${prefix}${digest}`;
}

function resetEnv(next: Record<string, string | undefined> = {}) {
	for (const key of Object.keys(mockEnv)) {
		delete mockEnv[key];
	}
	Object.assign(mockEnv, next);
}

function resetTxState() {
	mockTxState.draft = null;
	mockTxState.draftItems = [];
	mockTxState.existingOrder = null;
	mockTxState.sellerEarnings = [];
	mockTxState.buyerUser = null;
	mockTxState.cartRow = null;
	mockTxState.sellers = [];
	mockTxState.affiliates = [];
	mockTxState.attempts = [];
	mockTxState.reservations = [];
	mockTxState.products = [];
	mockTxState.inserted = [];
	mockTxState.updated = [];
	mockTxState.deleted = [];
}

describe('AZOA config fail-closed behavior', () => {
	beforeEach(() => resetEnv());

	it('returns null without throwing when disabled or unset', () => {
		expect(isAzoaCommerceEnabled({})).toBe(false);
		expect(readAzoaCommerceConfig({})).toBeNull();

		expect(isAzoaCommerceEnabled({ AZOA_COMMERCE_ENABLED: 'false' })).toBe(false);
		expect(readAzoaCommerceConfig({ AZOA_COMMERCE_ENABLED: 'false' })).toBeNull();

		expect(isAzoaCommerceEnabled({ AZOA_COMMERCE_ENABLED: '1' })).toBe(false);
		expect(readAzoaCommerceConfig({ AZOA_COMMERCE_ENABLED: '1' })).toBeNull();
	});

	it('throws when enabled with missing required keys', () => {
		expect(() => readAzoaCommerceConfig({ AZOA_COMMERCE_ENABLED: 'true' })).toThrow(
			/AZOA_API_BASE_URL/
		);
		expect(() =>
			readAzoaCommerceConfig({
				AZOA_COMMERCE_ENABLED: 'true',
				AZOA_API_BASE_URL: 'https://azoa.example.org'
			})
		).toThrow(/AZOA_API_KEY/);
		expect(() =>
			readAzoaCommerceConfig({
				AZOA_COMMERCE_ENABLED: 'true',
				AZOA_API_BASE_URL: 'https://azoa.example.org',
				AZOA_API_KEY: 'k'
			})
		).toThrow(/AZOA_SUB_PRODUCT_ID/);
		expect(() =>
			readAzoaCommerceConfig({
				AZOA_COMMERCE_ENABLED: 'true',
				AZOA_API_BASE_URL: 'https://azoa.example.org',
				AZOA_API_KEY: 'k',
				AZOA_SUB_PRODUCT_ID: 'sub'
			})
		).toThrow(/AZOA_WEBHOOK_SECRET/);
	});

	it('rejects invalid URLs and invalid environment values', () => {
		expect(() =>
			readAzoaCommerceConfig({
				...VALID_CONFIG,
				AZOA_API_BASE_URL: 'http://remote.example.org'
			})
		).toThrow(/https:\/\//);

		expect(() =>
			readAzoaCommerceConfig({
				...VALID_CONFIG,
				AZOA_ENVIRONMENT: 'staging'
			})
		).toThrow(/AZOA_ENVIRONMENT/);
	});

	it('normalizes trailing slash and parses complete valid config', () => {
		const config = readAzoaCommerceConfig(VALID_CONFIG);
		expect(config).toEqual({
			baseUrl: 'https://azoa.example.org',
			apiKey: 'azoa_secret_key_for_tests',
			subProductId: 'aevani-store',
			environment: 'test',
			webhookSecret: 'whsec_test_secret_value_123456',
			hostedPayoutSetupUrl: 'https://azoa.example.org/payouts/onboarding'
		});
		expect(isAzoaCommerceEnabled(VALID_CONFIG)).toBe(true);
		expect(readAzoaWebhookSecret(VALID_CONFIG)).toBe('whsec_test_secret_value_123456');
	});

	it('allows loopback http URL for local testing and defaults environment to test', () => {
		const config = readAzoaCommerceConfig({
			...VALID_CONFIG,
			AZOA_ENVIRONMENT: undefined,
			AZOA_API_BASE_URL: 'http://localhost:4000/',
			AZOA_HOSTED_PAYOUT_SETUP_URL: undefined
		});
		expect(config?.environment).toBe('test');
		expect(config?.baseUrl).toBe('http://localhost:4000');
		expect(config?.hostedPayoutSetupUrl).toBeNull();
	});
});

describe('AzoaCommerceClient', () => {
	const config = {
		baseUrl: 'https://azoa.example.org',
		apiKey: 'azoa_super_secret_key',
		subProductId: 'aevani',
		environment: 'test' as const
	};

	it('calls POST /orders with X-Api-Key, unwraps AZOAResult envelope, and sends exact contract fields', async () => {
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						isError: false,
						message: 'ok',
						code: null,
						result: {
							orderId: 'ord_1',
							claimId: 'clm_1',
							checkoutSessionId: 'cs_1',
							checkoutUrl: 'https://checkout.example.org/cs_1',
							status: 'pending'
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = new AzoaCommerceClient(config, fetchMock);
		const result = await client.createOrderCheckout({
			requestKey: 'cd_abc',
			buyerUserId: 'user_1',
			customerEmail: 'buyer@example.com',
			currency: 'usd',
			lines: [
				{
					productRef: 'SKU-1',
					name: 'Boston Fern',
					payeeSubject: 'seller_user_1',
					quantity: 2,
					unitMinor: 1500,
					amountMinor: 3000,
					itemClass: 'goods'
				}
			],
			affiliatePayeeSubject: 'aff_user_1',
			affiliateCommissionMinor: 300,
			shippingMinor: 500,
			taxMinor: 240,
			successUrl: 'https://aevani.test/checkout/success?draft=cd_abc',
			cancelUrl: 'https://aevani.test/checkout'
		});

		expect(result).toEqual({
			orderId: 'ord_1',
			claimId: 'clm_1',
			checkoutSessionId: 'cs_1',
			checkoutUrl: 'https://checkout.example.org/cs_1',
			status: 'pending'
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://azoa.example.org/api/commerce/sub-products/aevani/orders');
		expect(init?.method).toBe('POST');
		const headers = init?.headers as Record<string, string>;
		expect(headers['X-Api-Key']).toBe('azoa_super_secret_key');
		expect(headers.Authorization).toBeUndefined();
		expect(JSON.parse(String(init?.body))).toEqual({
			requestKey: 'cd_abc',
			environment: 'test',
			buyerUserId: 'user_1',
			customerEmail: 'buyer@example.com',
			currency: 'USD',
			lines: [
				{
					productRef: 'SKU-1',
					name: 'Boston Fern',
					payeeSubject: 'seller_user_1',
					quantity: 2,
					unitMinor: 1500,
					amountMinor: 3000,
					itemClass: 'goods'
				}
			],
			affiliatePayeeSubject: 'aff_user_1',
			affiliateCommissionMinor: 300,
			shippingMinor: 500,
			taxMinor: 240,
			successUrl: 'https://aevani.test/checkout/success?draft=cd_abc',
			cancelUrl: 'https://aevani.test/checkout'
		});
	});

	it('omits affiliatePayeeSubject when commission is 0 and allows null checkoutUrl on idempotent replay', async () => {
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						isError: false,
						result: {
							orderId: 'ord_replay',
							claimId: 'clm_replay',
							checkoutSessionId: 'cs_replay',
							checkoutUrl: null,
							status: 'pending'
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = new AzoaCommerceClient(config, fetchMock);
		const result = await client.createOrderCheckout({
			requestKey: 'cd_replay',
			buyerUserId: null,
			currency: 'usd',
			lines: [],
			affiliatePayeeSubject: 'aff_user_1',
			affiliateCommissionMinor: 0,
			shippingMinor: 500,
			taxMinor: 0,
			successUrl: 'https://aevani.test/checkout/success?draft=cd_replay',
			cancelUrl: 'https://aevani.test/checkout'
		});

		expect(result.checkoutUrl).toBeNull();
		const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect('affiliatePayeeSubject' in sentBody).toBe(false);
		expect(sentBody.customerEmail).toBeNull();
	});

	it('maps getOrder from CommerceOrderDetailResponse envelope and normalizes currency to lowercase', async () => {
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						isError: false,
						result: {
							order: {
								id: 'ord_detail_1',
								requestKey: 'cd_ref_99',
								status: 'paid',
								currency: 'USD',
								totalMinor: 5900
							},
							claim: {
								stripeCheckoutSessionId: 'cs_live_123'
							}
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = new AzoaCommerceClient(config, fetchMock);
		const order = await client.getOrder('ord_detail_1');
		expect(order).toEqual({
			orderId: 'ord_detail_1',
			requestKey: 'cd_ref_99',
			status: 'paid',
			currency: 'usd',
			amountMinor: 5900,
			checkoutSessionId: 'cs_live_123'
		});
	});

	it('throws AzoaApiError when envelope has isError: true', async () => {
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						isError: true,
						code: 'invalid_payee',
						message: 'Bad key azoa_super_secret_key'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = new AzoaCommerceClient(config, fetchMock);
		try {
			await client.getOrder('ord_bad');
			expect.unreachable('should have thrown');
		} catch (err) {
			expect(err).toBeInstanceOf(AzoaApiError);
			expect((err as AzoaApiError).code).toBe('invalid_payee');
			expect((err as Error).message).not.toContain('azoa_super_secret_key');
		}
	});

	it('strips Stripe URLs/account ids while keeping claimToken on invitePayee', async () => {
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						isError: false,
						result: {
							payeeId: 'payee_1',
							subProductId: 'aevani',
							environment: 'test',
							subject: 'seller_1',
							kind: 'seller',
							status: 'invited',
							readyToReceive: false,
							readinessReason: 'Identity check pending',
							claimToken: 'ctok_abc123',
							accountLinkUrl: 'https://connect.stripe.com/setup/secret-link',
							onboardingUrl: 'https://connect.stripe.com/setup/other',
							stripeAccountId: 'acct_123456'
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = new AzoaCommerceClient(config, fetchMock);
		const invited = await client.invitePayee({
			subject: 'seller_1',
			kind: 'seller',
			environment: 'test'
		});
		const fetched = await client.getPayeeStatus('payee_1');

		expect(invited).toEqual({
			payeeId: 'payee_1',
			subProductId: 'aevani',
			environment: 'test',
			subject: 'seller_1',
			kind: 'seller',
			status: 'invited',
			readyToReceive: false,
			readinessReason: 'Identity check pending',
			claimToken: 'ctok_abc123'
		});
		expect(buildHostedPayoutSetupUrl('https://azoa.example.org/payouts/setup', invited)).toBe(
			'https://azoa.example.org/payouts/setup?payeeId=payee_1&claim=ctok_abc123'
		);
		expect('claimToken' in fetched).toBe(false);
		for (const result of [invited, fetched]) {
			expect('accountLinkUrl' in result).toBe(false);
			expect('onboardingUrl' in result).toBe(false);
			expect('stripeAccountId' in result).toBe(false);
		}
	});

	it('getPayeeBySubject returns null on 404 and unwraps payee on 200', async () => {
		const fetch404 = vi.fn<typeof fetch>(
			async () =>
				new Response(JSON.stringify({ code: 'not_found', message: 'Payee not found' }), {
					status: 404,
					headers: { 'content-type': 'application/json' }
				})
		);
		const client404 = new AzoaCommerceClient(config, fetch404);
		expect(
			await client404.getPayeeBySubject({
				subject: 'seller_missing',
				kind: 'seller',
				environment: 'test'
			})
		).toBeNull();
		expect(fetch404.mock.calls[0][0]).toBe(
			'https://azoa.example.org/api/commerce/sub-products/aevani/payees/by-subject?subject=seller_missing&kind=seller&environment=test'
		);

		const fetch200 = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						isError: false,
						result: {
							payeeId: 'payee_2',
							subProductId: 'aevani',
							environment: 'test',
							subject: 'seller_2',
							kind: 'seller',
							status: 'active',
							readyToReceive: false,
							readinessReason: 'Payouts paused'
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client200 = new AzoaCommerceClient(config, fetch200);
		expect(
			await client200.getPayeeBySubject({
				subject: 'seller_2',
				kind: 'seller',
				environment: 'test'
			})
		).toEqual({
			payeeId: 'payee_2',
			subProductId: 'aevani',
			environment: 'test',
			subject: 'seller_2',
			kind: 'seller',
			status: 'active',
			readyToReceive: false,
			readinessReason: 'Payouts paused'
		});
	});

	it('throws typed AzoaApiError and redacts leaked API key from HTTP error message', async () => {
		const fetchMock = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						code: 'unauthorized',
						message: 'Invalid token azoa_super_secret_key'
					}),
					{ status: 401, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = new AzoaCommerceClient(config, fetchMock);
		await expect(client.getOrder('ord_1')).rejects.toMatchObject({
			name: 'AzoaApiError',
			status: 401,
			code: 'unauthorized'
		});
		try {
			await client.getOrder('ord_1');
		} catch (err) {
			expect(err).toBeInstanceOf(AzoaApiError);
			expect((err as Error).message).not.toContain('azoa_super_secret_key');
		}
	});
});

describe('verifyAzoaSignature (be32(tsLen) || ts || rawBody)', () => {
	const secret = 'whsec_test_hmac_secret';
	const body = JSON.stringify({ id: 'evt_1', type: 'commerce.payee.updated' });
	const bodyBytes = Buffer.from(body, 'utf8');
	const nowIso = '2026-12-30T05:30:00.000Z';
	const nowMs = Date.parse(nowIso);

	it('accepts valid sha256= prefixed and raw hex signatures within skew window', () => {
		expect(
			verifyAzoaSignature(
				bodyBytes,
				sign(bodyBytes, nowIso, secret, 'sha256='),
				nowIso,
				secret,
				nowMs
			)
		).toBe(true);
		expect(
			verifyAzoaSignature(bodyBytes, sign(bodyBytes, nowIso, secret, ''), nowIso, secret, nowMs)
		).toBe(true);
	});

	it('rejects tampered body, tampered timestamp, stale timestamp, missing headers, empty secret, and malformed hex', () => {
		const sig = sign(bodyBytes, nowIso, secret);
		const staleIso = new Date(nowMs - 6 * 60 * 1000).toISOString();
		const staleSig = sign(bodyBytes, staleIso, secret);

		expect(verifyAzoaSignature(Buffer.from(body + ' ', 'utf8'), sig, nowIso, secret, nowMs)).toBe(
			false
		);
		expect(
			verifyAzoaSignature(bodyBytes, sig, new Date(nowMs + 1000).toISOString(), secret, nowMs)
		).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, staleSig, staleIso, secret, nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, sig, 'not-a-date', secret, nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, sig, null, secret, nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, sig, nowIso, 'wrong_secret', nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, null, nowIso, secret, nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, '', nowIso, secret, nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, sig, nowIso, '', nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, sig, nowIso, null, nowMs)).toBe(false);
		expect(verifyAzoaSignature(bodyBytes, 'sha256=not-hex', nowIso, secret, nowMs)).toBe(false);
	});
});

describe('processAzoaWebhookEvent', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockAffiliateLedgerEnabled.mockReturnValue(false);
		resetTxState();
	});

	it('fulfills commerce.order.paid, passes shippingMinor to recordSellerEarnings, and clears unchanged cart', async () => {
		const cartUpdatedAt = new Date('2026-12-30T01:00:00Z');
		mockTxState.draft = {
			id: 'draft_1',
			reference: 'cd_ref1234',
			userId: 'buyer_1',
			sourceCartId: 7,
			sourceCartUpdatedAt: cartUpdatedAt,
			affiliateLinkId: 11,
			affiliateCommissionMinor: 250,
			status: 'checkout_created',
			currency: 'usd',
			subtotalMinor: 5000,
			taxMinor: 400,
			shippingMinor: 500,
			discountMinor: 0,
			totalMinor: 5900,
			shippingAddress: null,
			billingAddress: null,
			customerEmail: null,
			customerPhone: null
		};
		mockTxState.draftItems = [
			{
				productId: 101,
				productName: 'Fern',
				productSku: 'FERN-1',
				quantity: 2,
				unitPriceMinor: 2500,
				totalPriceMinor: 5000,
				sellerId: 9
			}
		];
		mockTxState.buyerUser = { email: 'buyer@example.com' };
		mockTxState.cartRow = { id: 7, updatedAt: cartUpdatedAt };
		mockAffiliateLedgerEnabled.mockReturnValue(true);

		const outcome = await processAzoaWebhookEvent({
			id: 'evt_paid_1',
			type: 'commerce.order.paid',
			data: { requestKey: 'cd_ref1234', checkoutSessionId: 'cs_azoa_1' }
		});

		expect(outcome).toEqual({ handled: true, outcome: 'fulfilled', orderId: 42 });
		expect(mockRecordSellerEarnings).toHaveBeenCalledTimes(1);
		expect(mockRecordSellerEarnings).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				orderId: 42,
				currency: 'usd',
				shippingMinor: 500,
				lines: [{ sellerId: 9, totalPriceMinor: 5000 }]
			})
		);
		expect(mockRecordPaidCommission).toHaveBeenCalledTimes(1);
		expect(mockTxState.deleted.some((d) => d.table === schema.cartItem)).toBe(true);
		expect(
			mockTxState.updated.some(
				(u) =>
					u.table === schema.checkoutDraft &&
					(u.values as Record<string, unknown>).status === 'fulfilled'
			)
		).toBe(true);
	});

	it('is idempotent when draft is already fulfilled', async () => {
		mockTxState.draft = {
			id: 'draft_1',
			reference: 'cd_ref1234',
			status: 'fulfilled'
		};

		const outcome = await processAzoaWebhookEvent({
			id: 'evt_paid_dup',
			type: 'commerce.order.paid',
			data: { requestKey: 'cd_ref1234' }
		});

		expect(outcome).toEqual({ handled: true, outcome: 'already_fulfilled' });
		expect(mockRecordSellerEarnings).not.toHaveBeenCalled();
		expect(mockTxState.inserted).toHaveLength(0);
	});

	it('marks order refunded, claws back seller earnings, reverses affiliate commissions, and is idempotent', async () => {
		const now = new Date('2026-12-30T05:30:00Z');
		mockAffiliateLedgerEnabled.mockReturnValue(true);
		mockTxState.existingOrder = { id: 55, status: 'confirmed', totalAmount: '59.00' };
		mockTxState.sellerEarnings = [
			{ id: 'earn_1', orderId: 55, sellerId: 9, netMinor: 4700, currency: 'usd' }
		];

		const first = await processAzoaWebhookEvent(
			{
				id: 'evt_ref_1',
				type: 'commerce.order.refunded',
				data: { requestKey: 'cd_ref1234' }
			},
			{ now }
		);
		expect(first).toEqual({ handled: true, outcome: 'refunded', orderId: 55 });
		expect(
			mockTxState.updated.some(
				(u) =>
					u.table === schema.order && (u.values as Record<string, unknown>).status === 'refunded'
			)
		).toBe(true);
		expect(mockClawbackEarning).toHaveBeenCalledTimes(1);
		expect(mockClawbackEarning).toHaveBeenCalledWith(
			expect.anything(),
			mockTxState.sellerEarnings[0],
			expect.objectContaining({
				refundedMinor: 4700,
				totalMinor: 4700,
				orderTotalMinor: 5900,
				sourceKey: 'azoa:evt_ref_1',
				reasonCode: 'refund',
				now
			})
		);
		expect(mockReverseCommissionsForOrder).toHaveBeenCalledWith(
			expect.anything(),
			55,
			'refund',
			'azoa:evt_ref_1',
			now
		);

		mockTxState.updated = [];
		mockClawbackEarning.mockClear();
		mockReverseCommissionsForOrder.mockClear();
		mockTxState.existingOrder = { id: 55, status: 'refunded', totalAmount: '59.00' };
		const second = await processAzoaWebhookEvent({
			id: 'evt_ref_2',
			type: 'commerce.order.refunded',
			data: { requestKey: 'cd_ref1234' }
		});
		expect(second).toEqual({ handled: true, outcome: 'already_refunded', orderId: 55 });
		expect(mockTxState.updated).toHaveLength(0);
		expect(mockClawbackEarning).not.toHaveBeenCalled();
		expect(mockReverseCommissionsForOrder).not.toHaveBeenCalled();
	});

	it('opens an orderBalanceHold and alerts on commerce.dispute.created', async () => {
		const now = new Date('2026-12-31T12:00:00Z');
		mockTxState.existingOrder = { id: 61, status: 'confirmed', totalAmount: '75.00' };

		const outcome = await processAzoaWebhookEvent(
			{
				id: 'evt_dp_open_1',
				type: 'commerce.dispute.created',
				data: {
					disputeId: 'dp_123',
					orderRequestKey: 'cd_ref_61',
					status: 'needs_response'
				}
			},
			{ now }
		);

		expect(outcome).toEqual({ handled: true, outcome: 'dispute_opened', orderId: 61 });
		expect(mockTxState.inserted).toContainEqual({
			table: schema.orderBalanceHold,
			values: {
				id: 'dispute:dp_123',
				orderId: 61,
				kind: 'dispute',
				status: 'open',
				stripeObjectId: 'dp_123',
				createdAt: now,
				closedAt: null
			}
		});
		expect(mockTxState.updated).toContainEqual({
			table: schema.orderBalanceHold,
			values: { status: 'open', closedAt: null }
		});
		expect(mockLogEvent).toHaveBeenCalledWith(
			'warn',
			'azoa_dispute_opened',
			expect.objectContaining({
				eventId: 'evt_dp_open_1',
				disputeId: 'dp_123',
				orderId: 61,
				status: 'needs_response'
			})
		);
		expect(mockSendOperatorAlert).toHaveBeenCalledWith({
			key: 'azoa-dispute:open:dp_123',
			severity: 'warn',
			title: 'AZOA dispute opened',
			details: {
				eventId: 'evt_dp_open_1',
				disputeId: 'dp_123',
				orderId: 61,
				status: 'needs_response'
			}
		});
	});

	it('closes hold without clawback when commerce.dispute.closed is won', async () => {
		const now = new Date('2026-12-31T13:00:00Z');
		mockAffiliateLedgerEnabled.mockReturnValue(true);
		mockTxState.existingOrder = { id: 62, status: 'confirmed', totalAmount: '75.00' };
		mockTxState.sellerEarnings = [
			{ id: 'earn_62', orderId: 62, sellerId: 9, netMinor: 6000, currency: 'usd' }
		];

		const outcome = await processAzoaWebhookEvent(
			{
				id: 'evt_dp_won_1',
				type: 'commerce.dispute.closed',
				data: {
					disputeId: 'dp_won',
					checkoutSessionId: 'cs_62',
					status: 'won'
				}
			},
			{ now }
		);

		expect(outcome).toEqual({ handled: true, outcome: 'dispute_closed', orderId: 62 });
		expect(mockTxState.updated).toEqual([
			{ table: schema.orderBalanceHold, values: { status: 'closed', closedAt: now } }
		]);
		expect(mockClawbackEarning).not.toHaveBeenCalled();
		expect(mockReverseCommissionsForOrder).not.toHaveBeenCalled();
		expect(mockSendOperatorAlert).not.toHaveBeenCalled();
		expect(mockLogEvent).toHaveBeenCalledWith(
			'info',
			'azoa_dispute_closed',
			expect.objectContaining({
				eventId: 'evt_dp_won_1',
				disputeId: 'dp_won',
				orderId: 62,
				status: 'won'
			})
		);
	});

	it('closes hold, claws back earnings, reverses affiliate commissions, marks order refunded, and alerts critically on lost dispute', async () => {
		const now = new Date('2026-12-31T14:00:00Z');
		mockAffiliateLedgerEnabled.mockReturnValue(true);
		mockTxState.existingOrder = { id: 63, status: 'delivered', totalAmount: '89.00' };
		mockTxState.sellerEarnings = [
			{ id: 'earn_63', orderId: 63, sellerId: 9, netMinor: 7100, currency: 'usd' }
		];

		const outcome = await processAzoaWebhookEvent(
			{
				id: 'evt_dp_lost_1',
				type: 'commerce.dispute.closed',
				data: {
					disputeId: 'dp_lost',
					paymentIntentId: 'pi_63',
					status: 'lost'
				}
			},
			{ now }
		);

		expect(outcome).toEqual({ handled: true, outcome: 'dispute_lost', orderId: 63 });
		expect(mockTxState.updated).toContainEqual({
			table: schema.orderBalanceHold,
			values: { status: 'closed', closedAt: now }
		});
		expect(mockTxState.updated).toContainEqual({
			table: schema.order,
			values: { status: 'refunded', updatedAt: now }
		});
		expect(mockClawbackEarning).toHaveBeenCalledWith(
			expect.anything(),
			mockTxState.sellerEarnings[0],
			expect.objectContaining({
				refundedMinor: 7100,
				totalMinor: 7100,
				orderTotalMinor: 8900,
				sourceKey: 'azoa:dispute:dp_lost',
				objectId: 'dp_lost',
				cumulative: true,
				reasonCode: 'chargeback',
				feeMinor: 0,
				sellerPaysFee: false,
				now
			})
		);
		expect(mockReverseCommissionsForOrder).toHaveBeenCalledWith(
			expect.anything(),
			63,
			'chargeback',
			'azoa:dispute:dp_lost',
			now
		);
		expect(mockLogEvent).toHaveBeenCalledWith(
			'error',
			'azoa_dispute_lost',
			expect.objectContaining({
				eventId: 'evt_dp_lost_1',
				disputeId: 'dp_lost',
				orderId: 63,
				status: 'lost'
			})
		);
		expect(mockSendOperatorAlert).toHaveBeenCalledWith({
			key: 'azoa-dispute:lost:dp_lost',
			severity: 'critical',
			title: 'AZOA dispute lost',
			details: {
				eventId: 'evt_dp_lost_1',
				disputeId: 'dp_lost',
				orderId: 63,
				status: 'lost'
			}
		});
	});

	it('returns order_not_found when dispute references a missing or unknown order', async () => {
		mockTxState.existingOrder = null;

		const missingIdentifiers = await processAzoaWebhookEvent({
			id: 'evt_dp_missing_1',
			type: 'commerce.dispute.created',
			data: { disputeId: 'dp_no_order', status: 'warning_needs_response' }
		});
		expect(missingIdentifiers).toEqual({ handled: false, outcome: 'order_not_found' });

		const unknownOrder = await processAzoaWebhookEvent({
			id: 'evt_dp_missing_2',
			type: 'commerce.dispute.updated',
			data: { disputeId: 'dp_unknown', paymentIntentId: 'pi_missing', status: 'under_review' }
		});
		expect(unknownOrder).toEqual({ handled: false, outcome: 'order_not_found' });
		expect(mockTxState.inserted).toHaveLength(0);
		expect(mockTxState.updated).toHaveLength(0);
		expect(mockClawbackEarning).not.toHaveBeenCalled();
		expect(mockSendOperatorAlert).not.toHaveBeenCalled();
	});
});

describe('POST /api/webhooks/azoa', () => {
	beforeEach(() => resetEnv());

	it('returns 503 when AZOA_COMMERCE_ENABLED is not true even if secret is set', async () => {
		resetEnv({ AZOA_WEBHOOK_SECRET: 'whsec_route_secret' });
		const body = JSON.stringify({ id: 'evt_1', type: 'commerce.payee.updated' });
		const request = new Request('http://localhost/api/webhooks/azoa', {
			method: 'POST',
			body
		});
		const response = await webhookPost({ request } as never);
		expect(response.status).toBe(503);
	});

	it('returns 503 when AZOA_WEBHOOK_SECRET is unset', async () => {
		resetEnv({ AZOA_COMMERCE_ENABLED: 'true' });
		const body = JSON.stringify({ id: 'evt_1', type: 'commerce.payee.updated' });
		const request = new Request('http://localhost/api/webhooks/azoa', {
			method: 'POST',
			body
		});
		const response = await webhookPost({ request } as never);
		expect(response.status).toBe(503);
	});

	it('returns 400 when signature is invalid or timestamp is stale', async () => {
		const secret = 'whsec_route_secret';
		resetEnv({ AZOA_COMMERCE_ENABLED: 'true', AZOA_WEBHOOK_SECRET: secret });
		const body = JSON.stringify({ id: 'evt_1', type: 'commerce.payee.updated' });
		const freshTs = new Date().toISOString();
		const staleTs = new Date(Date.now() - 10 * 60 * 1000).toISOString();

		const badSig = await webhookPost({
			request: new Request('http://localhost/api/webhooks/azoa', {
				method: 'POST',
				headers: {
					'x-azoa-signature': 'sha256=' + '0'.repeat(64),
					'x-azoa-timestamp': freshTs
				},
				body
			})
		} as never);
		expect(badSig.status).toBe(400);

		const staleReq = await webhookPost({
			request: new Request('http://localhost/api/webhooks/azoa', {
				method: 'POST',
				headers: {
					'x-azoa-signature': sign(body, staleTs, secret),
					'x-azoa-timestamp': staleTs
				},
				body
			})
		} as never);
		expect(staleReq.status).toBe(400);
	});

	it('returns 400 when commerce.order.paid lacks data.requestKey', async () => {
		const secret = 'whsec_route_secret';
		resetEnv({ AZOA_COMMERCE_ENABLED: 'true', AZOA_WEBHOOK_SECRET: secret });
		const ts = new Date().toISOString();
		const body = JSON.stringify({
			id: 'evt_paid_missing_key',
			type: 'commerce.order.paid',
			data: {}
		});
		const response = await webhookPost({
			request: new Request('http://localhost/api/webhooks/azoa', {
				method: 'POST',
				headers: {
					'x-azoa-signature': sign(body, ts, secret),
					'x-azoa-timestamp': ts
				},
				body
			})
		} as never);
		expect(response.status).toBe(400);
	});

	it('returns 200 with received and outcome for valid signed event', async () => {
		const secret = 'whsec_route_secret';
		resetEnv({ AZOA_COMMERCE_ENABLED: 'true', AZOA_WEBHOOK_SECRET: secret });
		const ts = new Date().toISOString();
		const body = JSON.stringify({
			id: 'evt_payee_1',
			type: 'commerce.payee.updated',
			data: { payeeId: 'p_1', status: 'ready', readyToReceive: true }
		});
		const request = new Request('http://localhost/api/webhooks/azoa', {
			method: 'POST',
			headers: {
				'x-azoa-signature': sign(body, ts, secret),
				'x-azoa-timestamp': ts
			},
			body
		});
		const response = await webhookPost({ request } as never);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ received: true, outcome: 'payee_acknowledged' });
	});
});

describe('startAzoaCheckout', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetEnv(VALID_CONFIG);
		resetTxState();
		vi.restoreAllMocks();
	});

	it('uses ?draft= successUrl, issues guest cookie, namespaces idempotency key, and sends contract fields', async () => {
		const cartTime = new Date('2026-12-30T05:00:00Z');
		mockTxState.cartRow = { id: 3, updatedAt: cartTime };
		mockTxState.sellers = [{ id: 9, userId: 'seller_user_9' }];
		mockTxState.affiliates = [{ id: 12, userId: 'aff_user_12' }];
		mockCreateFromCart.mockResolvedValue({ id: 'draft_guest_1' });
		mockGetWithItems.mockResolvedValue({
			draft: {
				id: 'draft_guest_1',
				reference: 'cd_guest_ref',
				userId: null,
				status: 'pending_session',
				currency: 'usd',
				sourceCartUpdatedAt: cartTime,
				affiliateId: 12,
				affiliateLinkId: null,
				affiliateCommissionMinor: 300,
				shippingMinor: 500,
				taxMinor: 240,
				totalMinor: 3740
			},
			items: [
				{
					productSku: 'FERN-SKU',
					productName: 'Silver Fern',
					sellerId: 9,
					quantity: 1,
					unitPriceMinor: 3000,
					totalPriceMinor: 3000
				}
			]
		});

		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(
				JSON.stringify({
					isError: false,
					result: {
						orderId: 'ord_g1',
						claimId: 'clm_g1',
						checkoutSessionId: 'cs_g1',
						checkoutUrl: 'https://checkout.azoa.test/cs_g1',
						status: 'pending'
					}
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			)
		);

		const result = await startAzoaCheckout(
			{
				url: new URL('https://aevani.test/api/checkout'),
				locals: { user: null },
				cookies: {}
			} as never,
			'cart-key-1234'
		);

		expect(result).toEqual({ kind: 'redirect', url: 'https://checkout.azoa.test/cs_g1' });
		expect(mockSupersedeStaleCheckout).toHaveBeenCalledWith(3);
		expect(mockIssueForDraft).toHaveBeenCalledWith('draft_guest_1', expect.any(Date));
		expect(mockSetGuestCookie).toHaveBeenCalledTimes(1);

		const attemptInsert = mockTxState.inserted.find(
			(i) => i.table === schema.checkoutPaymentAttempt
		);
		expect((attemptInsert?.values as Record<string, unknown>).providerIdempotencyKey).toBe(
			'draft_guest_1:cart-key-1234'
		);

		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body.successUrl).toBe('https://aevani.test/checkout/success?draft=cd_guest_ref');
		expect(body.currency).toBe('USD');
		expect(body.lines[0]).toMatchObject({
			productRef: 'FERN-SKU',
			name: 'Silver Fern',
			payeeSubject: 'seller_user_9'
		});
		expect(body.affiliatePayeeSubject).toBe('aff_user_12');
		expect(body.shippingMinor).toBe(500);
		expect(body.taxMinor).toBe(240);
		expect(body.customerEmail).toBeNull();
	});

	it('quarantines both payment attempt and checkout draft on 5xx AZOA failure', async () => {
		const cartTime = new Date('2026-12-30T05:00:00Z');
		mockTxState.cartRow = { id: 3, updatedAt: cartTime };
		mockCreateFromCart.mockResolvedValue({ id: 'draft_q1' });
		mockGetWithItems.mockResolvedValue({
			draft: {
				id: 'draft_q1',
				reference: 'cd_q1',
				userId: 'buyer_1',
				status: 'pending_session',
				currency: 'usd',
				sourceCartUpdatedAt: cartTime,
				affiliateId: null,
				affiliateLinkId: null,
				affiliateCommissionMinor: 0,
				shippingMinor: 500,
				taxMinor: 0,
				totalMinor: 2500
			},
			items: []
		});

		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ code: 'server_error', message: 'boom' }), {
				status: 502,
				headers: { 'content-type': 'application/json' }
			})
		);

		await expect(
			startAzoaCheckout(
				{
					url: new URL('https://aevani.test/api/checkout'),
					locals: { user: { id: 'buyer_1', email: 'b@example.com' } },
					cookies: {}
				} as never,
				'cart-key-5xx'
			)
		).rejects.toBeInstanceOf(AzoaApiError);

		expect(
			mockTxState.updated.some(
				(u) =>
					u.table === schema.checkoutPaymentAttempt &&
					(u.values as Record<string, unknown>).status === 'quarantined'
			)
		).toBe(true);
		expect(
			mockTxState.updated.some(
				(u) =>
					u.table === schema.checkoutDraft &&
					(u.values as Record<string, unknown>).status === 'quarantined'
			)
		).toBe(true);
		expect(mockReleaseReservations).not.toHaveBeenCalled();
	});
});

describe('PayoutSetup component & route guards', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetEnv(VALID_CONFIG);
		vi.restoreAllMocks();
	});

	it('renders exact unavailable message with no form and no Stripe reference when disabled', () => {
		const { body } = render(PayoutSetup, { props: { available: false } });
		expect(body).toContain('Payout setup is not available yet.');
		expect(body).not.toContain('<form');
		expect(body).not.toMatch(/stripe/i);
	});

	it('does NOT treat status="active" with readyToReceive=false as ready (H3)', () => {
		const { body } = render(PayoutSetup, {
			props: {
				available: true,
				status: 'active',
				readyToReceive: false,
				readinessReason: 'Tax form required'
			}
		});
		expect(body).toContain('Pending verification');
		expect(body).not.toContain('Ready to receive payouts');
		expect(body).toContain('Tax form required');
		expect(body).toContain('<form');
		expect(body).toContain('action="?/setup"');
	});

	it('renders POST setup form when not_started and external link when claimUrl/hostedSetupUrl exists', () => {
		const notStarted = render(PayoutSetup, {
			props: { available: true, status: 'not_started', readyToReceive: false }
		});
		expect(notStarted.body).toContain('Not started');
		expect(notStarted.body).toContain('<form');
		expect(notStarted.body).toContain('Start payout setup');

		const withLink = render(PayoutSetup, {
			props: {
				available: true,
				status: 'pending_verification',
				readyToReceive: false,
				readinessReason: 'Bank details needed',
				hostedSetupUrl: 'https://azoa.example.org/payouts/setup'
			}
		});
		expect(withLink.body).toContain('Pending verification');
		expect(withLink.body).toContain('Bank details needed');
		expect(withLink.body).toContain('href="https://azoa.example.org/payouts/setup"');
		expect(withLink.body).toContain('rel="noopener noreferrer"');
		expect(withLink.body).not.toContain('<form');
		expect(withLink.body).not.toMatch(/stripe/i);
	});

	it('guards affiliate payout routes to affiliate role with existing affiliate record (M1)', async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch');

		const adminSettings = await affiliateSettingsLoad({
			locals: { user: { id: 'admin_1', role: 'admin' } }
		} as never);
		const adminPayouts = await affiliatePayoutsLoad({
			locals: { user: { id: 'admin_1', role: 'admin' } }
		} as never);
		expect(adminSettings).toEqual({ payoutSetup: { available: false } });
		expect(adminPayouts).toEqual({ payoutSetup: { available: false } });
		expect(fetchSpy).not.toHaveBeenCalled();

		mockGetAffiliateByUserId.mockResolvedValue(null);
		const missingRow = await affiliatePayoutsLoad({
			locals: { user: { id: 'aff_no_row', role: 'affiliate' } }
		} as never);
		expect(missingRow).toEqual({ payoutSetup: { available: false } });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('seller load uses read-only GET by-subject and actions.setup calls POST invitePayee', async () => {
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ code: 'not_found', message: 'missing' }), { status: 404 })
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						isError: false,
						result: {
							payeeId: 'payee_s1',
							subProductId: 'aevani-store',
							environment: 'test',
							subject: 's1',
							kind: 'seller',
							status: 'invited',
							readyToReceive: false,
							claimToken: 'ctok_s1'
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
			);

		const loadResult = (await sellerPayoutsLoad({
			locals: { user: { id: 's1', role: 'seller' } },
			url: new URL('http://localhost/seller/payouts')
		} as never)) as { payoutSetup: Record<string, unknown> };
		expect(loadResult.payoutSetup).toMatchObject({
			available: true,
			status: 'not_started',
			readyToReceive: false
		});
		expect(fetchSpy.mock.calls[0][1]?.method).toBe('GET');

		const actionResult = await sellerPayoutsActions.setup({
			locals: { user: { id: 's1', role: 'seller' } },
			url: new URL('http://localhost/seller/payouts')
		} as never);
		expect(fetchSpy.mock.calls[1][1]?.method).toBe('POST');
		expect((actionResult as { payoutSetup: { claimUrl: string } }).payoutSetup.claimUrl).toBe(
			'https://azoa.example.org/payouts/onboarding?payeeId=payee_s1&claim=ctok_s1'
		);
	});

	it('resolves orderRequestKey ahead of refund requestKey on commerce.order.refunded (NEW-C1)', async () => {
		mockTxState.existingOrder = { id: 88, status: 'confirmed', totalAmount: '25.00' };
		mockTxState.sellerEarnings = [];
		const outcome = await processAzoaWebhookEvent({
			id: 'evt_ref_order_key',
			type: 'commerce.order.refunded',
			data: { orderRequestKey: 'cd_order_88', requestKey: 'ref_key_99' }
		});
		expect(outcome).toEqual({ handled: true, outcome: 'refunded', orderId: 88 });
	});

	it('fails closed when AZOA_HOSTED_PAYOUT_SETUP_URL is unset (NEW-M2)', async () => {
		resetEnv({
			AZOA_COMMERCE_ENABLED: 'true',
			AZOA_API_BASE_URL: 'https://azoa.example.org',
			AZOA_API_KEY: 'azoa_test_key',
			AZOA_SUB_PRODUCT_ID: 'aevani-store',
			AZOA_WEBHOOK_SECRET: 'whsec_test_secret'
		});
		const fetchSpy = vi.spyOn(globalThis, 'fetch');

		const loadRes = await sellerPayoutsLoad({
			locals: { user: { id: 's1', role: 'seller' } },
			url: new URL('http://localhost/seller/payouts')
		} as never);
		expect(loadRes).toEqual({ payoutSetup: { available: false } });

		const actionRes = await sellerPayoutsActions.setup({
			locals: { user: { id: 's1', role: 'seller' } },
			url: new URL('http://localhost/seller/payouts')
		} as never);
		expect(actionRes).toMatchObject({ status: 503, data: { payoutSetup: { available: false } } });
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
