// Test fake for the Connect calls payout setup makes. It refuses what real Stripe refused in the Escherbridge
// sandbox on 2026-11-29 (see src/lib/server/AGENTS.md "Connected accounts"), so code that regresses goes red.
import Stripe from 'stripe';

function refusal(code: string, message: string) {
	return new Stripe.errors.StripeInvalidRequestError({
		type: 'invalid_request_error',
		code,
		message,
		statusCode: 400
	});
}

type CreateParams = {
	country?: string;
	email?: string;
	controller?: {
		stripe_dashboard?: { type?: string };
		requirement_collection?: string;
		losses?: { payments?: string };
		fees?: { payer?: string };
	};
	capabilities?: { transfers?: { requested?: boolean } };
	metadata?: Record<string, string>;
};

export type FakeConnectStripe = ReturnType<typeof createConnectStripeFake>;

export function createConnectStripeFake() {
	const accounts: { id: string; params: CreateParams }[] = [];
	const reported = new Map<string, Record<string, unknown>>();
	const byKey = new Map<string, { id: string; fingerprint: string }>();
	const accountLinkCalls: Record<string, unknown>[] = [];
	const loginLinkCalls: string[] = [];
	const v2Calls: { create: unknown[]; accountLink: unknown[] } = { create: [], accountLink: [] };

	const retrieveCalls: string[] = [];
	const known = (id: string) => accounts.find((account) => account.id === id);

	return {
		accounts,
		accountLinkCalls,
		loginLinkCalls,
		retrieveCalls,
		/** Stripe forgets idempotency keys after 24 hours. */
		forgetIdempotencyKeys: () => byKey.clear(),
		/** What Stripe reports for an account from now on (the body of an account.updated). */
		report: (id: string, account: Record<string, unknown>) => void reported.set(id, account),
		v2Calls,
		client: {
			accounts: {
				create: async (params: CreateParams, options?: { idempotencyKey?: string }) => {
					const fingerprint = JSON.stringify(params);
					const replay = options?.idempotencyKey ? byKey.get(options.idempotencyKey) : undefined;
					if (replay) {
						if (replay.fingerprint !== fingerprint) {
							throw new Stripe.errors.StripeIdempotencyError({
								type: 'idempotency_error',
								message: 'Keys for idempotent requests can only be used with the same parameters.',
								statusCode: 400
							});
						}
						return { id: replay.id };
					}
					if (params.controller?.losses?.payments === 'application') {
						throw refusal(
							'account_creation_losses_collector_unavailable',
							'You tried to create a connected account with your platform as the losses collector. Set the losses collector to stripe.'
						);
					}
					const controller = params.controller ?? {};
					if (
						params.country !== 'US' ||
						controller.stripe_dashboard?.type !== 'express' ||
						controller.requirement_collection !== 'stripe' ||
						controller.losses?.payments !== 'stripe' ||
						controller.fees?.payer !== 'application' ||
						params.capabilities?.transfers?.requested !== true
					) {
						throw refusal(
							'parameter_invalid_empty',
							'The account shape is not one this fake accepts.'
						);
					}
					const id = `acct_fake_${accounts.length + 1}`;
					accounts.push({ id, params });
					if (options?.idempotencyKey) byKey.set(options.idempotencyKey, { id, fingerprint });
					return { id, type: 'none', controller: { type: 'application' } };
				},
				list: async (params: { limit: number; starting_after?: string }) => {
					const newestFirst = [...accounts].reverse();
					const start = params.starting_after
						? newestFirst.findIndex((account) => account.id === params.starting_after) + 1
						: 0;
					const page = newestFirst.slice(start, start + params.limit);
					return {
						data: page.map((account) => ({
							id: account.id,
							metadata: account.params.metadata ?? null
						})),
						has_more: start + params.limit < newestFirst.length
					};
				},
				retrieve: async (id: string) => {
					retrieveCalls.push(id);
					if (!known(id)) throw refusal('resource_missing', `No such account: '${id}'`);
					return (
						reported.get(id) ?? {
							id,
							object: 'account',
							country: 'US',
							capabilities: { transfers: 'inactive' },
							requirements: { currently_due: ['external_account'], disabled_reason: null }
						}
					);
				},
				createLoginLink: async (id: string) => {
					loginLinkCalls.push(id);
					if (!known(id)) throw refusal('resource_missing', `No such account: '${id}'`);
					return { url: `https://connect.stripe.test/express/${id}` };
				}
			},
			accountLinks: {
				create: async (params: {
					account: string;
					type: string;
					refresh_url?: string;
					return_url?: string;
				}) => {
					accountLinkCalls.push(params);
					if (!known(params.account)) {
						throw refusal('resource_missing', `No such account: '${params.account}'`);
					}
					if (params.type !== 'account_onboarding' || !params.refresh_url || !params.return_url) {
						throw refusal('parameter_missing', 'type, refresh_url and return_url are required.');
					}
					return { url: `https://connect.stripe.test/setup/${params.account}` };
				}
			},
			v2: {
				core: {
					accounts: {
						create: async (params: {
							defaults?: { responsibilities?: { losses_collector?: string } };
						}) => {
							v2Calls.create.push(params);
							if (params.defaults?.responsibilities?.losses_collector === 'application') {
								throw refusal(
									'account_creation_losses_collector_unavailable',
									'You tried to create a connected account with your platform as the losses collector. Set defaults.responsibilities.losses_collector to stripe.'
								);
							}
							throw refusal(
								'invalid_fields',
								"Losses collector can only be 'application' for the set of configurations this account has."
							);
						}
					},
					accountLinks: {
						create: async (params: unknown) => {
							v2Calls.accountLink.push(params);
							throw refusal(
								'account_not_yet_compatible_with_v2',
								'This account cannot be used with the v2 account link API.'
							);
						}
					}
				}
			}
		}
	};
}
