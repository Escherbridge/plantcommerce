import { redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { env } from '$env/dynamic/private';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { AffiliateService } from './affiliate';
import { redactSecrets } from '$lib/server/logRedaction';
import { getStripeClient } from '$lib/server/stripe';
import { retrieveConnectedAccount, type AccountReader } from '$lib/server/stripeBrand';
import { connectAccountSnapshot } from './connectAccountStatus';
import { PayoutAccountService, type PayoutOwner, type PayoutSetupStatus } from './payoutAccount';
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
					role: input.user.role,
					owner: input.owner,
					refreshUrl: `${input.url.origin}${base}/refresh`,
					returnUrl: `${input.url.origin}${base}/return`
				});
	if (result.kind === 'redirect') throw redirect(303, result.url);
	if (result.kind === 'disabled') return { notice: 'Payout setup is not turned on.' };
	return { notice: 'Payout setup is not available yet.' };
}

const READINESS_REFRESH_INTERVAL_MS = 30_000;

/**
 * Reads the account at Stripe and applies it like a webhook would, so a missed Connect webhook cannot leave an
 * account "setting up" forever. `always` is the onboarding return; `if_stale` (page load) skips ready accounts and
 * any account touched in the last 30 s (every refresh and webhook touches it), which is the rate limit.
 */
async function refreshReadiness(
	owner: PayoutOwner,
	mode: 'always' | 'if_stale',
	now = new Date()
): Promise<void> {
	if (!connectOnboardingEnabled(env)) return;
	const [row] = await db
		.select({
			stripeAccountId: table.payoutAccount.stripeAccountId,
			transfersActive: table.payoutAccount.transfersActive,
			updatedAt: table.payoutAccount.updatedAt
		})
		.from(table.payoutAccount)
		.where(
			owner.ownerType === 'seller'
				? eq(table.payoutAccount.sellerId, owner.sellerId)
				: eq(table.payoutAccount.affiliateId, owner.affiliateId)
		)
		.limit(1);
	if (!row?.stripeAccountId) return;
	if (
		mode === 'if_stale' &&
		(row.transfersActive || now.getTime() - row.updatedAt.getTime() < READINESS_REFRESH_INTERVAL_MS)
	) {
		return;
	}
	try {
		const account = await retrieveConnectedAccount(
			getStripeClient() as unknown as AccountReader,
			row.stripeAccountId
		);
		const snapshot = connectAccountSnapshot(account);
		if (snapshot && snapshot.stripeAccountId === row.stripeAccountId) {
			await PayoutAccountService.applyAccountSnapshot(snapshot, now);
		}
	} catch (error) {
		console.error(
			`[Connect] Could not refresh payout readiness: ${redactSecrets(String((error as Error)?.message ?? error)).slice(0, 200)}`
		);
	}
}

async function ownerFor(
	user: { id: string } | null,
	owner: 'seller' | 'affiliate'
): Promise<PayoutOwner | null> {
	if (!user) return null;
	if (owner === 'seller') {
		const [seller] = await db
			.select({ id: table.seller.id })
			.from(table.seller)
			.where(eq(table.seller.userId, user.id))
			.limit(1);
		return seller ? { ownerType: 'seller', sellerId: seller.id } : null;
	}
	try {
		const affiliate = await AffiliateService.requireActiveAffiliateByUserId(user.id);
		return { ownerType: 'affiliate', affiliateId: affiliate.id };
	} catch {
		return null;
	}
}

/** What the payout page shows: whether this signed-in owner can already receive payouts. */
export async function payoutSetupStatus(
	user: { id: string } | null,
	owner: 'seller' | 'affiliate',
	refresh?: 'always' | 'if_stale'
): Promise<PayoutSetupStatus> {
	const localOwner = await ownerFor(user, owner);
	if (!localOwner) return 'not_started';
	if (refresh) await refreshReadiness(localOwner, refresh);
	return await PayoutAccountService.statusFor(localOwner);
}
