import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { AffiliateAttributionService } from '$lib/server/affiliateAttribution';
import { canonicalProductPathForId } from '$lib/server/catalog/productPath';

export const load: PageServerLoad = async ({ params, cookies, locals }) => {
	const { linkCode } = params;
	const affiliateLink = await AffiliateAttributionService.recordRedirect(
		linkCode,
		cookies,
		locals.user?.id
	);

	if (!affiliateLink) {
		throw redirect(302, '/');
	}

	// The stored original_url is only a snapshot (older rows lack the category segment); resolve the live product.
	throw redirect(302, (await canonicalProductPathForId(affiliateLink.productId)) ?? '/products');
};
