import type { Actions, PageServerLoad } from './$types';
import { payoutSetupStatus, runPayoutSetup } from '$lib/server/services/payoutSetupPage';

export const load: PageServerLoad = async ({ locals }) => ({
	notice: null as string | null,
	payoutStatus: await payoutSetupStatus(locals.user, 'affiliate', 'if_stale')
});

export const actions: Actions = {
	setup: async ({ locals, url }) =>
		runPayoutSetup({
			url,
			user: locals.user,
			owner: 'affiliate',
			action: 'setup'
		}),
	dashboard: async ({ locals, url }) =>
		runPayoutSetup({
			url,
			user: locals.user,
			owner: 'affiliate',
			action: 'dashboard'
		})
};
