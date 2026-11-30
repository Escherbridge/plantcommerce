import { redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { env } from '$env/dynamic/private';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { AffiliateService } from './affiliate';
import { PayoutAccountService, type PayoutSetupStatus } from './payoutAccount';
import {
	beginExpressDashboard,
	beginOnboarding,
	connectOnboardingEnabled
} from './connectOnboarding';

export async function runPayoutSetup(input: {
	url: URL;
	user: { id: string; email: string; role: string } | null;
	owner: 'seller' | 'affiliate';
	action: 'setup' | 'dashboard';
}): Promise<{ notice: string }> {
	if (!input.user) return { notice: 'Sign in before setting up payouts.' };
	const enabled = connectOnboardingEnabled(env);
	const base = input.owner === 'seller' ? '/seller/payouts' : '/affiliate/payouts';
	const result =
		input.action === 'dashboard'
			? await beginExpressDashboard({
					enabled,
					userId: input.user.id,
					owner: input.owner
				})
			: await beginOnboarding({
					enabled,
					userId: input.user.id,
					email: input.user.email,
					role: input.user.role,
					owner: input.owner,
					refreshUrl: `${input.url.origin}${base}/refresh`,
					returnUrl: `${input.url.origin}${base}/return`
				});
	if (result.kind === 'redirect') throw redirect(303, result.url);
	if (result.kind === 'disabled') return { notice: 'Payout setup is not turned on.' };
	return { notice: 'Payout setup is not available yet.' };
}

/** What the payout page shows: whether this signed-in owner can already receive payouts. */
export async function payoutSetupStatus(
	user: { id: string } | null,
	owner: 'seller' | 'affiliate'
): Promise<PayoutSetupStatus> {
	if (!user) return 'not_started';
	if (owner === 'seller') {
		const [seller] = await db
			.select({ id: table.seller.id })
			.from(table.seller)
			.where(eq(table.seller.userId, user.id))
			.limit(1);
		return seller
			? await PayoutAccountService.statusFor({ ownerType: 'seller', sellerId: seller.id })
			: 'not_started';
	}
	try {
		const affiliate = await AffiliateService.requireActiveAffiliateByUserId(user.id);
		return await PayoutAccountService.statusFor({
			ownerType: 'affiliate',
			affiliateId: affiliate.id
		});
	} catch {
		return 'not_started';
	}
}
