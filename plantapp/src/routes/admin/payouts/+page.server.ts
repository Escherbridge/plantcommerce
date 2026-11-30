import { env } from '$env/dynamic/private';
import type { Actions, PageServerLoad } from './$types';
import { requireAdminUser } from '$lib/server/adminGuard';
import {
	absorbOldSellerDebt,
	previewSellerDebtAbsorption,
	sellerDebtAbsorbDays
} from '$lib/server/services/payoutJobs';
import { describeBatchReason, loadPayoutConsole } from '$lib/server/services/payoutConsole';
import { dollarsToMinor, formatMinor } from '$lib/server/services/ledgerBuckets';
import { runHoldRelease } from '$lib/server/services/sellerEarningLedger';
import {
	countUnrecordedTransferAsPaid,
	markUnrecordedTransferReversed,
	writeOffCredit
} from '$lib/server/services/payoutHolds';
import { allocateRefund } from '$lib/server/services/refundAllocation';
import { fail } from '@sveltejs/kit';

function wholeMinor(value: FormDataEntryValue | null): number | null {
	const minor = Number(typeof value === 'string' ? value : '');
	return Number.isSafeInteger(minor) && minor >= 0 ? minor : null;
}

const reload = { summary: 'Reload the page and decide again.' };

export const load: PageServerLoad = async ({ locals }) => {
	requireAdminUser(locals.user);
	const consoleData = await loadPayoutConsole();
	return {
		absorbDays: sellerDebtAbsorbDays(env),
		absorbable: formatMinor((await previewSellerDebtAbsorption(env)).absorbedMinor),
		summary: null as string | null,
		pending: formatMinor(consoleData.buckets.pendingMinor),
		held: formatMinor(consoleData.buckets.heldMinor),
		released: formatMinor(consoleData.buckets.releasedMinor),
		paid: formatMinor(consoleData.buckets.paidMinor),
		debt: formatMinor(consoleData.debtMinor),
		reservedDebt: {
			count: consoleData.reservedDebt.count,
			amount: formatMinor(consoleData.reservedDebt.totalMinor),
			oldestAt: consoleData.reservedDebt.oldestAt?.toISOString() ?? null
		},
		allocations: consoleData.allocations.map((allocation) => ({
			...allocation,
			unallocated: formatMinor(allocation.unallocatedMinor),
			items: allocation.items.map((item) => ({
				...item,
				remaining: formatMinor(item.remainingMinor)
			}))
		})),
		accountsNeedingSetup: consoleData.accountsNeedingSetup,
		failedTransfers: consoleData.failedTransfers.map((row) => ({
			...row,
			amount: formatMinor(row.amountMinor)
		})),
		pendingBatches: consoleData.pendingBatches.map((row) => ({
			...row,
			reason: describeBatchReason(row.reason),
			amount: formatMinor(row.totalMinor)
		})),
		moneyEventsNeedingAttention: consoleData.moneyEventsNeedingAttention.map((row) => ({
			id: row.id,
			eventType: row.eventType,
			status: row.status,
			createdAt: row.createdAt.toISOString(),
			failureReason: row.failureReason
		})),
		autoResolved: consoleData.autoResolved.map((row) => ({
			allocationId: row.allocationId,
			orderNumber: row.orderNumber,
			amount: formatMinor(row.amountMinor),
			parts: [
				{ name: 'items', amount: formatMinor(row.parts.itemsMinor), minor: row.parts.itemsMinor },
				{
					name: 'shipping',
					amount: formatMinor(row.parts.shippingMinor),
					minor: row.parts.shippingMinor
				},
				{ name: 'tax', amount: formatMinor(row.parts.taxMinor), minor: row.parts.taxMinor }
			].filter((part) => part.minor > 0)
		})),
		affiliateCredits: consoleData.affiliateCredits.map((row) => ({
			affiliateId: row.affiliateId,
			currency: row.currency,
			amount: formatMinor(row.creditMinor)
		})),
		heldBatches: consoleData.heldBatches.map((row) => ({
			...row,
			reasonText: describeBatchReason(row.reason),
			amount: formatMinor(row.amountMinor),
			unsent: formatMinor(row.unsentMinor),
			credit: formatMinor(row.creditMinor)
		})),
		heldCredits: consoleData.heldCredits.map((row) => ({
			...row,
			remaining: formatMinor(row.remainingMinor),
			inFlight: row.inFlight
				? { ...row.inFlight, amount: formatMinor(row.inFlight.amountMinor) }
				: null
		})),
		unrecordedTransfers: consoleData.unrecordedTransfers.map((row) => ({
			...row,
			amount: formatMinor(row.amountMinor)
		})),
		creditTotals: consoleData.creditTotals.map((row) => ({
			currency: row.currency,
			paid: formatMinor(row.paidMinor),
			writtenOff: formatMinor(row.writtenOffMinor)
		})),
		blockedBatches: consoleData.blockedBatches.map((row) => ({
			id: row.id,
			amount: formatMinor(row.totalMinor),
			reason: describeBatchReason(row.reason),
			blockedAt: row.blockedAt?.toISOString() ?? null
		})),
		reconciliationOk: consoleData.reconciliation.ok,
		mismatches: consoleData.reconciliation.mismatches
	};
};

