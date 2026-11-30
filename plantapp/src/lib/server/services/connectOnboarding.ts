import { redactSecrets } from '$lib/server/logRedaction';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { getStripeClient } from '$lib/server/stripe';
import {
	createAccountLink,
	createConnectedAccount,
	type AccountCreator,
	type AccountLinkCreator,
	type AccountLinkParams,
	type AccountReader,
	listConnectedAccounts,
	type ConnectAccountParams
} from '$lib/server/stripeBrand';
import { AffiliateService } from './affiliate';
import { PayoutAccountService } from './payoutAccount';
import { SellerService } from './seller';

/** Who carries what on a connected account: Stripe manages risk and covers losses, Aevani stays the fee payer. See AGENTS.md "Connected accounts". */
export const CONNECT_ACCOUNT_RESPONSIBILITIES = {
	dashboard: 'express',
	requirementCollection: 'stripe',
	lossesPayments: 'stripe',
	feesPayer: 'application'
} as const;

/** v1 account with Stripe-managed risk and the Express dashboard. US only. */
export function connectedAccountCreateParams(input: {
	metadata: Record<string, string>;
}): ConnectAccountParams {
	return {
		country: 'US',
		controller: {
			stripe_dashboard: { type: CONNECT_ACCOUNT_RESPONSIBILITIES.dashboard },
			requirement_collection: CONNECT_ACCOUNT_RESPONSIBILITIES.requirementCollection,
			losses: { payments: CONNECT_ACCOUNT_RESPONSIBILITIES.lossesPayments },
			fees: { payer: CONNECT_ACCOUNT_RESPONSIBILITIES.feesPayer }
		},
		capabilities: { transfers: { requested: true } },
		metadata: input.metadata
	};
}

/** v1 hosted onboarding link. */
export function onboardingLinkParams(input: {
	stripeAccountId: string;
	refreshUrl: string;
	returnUrl: string;
}): AccountLinkParams {
	if (!input.stripeAccountId.startsWith('acct_')) {
		throw new Error('Payout setup is missing a Stripe account id');
	}
	return {
		account: input.stripeAccountId,
		type: 'account_onboarding',
		refresh_url: input.refreshUrl,
		return_url: input.returnUrl
	};
}

export function connectOnboardingEnabled(source: Record<string, string | undefined>): boolean {
	return source.CONNECT_ONBOARDING_ENABLED?.trim() === 'true';
}

export function connectWebhookSecret(source: Record<string, string | undefined>): string | null {
	const secret = source.STRIPE_CONNECT_WEBHOOK_SECRET?.trim();
	if (!secret || secret.startsWith('whsec_replace') || secret.startsWith('whsec_placeholder')) {
		return null;
	}
	return secret;
}

export type PayoutSetupResult =
	| { kind: 'disabled' }
	| { kind: 'unavailable' }
	| { kind: 'redirect'; url: string };

type ConnectClient = AccountCreator &
	AccountLinkCreator &
	AccountReader & {
		accounts: { createLoginLink: (id: string) => Promise<{ url: string }> };
	};

async function localOwner(input: {
	userId: string;
	role: string;
	owner: 'seller' | 'affiliate';
}): Promise<
	{ ownerType: 'seller'; sellerId: number } | { ownerType: 'affiliate'; affiliateId: number } | null
> {
	if (input.owner === 'seller') {
		if (input.role !== 'seller') return null;
		const [existing] = await db
			.select()
			.from(table.seller)
			.where(eq(table.seller.userId, input.userId))
			.limit(1);
		const seller =
			existing ?? (await SellerService.createForSellerUser(db, { userId: input.userId }));
		return { ownerType: 'seller', sellerId: seller.id };
	}

	try {
		const affiliate = await AffiliateService.requireActiveAffiliateByUserId(input.userId);
		return { ownerType: 'affiliate', affiliateId: affiliate.id };
	} catch {
		return null;
	}
}

/** A Stripe SDK error (any subclass), as opposed to a bug in our own code. */
function isStripeError(error: unknown): error is { type: string; code?: string; message?: string } {
	return (
		typeof error === 'object' &&
		error !== null &&
		typeof (error as { type?: unknown }).type === 'string' &&
		/^Stripe/.test((error as { type: string }).type)
	);
}

/**
 * Run one Stripe call for payout setup. A Stripe refusal (Connect not enabled on the platform account, say) is logged once with its code and a trimmed, key-free message and becomes `null`, which callers
 * turn into `unavailable`. Anything that is not a Stripe error is our bug and is rethrown.
 */
