// The only place Aevani creates Stripe money objects; every one carries brand, reference and kind.
// Shared-account rules and rationale: see src/lib/server/AGENTS.md "Shared Stripe account".
import { env } from '$env/dynamic/private';
import type Stripe from 'stripe';

/** The brand value every Aevani object carries in `eb_brand`. */
export const BRAND = 'aevani';

/** What the money is, in `eb_kind`. */
export type StripeKind =
	| 'checkout'
	| 'refund'
	| 'seller_transfer'
	| 'affiliate_transfer'
	| 'transfer_reversal'
	| 'connect_account';

/** Bumped when the request parameters of any create call change (Stripe rejects a reused key with new parameters). */
export const STRIPE_REQUEST_VERSION = 'v2';

/** Account statement prefix is ESCHERBRID (10) + "* " (2), so the suffix may use at most 10 characters. */
export const DEFAULT_STATEMENT_DESCRIPTOR_SUFFIX = 'AEVANI';
const MAX_SUFFIX_LENGTH = 22 - 'ESCHERBRID* '.length;

/** The card statement suffix; STRIPE_STATEMENT_DESCRIPTOR_SUFFIX overrides it when it is valid for the complete descriptor. */
export function statementDescriptorSuffix(): string {
	const configured = env.STRIPE_STATEMENT_DESCRIPTOR_SUFFIX?.trim();
	const valid =
		configured &&
		configured.length <= MAX_SUFFIX_LENGTH &&
		/[A-Za-z]/.test(configured) &&
		!/[<>\\'"*]/.test(configured) &&
		/^[\x20-\x7e]+$/.test(configured);
	return valid ? configured : DEFAULT_STATEMENT_DESCRIPTOR_SUFFIX;
}

export type BrandStamp = { ref: string; kind: StripeKind };

export const orderRef = (orderId: number | string) => `order:${orderId}`;
export const draftRef = (draftReference: string) => `draft:${draftReference}`;

/** The three keys that say whose money an object is. Spread last so a caller cannot override them. */
export function brandMetadata(stamp: BrandStamp): {
	eb_brand: string;
	eb_ref: string;
	eb_kind: StripeKind;
} {
	return { eb_brand: BRAND, eb_ref: stamp.ref, eb_kind: stamp.kind };
}

function stamped(metadata: Record<string, string> | undefined, stamp: BrandStamp) {
	return { ...(metadata ?? {}), ...brandMetadata(stamp) };
}

/** The key Stripe sees: every create call carries the request-shape version. */
function versioned(options?: { idempotencyKey?: string }) {
	if (!options?.idempotencyKey) return options;
	return { ...options, idempotencyKey: `${options.idempotencyKey}:${STRIPE_REQUEST_VERSION}` };
}

export type CheckoutParams = NonNullable<
	Parameters<InstanceType<typeof Stripe>['checkout']['sessions']['create']>[0]
>;

/** Creates a Checkout Session; the stamp lands on the session and on its PaymentIntent (so charges, refunds and disputes carry it). */
export function createCheckoutSession(
	client: Pick<Stripe, 'checkout'>,
	params: CheckoutParams,
	stamp: BrandStamp,
	options?: { idempotencyKey?: string }
): Promise<Stripe.Checkout.Session> {
	return client.checkout.sessions.create(
		{
			...params,
			metadata: stamped(params.metadata as Record<string, string> | undefined, stamp),
			payment_intent_data: {
				...params.payment_intent_data,
				metadata: stamped(
					params.payment_intent_data?.metadata as Record<string, string> | undefined,
					stamp
				),
				statement_descriptor_suffix: statementDescriptorSuffix()
			}
		},
		versioned(options)
	);
}

/** A transfer is always bound to the charge that funded it; no `transfer_group` is ever sent with it. */
export type BoundTransferParams = {
	amount: number;
	currency: string;
	destination: string;
	source_transaction: string;
	metadata?: Record<string, string>;
};

export type TransferCreator = {
	transfers: {
		create: (
			params: BoundTransferParams,
			options?: TransferRequestOptions
		) => Promise<{ id: string }>;
	};
};

/** Per-request bounds on every transfer create: 30 s timeout, at most one network retry (AGENTS.md "Held money"). */
export const TRANSFER_TIMEOUT_MS = 30_000;
export const TRANSFER_MAX_NETWORK_RETRIES = 1;
export type TransferRequestOptions = {
	idempotencyKey?: string;
	timeout?: number;
	maxNetworkRetries?: number;
};

/** Creates a transfer bound to its funding charge, so it cannot draw on another brand's balance. */
export function createTransfer(
	client: TransferCreator,
	params: BoundTransferParams,
	stamp: BrandStamp,
	options?: { idempotencyKey?: string }
): Promise<{ id: string }> {
	if (!params.source_transaction) {
		throw new Error('A transfer must name the charge that funds it (source_transaction)');
	}
	return client.transfers.create(
		{ ...params, metadata: stamped(params.metadata, stamp) },
		{
			...versioned(options),
			timeout: TRANSFER_TIMEOUT_MS,
			maxNetworkRetries: TRANSFER_MAX_NETWORK_RETRIES
		}
	);
}

export type ReversalCreator = {
	transfers: {
		createReversal: (
			transferId: string,
			params: { amount?: number; metadata?: Record<string, string> },
			options?: { idempotencyKey?: string }
		) => Promise<{ id: string }>;
	};
};

/** Creates a transfer reversal with brand metadata. */
export function createTransferReversal(
	client: ReversalCreator,
	transferId: string,
	params: { amount?: number; metadata?: Record<string, string> },
	stamp: BrandStamp,
	options?: { idempotencyKey?: string }
): Promise<{ id: string }> {
	return client.transfers.createReversal(
		transferId,
		{ ...params, metadata: stamped(params.metadata, stamp) },
		versioned(options)
	);
}

/** Creates a refund with brand metadata. */
export function createRefund(
	client: Pick<Stripe, 'refunds'>,
	params: Stripe.RefundCreateParams,
	stamp: BrandStamp,
	options?: { idempotencyKey?: string }
): Promise<Stripe.Refund> {
	return client.refunds.create(
		{ ...params, metadata: stamped(params.metadata as Record<string, string> | undefined, stamp) },
		versioned(options)
	);
}

export type ConnectAccountParams = Stripe.AccountCreateParams;
export type AccountCreator = {
	accounts: {
		create: (
			params: ConnectAccountParams,
			options?: { idempotencyKey?: string }
		) => Promise<{ id: string }>;
	};
};

/** Creates a v1 connected account with brand metadata; moves no money. */
export function createConnectedAccount(
	client: AccountCreator,
	params: ConnectAccountParams,
	stamp: BrandStamp,
	options?: { idempotencyKey?: string }
): Promise<{ id: string }> {
	return client.accounts.create(
		{ ...params, metadata: stamped(params.metadata as Record<string, string> | undefined, stamp) },
		versioned(options)
	);
}

export type AccountLinkParams = Stripe.AccountLinkCreateParams;
export type AccountLinkCreator = {
	accountLinks: { create: (params: AccountLinkParams) => Promise<{ url: string }> };
};

/** Creates a v1 hosted onboarding link; the link object carries no metadata. */
export function createAccountLink(
	client: AccountLinkCreator,
	params: AccountLinkParams
): Promise<{ url: string }> {
	return client.accountLinks.create(params);
}

/** Expires an open Checkout Session so it can no longer be paid. */
export function expireCheckoutSession(
	client: Pick<Stripe, 'checkout'>,
	sessionId: string
): Promise<Stripe.Checkout.Session> {
	return client.checkout.sessions.expire(sessionId);
}

export type AccountReader = {
	accounts: {
		list: (params: { limit: number; starting_after?: string }) => Promise<{
			data: { id: string; metadata?: Record<string, string> | null }[];
			has_more: boolean;
		}>;
		retrieve: (id: string) => Promise<unknown>;
	};
};

/** One page of connected accounts, newest first (the API has no metadata filter). */
export function listConnectedAccounts(client: AccountReader, startingAfter?: string) {
	return client.accounts.list({
		limit: 100,
		...(startingAfter ? { starting_after: startingAfter } : {})
	});
}

/** Reads one connected account, for readiness when no webhook arrived. */
export function retrieveConnectedAccount(
	client: AccountReader,
	accountId: string
): Promise<unknown> {
	return client.accounts.retrieve(accountId);
}
