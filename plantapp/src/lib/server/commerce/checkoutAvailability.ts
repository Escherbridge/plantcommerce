/** No payment provider is connected (direct Stripe removed 2026-11-30); flip when the AZOA route exists. */
export const CHECKOUT_AVAILABLE = false;

export const CHECKOUT_UNAVAILABLE_MESSAGE = 'Payments are not available yet.';

/** Thrown by checkout entry points while no payment provider is connected; routes answer 503. */
export class CheckoutUnavailableError extends Error {
	constructor() {
		super(CHECKOUT_UNAVAILABLE_MESSAGE);
		this.name = 'CheckoutUnavailableError';
	}
}
