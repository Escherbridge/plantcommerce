import { error, json } from '@sveltejs/kit';
import { getCommerceAdapter } from '$lib/server/commerce/adapter';
import { parseCheckoutRequestBody } from '$lib/commerce/checkoutRequest';
import { CheckoutUnavailableError } from '$lib/server/commerce/checkoutAvailability';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const parsed = parseCheckoutRequestBody(await event.request.text());
	if (!parsed.ok) throw error(400, parsed.message);
	try {
		const adapter = await getCommerceAdapter(event);
		const idempotencyKey = parsed.idempotencyKey;
		const submission = await adapter.submitCheckout(event, idempotencyKey);
		return submission.kind === 'redirect'
			? json({ url: submission.url, mode: adapter.context.mode })
			: json({
					url: `/checkout/success?order=${encodeURIComponent(submission.reference)}`,
					mode: adapter.context.mode,
					reference: submission.reference
				});
	} catch (cause) {
		if (cause instanceof CheckoutUnavailableError) throw error(503, cause.message);
		throw error(
			400,
			cause instanceof Error
				? cause.message
				: 'Unable to start checkout. Please review your cart and try again.'
		);
	}
};
