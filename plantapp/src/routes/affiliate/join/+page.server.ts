import type { PageServerLoad } from './$types';
import { verificationEmailAvailable } from '$lib/server/verificationEmailAvailable';
import { isAffiliateAttributionEnabled } from '$lib/server/affiliateAttribution';

/** The program is open only while tracked links can work; otherwise /affiliate's closed notice shows. */
export const load: PageServerLoad = () => {
	return {
		programOpen: isAffiliateAttributionEnabled(),
		verificationEmailAvailable: verificationEmailAvailable()
	};
};
