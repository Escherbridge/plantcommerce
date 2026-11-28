// Secret redaction for server logs, and the structured (never free-text) summary of a Stripe failure.

const SECRET_PATTERNS: RegExp[] = [
	// No left boundary on purpose: a key glued to a word, `_` or `%3D` is still a key.
	/(?:sk|rk|pk|ek)_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/whsec_[A-Za-z0-9+/=]{16,}/g,
	/Bearer\s+[A-Za-z0-9._~+/=-]+/gi
];

/** Replace anything shaped like a Stripe key, webhook secret or bearer token. Use for every logged Stripe message. */
export function redactSecrets(text: string): string {
	return SECRET_PATTERNS.reduce((result, pattern) => result.replace(pattern, '[redacted]'), text);
}

export type StripeFailureFields = {
	type: string | null;
	code: string | null;
	declineCode: string | null;
	status: number | null;
	requestId: string | null;
};

const token = (value: unknown): string | null =>
	typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null;

/** Only structured, non-secret fields of a Stripe error; the message is deliberately not among them. */
export function stripeFailureFields(error: unknown): StripeFailureFields {
	const body =
		typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
	return {
		type: token(body.type),
		code: token(body.code),
		declineCode: token(body.decline_code ?? body.declineCode),
		status: typeof body.statusCode === 'number' ? body.statusCode : null,
		requestId: token(body.requestId)
	};
}

/** The persisted form: `transfer_failed;type=..;code=..;decline_code=..;status=..;request_id=..` (absent fields omitted). */
export function encodeTransferFailure(error: unknown): string {
	const fields = stripeFailureFields(error);
	const parts: [string, string | number | null][] = [
		['type', fields.type],
		['code', fields.code],
		['decline_code', fields.declineCode],
		['status', fields.status],
		['request_id', fields.requestId]
	];
	return [
		'transfer_failed',
		...parts.filter(([, value]) => value !== null).map(([key, value]) => `${key}=${value}`)
	].join(';');
}

const FAILURE_SENTENCES: Record<string, string> = {
	balance_insufficient: 'The platform Stripe balance was too low for the transfer.',
	account_invalid: 'The recipient Stripe account is not valid for transfers.',
	transfers_not_allowed: 'The recipient account cannot receive transfers yet.',
	rate_limit: 'Stripe rate-limited the request; it will be retried.',
	api_key_expired: 'The Stripe API key was rejected.',
	idempotency_key_in_use: 'Stripe is still processing an earlier attempt.'
};

/** A readable sentence for a stored failure reason, from its code only; generic when unknown. */
export function describeStoredFailure(stored: string | null): string | null {
	if (!stored) return null;
	if (!stored.startsWith('transfer_failed;')) return stored;
	const code = /;code=([^;]+)/.exec(stored)?.[1];
	if (code && FAILURE_SENTENCES[code]) return FAILURE_SENTENCES[code];
	const status = /;status=(\d+)/.exec(stored)?.[1];
	const detail = code ? ` (${code})` : status ? ` (HTTP ${status})` : '';
	return `Stripe did not accept the transfer${detail}. It will be retried.`;
}