export const actions: Actions = {
	hold: async ({ locals }) => {
		requireAdminUser(locals.user);
		const result = await runHoldRelease(env);
		if (result.skipped) {
			return { summary: 'Hold check did nothing. The return window is not set.' };
		}
		return {
			summary: `Hold check finished. Orders marked delivered: ${result.delivered}. Earnings released: ${result.released}.`
		};
	},
	absorbDebt: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const expectedTotalMinor = dollarsToMinor(
			String((await request.formData()).get('confirmTotal') ?? '')
		);
		if (expectedTotalMinor === null) {
			return fail(400, { summary: 'Type the total to write off, in dollars, like 12.50.' });
		}
		const result = await absorbOldSellerDebt(env, { approvedBy: actor.id, expectedTotalMinor });
		if (result.reason === 'needs_approval') {
			return {
				summary:
					'The total to write off is different from the one typed, so nothing was written off. Check the total shown and try again.'
			};
		}
		return {
			summary: `Debt written off: ${formatMinor(result.absorbedMinor)} across ${result.sellers} seller${result.sellers === 1 ? '' : 's'}.`
		};
	},
	allocate: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const allocationId = data.get('allocationId');
		if (typeof allocationId !== 'string' || allocationId.length === 0) {
			return fail(400, { summary: 'No refund was selected.' });
		}
		const lines: { orderItemId: number; amountMinor: number }[] = [];
		for (const [name, value] of data.entries()) {
			if (!name.startsWith('line_') || typeof value !== 'string' || value.trim() === '') continue;
			const amountMinor = dollarsToMinor(value);
			if (amountMinor === null) {
				return fail(400, { summary: 'Enter each amount in dollars, like 12.50.' });
			}
			lines.push({ orderItemId: Number(name.slice('line_'.length)), amountMinor });
		}
		// Shipping is recovered from the sellers who received it; tax is carried by the store.
		const shippingValue = data.get('shipping');
		const taxValue = data.get('tax');
		const shippingMinor =
			typeof shippingValue === 'string' && shippingValue.trim() !== ''
				? dollarsToMinor(shippingValue)
				: 0;
		const taxMinor =
			typeof taxValue === 'string' && taxValue.trim() !== '' ? dollarsToMinor(taxValue) : 0;
		if (shippingMinor === null || taxMinor === null) {
			return fail(400, { summary: 'Enter each amount in dollars, like 12.50.' });
		}
		const result = await allocateRefund({
			allocationId,
			lines,
			shippingMinor,
			taxMinor,
			actorId: actor.id
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return { summary: 'Refund assigned. The sellers on those lines were adjusted.' };
	},
	// Decisions on existing held-money rows. Each posts what the admin saw; a different state does nothing.
	countTransferPaid: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const holdId = data.get('holdId');
		const expectedAmountMinor = wholeMinor(data.get('expectedAmount'));
		if (typeof holdId !== 'string' || expectedAmountMinor === null) return fail(400, reload);
		const result = await countUnrecordedTransferAsPaid({
			holdId,
			expectedAmountMinor,
			actorId: actor.id
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return {
			summary:
				result.debtMinor > 0
					? `Counted as paid: ${formatMinor(result.appliedMinor)} against the credit; ${formatMinor(result.debtMinor)} more than was owed is recorded as owed back and netted from later batches.`
					: `Counted as paid: ${formatMinor(result.appliedMinor)}.`
		};
	},
	markTransferReversed: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const holdId = data.get('holdId');
		const expectedAmountMinor = wholeMinor(data.get('expectedAmount'));
		if (typeof holdId !== 'string' || expectedAmountMinor === null) return fail(400, reload);
		const result = await markUnrecordedTransferReversed({
			holdId,
			expectedAmountMinor,
			reason: String(data.get('reason') ?? ''),
			actorId: actor.id
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return { summary: 'Marked reversed at Stripe. Nothing was counted as paid.' };
	},
	writeOffCredit: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const creditId = data.get('creditId');
		const expectedRemainingMinor = wholeMinor(data.get('expectedRemaining'));
		if (typeof creditId !== 'string' || expectedRemainingMinor === null) return fail(400, reload);
		const result = await writeOffCredit({
			creditId,
			expectedRemainingMinor,
			reason: String(data.get('reason') ?? ''),
			actorId: actor.id
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return { summary: 'Credit written off. The affiliate is no longer owed it.' };
	}
};
