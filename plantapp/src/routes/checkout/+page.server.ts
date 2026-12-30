import { error, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { parseCheckoutRequestBody } from '$lib/commerce/checkoutRequest';
import { getCommerceAdapter } from '$lib/server/commerce/adapter';
import { CheckoutUnavailableError } from '$lib/server/commerce/checkoutAvailability';

export const load: PageServerLoad = async (event) => {
	const adapter = await getCommerceAdapter(event);
	try {
		return { context: adapter.context, review: await adapter.getCheckoutReview(event) };
	} catch {
		throw redirect(303, '/cart');
	}
};

export const actions: Actions = {
	submit: async (event) => {
		const data = await event.request.formData();
		const idempotencyKey = data.get('idempotencyKey');
		const parsed = parseCheckoutRequestBody(JSON.stringify({ idempotencyKey }));
		if (!parsed.ok) throw error(400, parsed.message);
		const adapter = await getCommerceAdapter(event);
		try {
			const submission = await adapter.submitCheckout(event, parsed.idempotencyKey);
			throw redirect(
				303,
				submission.kind === 'redirect'
					? submission.url
					: `/checkout/success?order=${encodeURIComponent(submission.reference)}`
			);
		} catch (cause) {
			if (cause instanceof CheckoutUnavailableError) throw error(503, cause.message);
			throw cause;
		}
	}
};
