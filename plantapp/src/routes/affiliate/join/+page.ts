import type { PageLoad } from './$types';
import { getUser } from '$lib/loaders/protected';
import { createCallerClient } from '$lib/trpc/client';

export const load: PageLoad = async (event) => {
	const { programOpen, verificationEmailAvailable } = event.data;
	if (!programOpen) return { programOpen, user: null, affiliate: null, verificationEmailAvailable };
	const user = await getUser(event);
	if (!user) {
		return { programOpen, user: null, affiliate: null, verificationEmailAvailable };
	}

	try {
		const affiliate = await createCallerClient(event.fetch).affiliate.getMyAffiliate.query();
		return { programOpen, user, affiliate, verificationEmailAvailable };
	} catch {
		return { programOpen, user, affiliate: null, verificationEmailAvailable };
	}
};
