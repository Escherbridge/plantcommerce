export type ConnectAccountSnapshot = {
	stripeAccountId: string;
	country: 'US' | null;
	/** Ready for payouts: US, `transfers` capability active, nothing currently due, no disabled reason. */
	transfersActive: boolean;
	requirementsDue: boolean;
	disabledReason: string | null;
};

const REASON_CODE = /^[a-z0-9._-]{1,80}$/i;

function reasonCode(value: unknown): string | null {
	if (typeof value !== 'string' || !REASON_CODE.test(value)) return null;
	return value;
}

function countryCode(value: unknown): 'US' | null {
	return typeof value === 'string' && value.toUpperCase() === 'US' ? 'US' : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * Read payout readiness from a v1 `account.updated` payload (see AGENTS.md "Connected accounts").
 * Fails closed: a missing or unreadable field means not ready. Non-US countries are not stored.
 */
export function connectAccountSnapshot(object: unknown): ConnectAccountSnapshot | null {
	const account = asRecord(object);
	if (!account || typeof account.id !== 'string' || !account.id.startsWith('acct_')) return null;

	const capabilities = asRecord(account.capabilities);
	const requirements = asRecord(account.requirements);
	const currentlyDue = Array.isArray(requirements?.currently_due)
		? requirements.currently_due
		: null;
	const country = countryCode(account.country);
	const disabledReason = reasonCode(requirements?.disabled_reason);
	const requirementsDue = currentlyDue === null || currentlyDue.length > 0;
	return {
		stripeAccountId: account.id,
		country,
		transfersActive:
			country === 'US' &&
			capabilities?.transfers === 'active' &&
			!requirementsDue &&
			(requirements?.disabled_reason ?? null) === null,
		requirementsDue,
		disabledReason
	};
}
