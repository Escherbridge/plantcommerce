// The one definition of the "start checkout" request: the cart page builds it, /api/checkout parses it.
export const CHECKOUT_ENDPOINT = '/api/checkout';
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

export function newCheckoutAttemptKey(): string {
	return `cart-${crypto.randomUUID()}`;
}

/** Request init for POST /api/checkout; the same key for the same cart attempt yields the same session. */
export function buildCheckoutRequest(idempotencyKey: string): RequestInit {
	return {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify({ idempotencyKey })
	};
}

export type CheckoutRequestParse =
	| { ok: true; idempotencyKey: string }
	| { ok: false; message: string };

/** Validate a raw request body; never throws. */
export function parseCheckoutRequestBody(rawBody: string): CheckoutRequestParse {
	if (!rawBody.trim()) return { ok: false, message: 'Checkout request body is required' };
	let payload: unknown;
	try {
		payload = JSON.parse(rawBody);
	} catch {
		return { ok: false, message: 'Checkout request body must be valid JSON' };
	}
	const key = (payload as { idempotencyKey?: unknown } | null)?.idempotencyKey;
	if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
		return { ok: false, message: 'Checkout request needs a valid idempotencyKey' };
	}
	return { ok: true, idempotencyKey: key };
}
