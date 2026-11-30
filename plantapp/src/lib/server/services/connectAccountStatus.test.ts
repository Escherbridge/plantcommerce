import { describe, expect, it } from 'vitest';
import { connectAccountSnapshot } from './connectAccountStatus';

describe('Connect account status', () => {
	it('marks transfers active only when a US v1 account says so', () => {
		expect(
			connectAccountSnapshot({
				id: 'acct_123',
				object: 'account',
				country: 'US',
				capabilities: { transfers: 'active' },
				requirements: { currently_due: [], disabled_reason: null }
			})
		).toEqual({
			stripeAccountId: 'acct_123',
			country: 'US',
			transfersActive: true,
			requirementsDue: false,
			disabledReason: null
		});
	});

	it('does not activate a non-US account or a pending capability', () => {
		expect(
			connectAccountSnapshot({
				id: 'acct_au',
				object: 'account',
				country: 'AU',
				capabilities: { transfers: 'active' },
				requirements: { currently_due: [] }
			})?.transfersActive
		).toBe(false);
		expect(
			connectAccountSnapshot({
				id: 'acct_pending',
				object: 'account',
				country: 'US',
				capabilities: { transfers: 'pending' },
				requirements: { currently_due: ['external_account'] }
			})
		).toMatchObject({ transfersActive: false, requirementsDue: true });
	});

	it.each([
		['something is still due', { transfers: 'active' }, { currently_due: ['external_account'] }],
		[
			'Stripe disabled the account',
			{ transfers: 'active' },
			{ currently_due: [], disabled_reason: 'rejected.fraud' }
		],
		['the requirements are unreadable', { transfers: 'active' }, {}]
	])(
		'an active transfers capability is not ready when %s',
		(_label, capabilities, requirements) => {
			expect(
				connectAccountSnapshot({
					id: 'acct_1',
					object: 'account',
					country: 'US',
					capabilities,
					requirements
				})?.transfersActive
			).toBe(false);
		}
	);

	it('never trusts a v2-shaped account', () => {
		expect(
			connectAccountSnapshot({
				id: 'acct_v2',
				object: 'v2.core.account',
				identity: { country: 'us' },
				configuration: {
					recipient: {
						capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } }
					}
				},
				requirements: { entries: [] }
			})?.transfersActive
		).toBe(false);
	});
});
