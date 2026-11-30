import type { PageServerLoad } from './$types';
import { payoutSetupStatus } from '$lib/server/services/payoutSetupPage';

/** Stripe sends people back here after hosted onboarding: read the account now instead of waiting for a webhook. */
export const load: PageServerLoad = async ({ locals }) => ({
	payoutStatus: await payoutSetupStatus(locals.user, 'affiliate', 'always')
});
