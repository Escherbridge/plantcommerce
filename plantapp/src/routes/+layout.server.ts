import type { LayoutServerLoad } from './$types';
import { isAffiliateAttributionEnabled } from '$lib/server/affiliateAttribution';
import { toPublicSession, toPublicSessionUser } from '$lib/server/auth';
import { isCheckoutAvailable } from '$lib/server/commerce/checkoutAvailability';
import { resolveCommerceMode } from '$lib/server/commerce/runtime';

export const load: LayoutServerLoad = async (event) => {
	const { locals } = event;
	return {
		user: toPublicSessionUser(locals.user),
		session: toPublicSession(locals.session),
		commerceMode: resolveCommerceMode(event),
		checkoutAvailable: isCheckoutAvailable(),
		affiliateProgramOpen: isAffiliateAttributionEnabled()
	};
};
