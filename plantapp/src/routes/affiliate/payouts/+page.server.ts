import { fail } from '@sveltejs/kit';
import { AzoaCommerceClient, buildHostedPayoutSetupUrl } from '$lib/server/azoa/client';
import { isAzoaCommerceEnabled, readAzoaCommerceConfig } from '$lib/server/azoa/config';
import { AffiliateService } from '$lib/server/services/affiliate';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!isAzoaCommerceEnabled() || !locals.user || locals.user.role !== 'affiliate') {
		return {
			payoutSetup: {
				available: false as const
			}
		};
	}

	const affiliate = await AffiliateService.getAffiliateByUserId(locals.user.id);
	if (!affiliate) {
		return {
			payoutSetup: {
				available: false as const
			}
		};
	}

	try {
		const config = readAzoaCommerceConfig();
		if (!config || !config.hostedPayoutSetupUrl) {
			return { payoutSetup: { available: false as const } };
		}
		const client = new AzoaCommerceClient(config);
		const payee = await client.getPayeeBySubject({
			subject: locals.user.id,
			kind: 'affiliate',
			environment: config.environment
		});
		if (!payee) {
			return {
				payoutSetup: {
					available: true as const,
					status: 'not_started',
					readyToReceive: false,
					readinessReason: null,
					hostedSetupUrl: null,
					claimUrl: null,
					setupAction: '?/setup',
					errorMessage: null
				}
			};
		}
		return {
			payoutSetup: {
				available: true as const,
				status: payee.status,
				readyToReceive: payee.readyToReceive,
				readinessReason: payee.readinessReason,
				hostedSetupUrl: payee.readyToReceive
					? buildHostedPayoutSetupUrl(config.hostedPayoutSetupUrl, payee)
					: null,
				claimUrl: null,
				setupAction: '?/setup',
				errorMessage: null
			}
		};
	} catch {
		return {
			payoutSetup: {
				available: true as const,
				status: null,
				readyToReceive: false,
				readinessReason: null,
				hostedSetupUrl: null,
				claimUrl: null,
				setupAction: '?/setup',
				errorMessage: 'Unable to load payout status right now. Please try again.'
			}
		};
	}
};

export const actions: Actions = {
	setup: async ({ locals }) => {
		if (!locals.user || locals.user.role !== 'affiliate') {
			return fail(403, { payoutSetup: { available: false as const } });
		}
		if (!isAzoaCommerceEnabled()) {
			return fail(503, { payoutSetup: { available: false as const } });
		}

		const affiliate = await AffiliateService.getAffiliateByUserId(locals.user.id);
		if (!affiliate) {
			return fail(403, { payoutSetup: { available: false as const } });
		}

		try {
			const config = readAzoaCommerceConfig();
			if (!config || !config.hostedPayoutSetupUrl) {
				return fail(503, { payoutSetup: { available: false as const } });
			}
			const client = new AzoaCommerceClient(config);
			const payee = await client.invitePayee({
				subject: locals.user.id,
				kind: 'affiliate',
				environment: config.environment
			});
			return {
				payoutSetup: {
					available: true as const,
					status: payee.status,
					readyToReceive: payee.readyToReceive,
					readinessReason: payee.readinessReason,
					hostedSetupUrl: null,
					claimUrl: buildHostedPayoutSetupUrl(config.hostedPayoutSetupUrl, payee),
					setupAction: '?/setup',
					errorMessage: null
				}
			};
		} catch {
			return fail(502, {
				payoutSetup: {
					available: true as const,
					status: null,
					readyToReceive: false,
					readinessReason: null,
					hostedSetupUrl: null,
					claimUrl: null,
					setupAction: '?/setup',
					errorMessage: 'Unable to start payout setup right now. Please try again.'
				}
			});
		}
	}
};
