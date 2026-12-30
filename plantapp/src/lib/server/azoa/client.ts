import type { AzoaCommerceConfig, AzoaEnvironment } from './config';

export type AzoaPayeeKind = 'seller' | 'affiliate';

export interface AzoaOrderLineInput {
	productRef: string;
	name: string;
	payeeSubject: string | null;
	quantity: number;
	unitMinor: number;
	amountMinor: number;
	itemClass: 'goods';
}

export interface CreateOrderCheckoutInput {
	requestKey: string;
	environment?: AzoaEnvironment;
	buyerUserId: string | null;
	customerEmail?: string | null;
	currency: string;
	lines: AzoaOrderLineInput[];
	affiliatePayeeSubject?: string | null;
	affiliateCommissionMinor: number;
	shippingMinor: number;
	taxMinor: number;
	successUrl: string;
	cancelUrl: string;
}

export interface CreateOrderCheckoutResult {
	orderId: string;
	claimId: string;
	checkoutSessionId: string;
	checkoutUrl: string | null;
	status: string;
}

export interface AzoaOrderResult {
	orderId: string;
	requestKey: string | null;
	status: string;
	currency: string;
	amountMinor: number | null;
	checkoutSessionId: string | null;
}

export interface InvitePayeeInput {
	subject: string;
	kind: AzoaPayeeKind;
	environment?: AzoaEnvironment;
}

export interface PayeeBySubjectInput {
	subject: string;
	kind: AzoaPayeeKind;
	environment?: AzoaEnvironment;
}

export interface PayeeStatusResult {
	payeeId: string;
	subProductId: string;
	environment: AzoaEnvironment;
	subject: string;
	kind: AzoaPayeeKind;
	status: string;
	readyToReceive: boolean;
	readinessReason: string | null;
}

export interface InvitePayeeResult extends PayeeStatusResult {
	claimToken?: string | null;
}

export class AzoaApiError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status: number, code: string) {
		super(message);
		this.name = 'AzoaApiError';
		this.status = status;
		this.code = code;
	}
}

/** Build the hosted payout setup URL without exposing any provider onboarding link. */
export function buildHostedPayoutSetupUrl(
	baseUrl: string | null | undefined,
	payee: { payeeId: string; claimToken?: string | null }
): string | null {
	if (!baseUrl || !baseUrl.trim()) return null;
	const separator = baseUrl.includes('?') ? '&' : '?';
	const claim =
		payee.claimToken && payee.claimToken.trim()
			? `&claim=${encodeURIComponent(payee.claimToken.trim())}`
			: '';
	return `${baseUrl}${separator}payeeId=${encodeURIComponent(payee.payeeId)}${claim}`;
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new AzoaApiError('Unexpected response from AZOA commerce API', 502, 'invalid_response');
	}
	return value as Record<string, unknown>;
}

function requireString(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== 'string' || !value.trim()) {
		throw new AzoaApiError(
			`AZOA commerce API response missing ${key}`,
			502,
			'invalid_response'
		);
	}
	return value;
}

/** Explicitly allowlist payee fields so onboarding URLs or provider account ids are never exposed. */
function pickPayeeStatus(raw: unknown, fallbackEnvironment: AzoaEnvironment): PayeeStatusResult {
	const record = asRecord(raw);
	const envValue = record.environment;
	const environment: AzoaEnvironment =
		envValue === 'live' || envValue === 'test' ? envValue : fallbackEnvironment;
	const kindValue = record.kind;
	const kind: AzoaPayeeKind = kindValue === 'affiliate' ? 'affiliate' : 'seller';
	return {
		payeeId: requireString(record, 'payeeId'),
		subProductId: requireString(record, 'subProductId'),
		environment,
		subject: requireString(record, 'subject'),
		kind,
		status: requireString(record, 'status'),
		readyToReceive: Boolean(record.readyToReceive),
		readinessReason: typeof record.readinessReason === 'string' ? record.readinessReason : null
	};
}

function pickInvitePayeeResult(
	raw: unknown,
	fallbackEnvironment: AzoaEnvironment
): InvitePayeeResult {
	const base = pickPayeeStatus(raw, fallbackEnvironment);
	const record = asRecord(raw);
	const claimToken =
		typeof record.claimToken === 'string' && record.claimToken.trim()
			? record.claimToken.trim()
			: null;
	return claimToken !== null ? { ...base, claimToken } : base;
}

function pickOrderCheckoutResult(raw: unknown): CreateOrderCheckoutResult {
	const record = asRecord(raw);
	const rawCheckoutUrl = record.checkoutUrl;
	const checkoutUrl =
		typeof rawCheckoutUrl === 'string' && rawCheckoutUrl.trim() ? rawCheckoutUrl : null;
	return {
		orderId: requireString(record, 'orderId'),
		claimId: requireString(record, 'claimId'),
		checkoutSessionId: requireString(record, 'checkoutSessionId'),
		checkoutUrl,
		status: requireString(record, 'status')
	};
}

