import type { PageServerLoad } from './$types';
import { isAffiliateAttributionEnabled } from '$lib/server/affiliateAttribution';

export const load: PageServerLoad = () => {
	return {
		programOpen: isAffiliateAttributionEnabled()
	};
};