async function stripeSetupCall<T>(step: string, call: () => Promise<T>): Promise<T | null> {
	try {
		return await call();
	} catch (error) {
		if (!isStripeError(error)) throw error;
		console.error(
			`[Connect] Stripe refused ${step}: ${error.type} ${error.code ?? ''} ${redactSecrets(String(error.message ?? '')).slice(0, 300)}`.trim()
		);
		return null;
	}
}

function clientOrNull(explicit: ConnectClient | null | undefined): ConnectClient | null {
	if (explicit) return explicit;
	try {
		return getStripeClient() as unknown as ConnectClient;
	} catch {
		return null;
	}
}

const ACCOUNT_LOOKUP_PAGE_LIMIT = 10;

/** The Aevani connected account stamped with this payout account id, searching up to 1000 accounts. */
async function findAccountForPayoutAccount(
	stripe: AccountReader,
	payoutAccountId: string
): Promise<string | null> {
	let startingAfter: string | undefined;
	for (let page = 0; page < ACCOUNT_LOOKUP_PAGE_LIMIT; page += 1) {
		const result = await listConnectedAccounts(stripe, startingAfter);
		const hit = result.data.find(
			(account) =>
				account.metadata?.payout_account_id === payoutAccountId &&
				account.metadata?.eb_brand === 'aevani'
		);
		if (hit) return hit.id;
		if (!result.has_more || result.data.length === 0) return null;
		startingAfter = result.data[result.data.length - 1].id;
	}
	return null;
}

/** Opens Stripe hosted onboarding. Does nothing, and does not call Stripe, when onboarding is off. */
export async function beginOnboarding(input: {
	enabled: boolean;
	userId: string;
	role: string;
	owner: 'seller' | 'affiliate';
	refreshUrl: string;
	returnUrl: string;
	stripeClient?: ConnectClient | null;
}): Promise<PayoutSetupResult> {
	if (!input.enabled) return { kind: 'disabled' };
	const owner = await localOwner(input);
	if (!owner) return { kind: 'unavailable' };
	const record = await PayoutAccountService.ensureLocal(db, owner);
	const stripe = clientOrNull(input.stripeClient);
	if (!stripe) return { kind: 'unavailable' };

	let stripeAccountId = record.stripeAccountId;
	if (!stripeAccountId) {
		// A create whose attach was lost may be older than Stripe's 24 h idempotency window: adopt it, never make a second.
		const found = await stripeSetupCall('account lookup', async () => ({
			id: await findAccountForPayoutAccount(stripe, record.id)
		}));
		if (!found) return { kind: 'unavailable' };
		stripeAccountId = found.id;
		if (stripeAccountId) await PayoutAccountService.attachStripeAccount(record.id, stripeAccountId);
	}
	if (!stripeAccountId) {
		const created = await stripeSetupCall('account creation', () =>
			createConnectedAccount(
				stripe,
				connectedAccountCreateParams({
					metadata: { payout_account_id: record.id, owner_type: owner.ownerType }
				}),
				{ ref: `payout_account:${record.id}`, kind: 'connect_account' },
				{ idempotencyKey: `connect-account:v1:${record.id}` }
			)
		);
		if (!created) return { kind: 'unavailable' };
		stripeAccountId = created.id;
		await PayoutAccountService.attachStripeAccount(record.id, stripeAccountId);
	}

	const accountId = stripeAccountId;
	const link = await stripeSetupCall('onboarding link', () =>
		createAccountLink(
			stripe,
			onboardingLinkParams({
				stripeAccountId: accountId,
				refreshUrl: input.refreshUrl,
				returnUrl: input.returnUrl
			})
		)
	);
	if (!link?.url) return { kind: 'unavailable' };
	return { kind: 'redirect', url: link.url };
}

/** Express Dashboard login. Does nothing, and does not call Stripe, when onboarding is off. */
export async function beginExpressDashboard(input: {
	enabled: boolean;
	userId: string;
	owner: 'seller' | 'affiliate';
	stripeClient?: ConnectClient | null;
}): Promise<PayoutSetupResult> {
	if (!input.enabled) return { kind: 'disabled' };
	const owner = await localOwner({ ...input, role: input.owner });
	if (!owner) return { kind: 'unavailable' };
	const record = await PayoutAccountService.ensureLocal(db, owner);
	if (!record.stripeAccountId) return { kind: 'unavailable' };
	const stripe = clientOrNull(input.stripeClient);
	if (!stripe) return { kind: 'unavailable' };
	const accountId = record.stripeAccountId;
	const link = await stripeSetupCall('dashboard link', () =>
		stripe.accounts.createLoginLink(accountId)
	);
	if (!link?.url) return { kind: 'unavailable' };
	return { kind: 'redirect', url: link.url };
}