function pickOrderResult(raw: unknown): AzoaOrderResult {
	const record = asRecord(raw);
	const orderRecord = asRecord(record.order);
	const claimRecord =
		record.claim && typeof record.claim === 'object' && !Array.isArray(record.claim)
			? (record.claim as Record<string, unknown>)
			: null;
	const rawCurrency = typeof orderRecord.currency === 'string' ? orderRecord.currency.trim() : '';
	return {
		orderId: requireString(orderRecord, 'id'),
		requestKey: typeof orderRecord.requestKey === 'string' ? orderRecord.requestKey : null,
		status: requireString(orderRecord, 'status'),
		currency: rawCurrency ? rawCurrency.toLowerCase() : 'usd',
		amountMinor:
			typeof orderRecord.totalMinor === 'number' && Number.isFinite(orderRecord.totalMinor)
				? orderRecord.totalMinor
				: null,
		checkoutSessionId:
			claimRecord && typeof claimRecord.stripeCheckoutSessionId === 'string'
				? claimRecord.stripeCheckoutSessionId
				: null
	};
}

export class AzoaCommerceClient {
	private readonly baseUrl: string;
	private readonly apiKey: string;
	private readonly subProductId: string;
	private readonly environment: AzoaEnvironment;
	private readonly fetchImpl: typeof fetch;

	constructor(
		config: Pick<AzoaCommerceConfig, 'baseUrl' | 'apiKey' | 'subProductId' | 'environment'>,
		fetchImpl: typeof fetch = fetch
	) {
		this.baseUrl = config.baseUrl.replace(/\/+$/, '');
		this.apiKey = config.apiKey;
		this.subProductId = config.subProductId;
		this.environment = config.environment;
		this.fetchImpl = fetchImpl;
	}

	private endpoint(pathSuffix: string): string {
		return `${this.baseUrl}/api/commerce/sub-products/${encodeURIComponent(this.subProductId)}${pathSuffix}`;
	}

	private redactMessage(rawMessage: string, fallback: string): string {
		return rawMessage.includes(this.apiKey) ? fallback : rawMessage;
	}

	private async requestJson(
		method: 'GET' | 'POST',
		pathSuffix: string,
		body?: unknown
	): Promise<unknown> {
		const headers: Record<string, string> = {
			'X-Api-Key': this.apiKey,
			Accept: 'application/json'
		};
		const init: RequestInit = { method, headers };
		if (method === 'POST') {
			headers['Content-Type'] = 'application/json';
			init.body = JSON.stringify(body ?? {});
		}

		const response = await this.fetchImpl(this.endpoint(pathSuffix), init);
		const text = await response.text();
		let parsed: unknown = null;
		if (text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = null;
			}
		}

		const record =
			parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;

		if (!response.ok) {
			const code =
				record && typeof record.code === 'string' && record.code.trim()
					? record.code
					: record && typeof record.error === 'string' && record.error.trim()
						? record.error
						: `http_${response.status}`;
			const fallback = `AZOA commerce API request failed with status ${response.status}`;
			const rawMessage =
				record && typeof record.message === 'string' && record.message.trim()
					? record.message
					: fallback;
			throw new AzoaApiError(this.redactMessage(rawMessage, fallback), response.status, code);
		}

		if (record && 'isError' in record) {
			if (record.isError === true) {
				const code =
					typeof record.code === 'string' && record.code.trim() ? record.code : 'azoa_error';
				const fallback = 'AZOA commerce API request failed';
				const rawMessage =
					typeof record.message === 'string' && record.message.trim()
						? record.message
						: fallback;
				throw new AzoaApiError(this.redactMessage(rawMessage, fallback), response.status, code);
			}
			return record.result;
		}

		return parsed;
	}

	async createOrderCheckout(input: CreateOrderCheckoutInput): Promise<CreateOrderCheckoutResult> {
		const payload: Record<string, unknown> = {
			requestKey: input.requestKey,
			environment: input.environment ?? this.environment,
			buyerUserId: input.buyerUserId,
			customerEmail: input.customerEmail ?? null,
			currency: input.currency.toUpperCase(),
			lines: input.lines,
			affiliateCommissionMinor: input.affiliateCommissionMinor,
			shippingMinor: input.shippingMinor,
			taxMinor: input.taxMinor,
			successUrl: input.successUrl,
			cancelUrl: input.cancelUrl
		};
		if (input.affiliatePayeeSubject && input.affiliateCommissionMinor > 0) {
			payload.affiliatePayeeSubject = input.affiliatePayeeSubject;
		}
		const raw = await this.requestJson('POST', '/orders', payload);
		return pickOrderCheckoutResult(raw);
	}

	async getOrder(orderId: string): Promise<AzoaOrderResult> {
		const raw = await this.requestJson('GET', `/orders/${encodeURIComponent(orderId)}`);
		return pickOrderResult(raw);
	}

	async invitePayee(input: InvitePayeeInput): Promise<InvitePayeeResult> {
		const environment = input.environment ?? this.environment;
		const raw = await this.requestJson('POST', '/payees', {
			subject: input.subject,
			kind: input.kind,
			environment
		});
		return pickInvitePayeeResult(raw, environment);
	}

	async getPayeeStatus(payeeId: string): Promise<PayeeStatusResult> {
		const raw = await this.requestJson('GET', `/payees/${encodeURIComponent(payeeId)}`);
		return pickPayeeStatus(raw, this.environment);
	}

	async getPayeeBySubject(input: PayeeBySubjectInput): Promise<PayeeStatusResult | null> {
		const environment = input.environment ?? this.environment;
		const params = new URLSearchParams({
			subject: input.subject,
			kind: input.kind,
			environment
		});
		try {
			const raw = await this.requestJson('GET', `/payees/by-subject?${params.toString()}`);
			return pickPayeeStatus(raw, environment);
		} catch (err) {
			if (err instanceof AzoaApiError && err.status === 404) {
				return null;
			}
			throw err;
		}
	}
}
