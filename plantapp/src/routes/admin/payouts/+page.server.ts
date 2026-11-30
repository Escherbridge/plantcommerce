import { env } from '$env/dynamic/private';
import type { Actions, PageServerLoad } from './$types';
import { getStripeClient } from '$lib/server/stripe';
import { requireAdminUser } from '$lib/server/adminGuard';
import {
	absorbOldSellerDebt,
	approveAffiliateBatch,
	approveSellerTransfers,
	previewSellerDebtAbsorption,
	previewSellerTransfers,
	runAffiliateBatch,
	sellerDebtAbsorbDays
} from '$lib/server/services/payoutJobs';
import { affiliateBatchGate, sellerTransferGate } from '$lib/server/services/payoutExecution';
import { describeBatchReason, loadPayoutConsole } from '$lib/server/services/payoutConsole';
import { dollarsToMinor, formatMinor } from '$lib/server/services/ledgerBuckets';
import { runHoldRelease } from '$lib/server/services/sellerEarningLedger';
import {
	cancelCreditAttempt,
	countUnrecordedTransferAsPaid,
	findUnrecordedTransfers,
	markUnrecordedTransferReversed,
	payCreditItem,
	previewCreditPayment,
	retryBatchAfterFix,
	settleBatchOutsideStripe,
	splitCreditFromBatch,
	writeOffCredit
} from '$lib/server/services/payoutHolds';
import { allocateRefund } from '$lib/server/services/refundAllocation';
import { sweepReservedDebt } from '$lib/server/services/refundCore';
import { fail } from '@sveltejs/kit';

function wholeMinor(value: FormDataEntryValue | null): number | null {
	const minor = Number(typeof value === 'string' ? value : '');
	return Number.isSafeInteger(minor) && minor >= 0 ? minor : null;
}

const reload = { summary: 'Reload the page and decide again.' };

function stripeIfReady(ready: boolean) {
	if (!ready) return null;
	try {
		return getStripeClient();
	} catch {
		return null;
	}
}

export const load: PageServerLoad = async ({ locals }) => {
	requireAdminUser(locals.user);
	const consoleData = await loadPayoutConsole();
	const sellerTransfers = await previewSellerTransfers();
	return {
		sellerTransfers: {
			count: sellerTransfers.count,
			totalMinor: sellerTransfers.totalMinor,
			total: formatMinor(sellerTransfers.totalMinor),
			byCurrency: sellerTransfers.byCurrency
		},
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
	// The total the admin was shown rides along; a changed total voids the approval (see approveSellerTransfers).
	transfers: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const expectedByCurrency: Record<string, number> = {};
		for (const [name, value] of (await request.formData()).entries()) {
			if (!name.startsWith('expected_')) continue;
			const minor = Number(value);
			if (!Number.isSafeInteger(minor) || minor < 0) {
				return fail(400, { summary: 'Reload the page and approve the total shown.' });
			}
			expectedByCurrency[name.slice('expected_'.length)] = minor;
		}
		const ready = sellerTransferGate(env) === 'ready';
		const result = await approveSellerTransfers(env, stripeIfReady(ready), {
			approvedBy: actor.id,
			expectedByCurrency
		});
		if (result.reason === 'needs_approval') {
			return {
				summary:
					'The total changed since this page loaded, so nothing was sent. Review the new total and approve again.'
			};
		}
		if (result.reason === 'float_blocked') {
			return { summary: 'Nothing was sent: the platform balance is below the float.' };
		}
		if (result.skipped) return { summary: 'Seller transfers did not run.' };
		return { summary: `Seller transfers created: ${result.transferred}.` };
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
	batch: async ({ locals }) => {
		requireAdminUser(locals.user);
		const ready = affiliateBatchGate(env).action === 'pay';
		const result = await runAffiliateBatch(env, stripeIfReady(ready));
		if (result.skipped) return { summary: 'Affiliate batch did not run.' };
		return { summary: `Affiliate batches recorded: ${result.batches}.` };
	},
	sweep: async ({ locals }) => {
		requireAdminUser(locals.user);
		const client = stripeIfReady(sellerTransferGate(env) === 'ready');
		if (!client)
			return { summary: 'Reservations were not touched. Seller transfers are not turned on.' };
		const result = await sweepReservedDebt(client);
		return {
			summary: `Reservations settled: ${result.settled}. Still waiting on Stripe: ${result.stillReserved}.`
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
		const ready = sellerTransferGate(env) === 'ready';
		const result = await allocateRefund({
			allocationId,
			lines,
			shippingMinor,
			taxMinor,
			actorId: actor.id,
			client: stripeIfReady(ready)
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return { summary: 'Refund assigned. The sellers on those lines were adjusted.' };
	},
	// The decisions below release held affiliate money. Each posts what the admin saw; a different state does nothing.
	splitCredit: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const batchId = data.get('batchId');
		const expectedCreditMinor = wholeMinor(data.get('expectedCredit'));
		if (typeof batchId !== 'string' || expectedCreditMinor === null) return fail(400, reload);
		const ready = affiliateBatchGate(env).action === 'pay';
		const result = await splitCreditFromBatch({
			batchId,
			expectedCreditMinor,
			actorId: actor.id,
			client: stripeIfReady(ready),
			source: env
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return {
			summary:
				result.batchStatus === 'skipped'
					? 'The credit is set aside and still owed. Pay it against an order below.'
					: result.batchStatus === 'paid'
						? 'Stripe already held the commissions for this batch; it is recorded as paid. What is still owed of the credit is set aside below.'
						: 'The commissions were released and the credit is set aside, still owed.'
		};
	},
	retryHold: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const batchId = data.get('batchId');
		const expectedAmountMinor = wholeMinor(data.get('expectedAmount'));
		if (typeof batchId !== 'string' || expectedAmountMinor === null) return fail(400, reload);
		const result = await retryBatchAfterFix({ batchId, expectedAmountMinor, actorId: actor.id });
		if (!result.ok) return fail(400, { summary: result.message });
		return { summary: 'Released. The next affiliate batch run will try this batch again.' };
	},
	settleHold: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const batchId = data.get('batchId');
		const expectedAmountMinor = wholeMinor(data.get('expectedAmount'));
		if (typeof batchId !== 'string' || expectedAmountMinor === null) return fail(400, reload);
		// Settling reconciles with Stripe first, so it needs a client even though it sends nothing.
		const result = await settleBatchOutsideStripe({
			batchId,
			expectedAmountMinor,
			reason: String(data.get('reason') ?? ''),
			actorId: actor.id,
			client: stripeIfReady(affiliateBatchGate(env).action === 'pay')
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return {
			summary: `Marked settled outside Stripe: ${formatMinor(result.unsentMinor)}. ${formatMinor(result.stripeMinor)} had already gone through Stripe. The commissions are recorded as paid.`
		};
	},
	// Step 1 of 2: nothing is sent; the page shows exactly what would be and asks to confirm it.
	previewCredit: async ({ request, locals }) => {
		requireAdminUser(locals.user);
		const data = await request.formData();
		const creditId = data.get('creditId');
		const expectedRemainingMinor = wholeMinor(data.get('expectedRemaining'));
		const orderId = Number(data.get('orderId'));
		const amountMinor = dollarsToMinor(String(data.get('amount') ?? ''));
		if (typeof creditId !== 'string' || expectedRemainingMinor === null) return fail(400, reload);
		if (!Number.isSafeInteger(orderId) || amountMinor === null) {
			return fail(400, { summary: 'Choose an order and enter the amount in dollars, like 12.50.' });
		}
		const preview = await previewCreditPayment({
			creditId,
			orderId,
			amountMinor,
			expectedRemainingMinor
		});
		if (!preview.ok) return fail(400, { summary: preview.message });
		return {
			summary: 'Nothing sent yet. Confirm the payment below.',
			creditPreview: {
				creditId,
				amountMinor: preview.amountMinor,
				amount: formatMinor(preview.amountMinor),
				currency: preview.currency.toUpperCase(),
				orderId: preview.orderId,
				orderNumber: preview.orderNumber,
				destinationLast4: preview.destinationLast4,
				expectedRemainingMinor: preview.expectedRemainingMinor
			}
		};
	},
	// Step 2 of 2: posts the exact minor amount, order and destination the admin confirmed.
	payCredit: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const creditId = data.get('creditId');
		const expectedRemainingMinor = wholeMinor(data.get('expectedRemaining'));
		const orderId = Number(data.get('orderId'));
		const amountMinor = wholeMinor(data.get('amountMinor'));
		const destinationLast4 = data.get('destinationLast4');
		if (
			typeof creditId !== 'string' ||
			expectedRemainingMinor === null ||
			typeof destinationLast4 !== 'string' ||
			!Number.isSafeInteger(orderId) ||
			amountMinor === null
		) {
			return fail(400, reload);
		}
		const client = stripeIfReady(affiliateBatchGate(env).action === 'pay');
		if (!client) return fail(400, { summary: 'Affiliate payouts are not turned on.' });
		const result = await payCreditItem({
			creditId,
			orderId,
			amountMinor,
			expectedRemainingMinor,
			expectedDestinationLast4: destinationLast4,
			actorId: actor.id,
			client,
			source: env
		});
		if (!result.ok) return fail(400, { summary: result.message });
		if (result.resumed) {
			return {
				summary: `An earlier payment of this credit was finished: ${formatMinor(result.paidMinor)} sent. The amount you entered was not used. Still owed: ${formatMinor(result.remainingMinor)}.`
			};
		}
		return { summary: `Credit paid: ${formatMinor(result.paidMinor)}.` };
	},
	cancelCreditAttempt: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const data = await request.formData();
		const creditId = data.get('creditId');
		const expectedAttempt = wholeMinor(data.get('attempt'));
		if (typeof creditId !== 'string' || expectedAttempt === null) return fail(400, reload);
		const result = await cancelCreditAttempt({
			creditId,
			expectedAttempt,
			actorId: actor.id,
			client: stripeIfReady(affiliateBatchGate(env).action === 'pay')
		});
		if (!result.ok) return fail(400, { summary: result.message });
		return {
			summary: 'Attempt cancelled: Stripe holds no transfer for it. The credit can be paid again.'
		};
	},
	// Admin-run only (never a timer): raises a hold for every transfer Stripe holds that nothing records.
	checkUnrecorded: async ({ locals }) => {
		requireAdminUser(locals.user);
		const client = stripeIfReady(affiliateBatchGate(env).action === 'pay');
		if (!client)
			return fail(400, {
				summary: 'Affiliate payouts are not turned on, so Stripe was not checked.'
			});
		const result = await findUnrecordedTransfers(client);
		if (!result.ok) return fail(400, { summary: result.message });
		return {
			summary: `Checked ${result.checked} transfer${result.checked === 1 ? '' : 's'} at Stripe. Unrecorded and now held: ${result.raised}.`
		};
	},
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
	},
	approve: async ({ request, locals }) => {
		const actor = requireAdminUser(locals.user);
		const batchId = (await request.formData()).get('batchId');
		if (typeof batchId !== 'string' || batchId.length === 0) {
			return { summary: 'No batch was selected.' };
		}
		const ready = affiliateBatchGate(env).action === 'pay';
		const result = await approveAffiliateBatch(
			batchId,
			env,
			stripeIfReady(ready),
			new Date(),
			actor.id
		);
		if (result.reason === 'needs_approval') {
			return {
				summary:
					'The credit owed to this affiliate changed after the batch was prepared, so the approval was voided and nothing was sent. Review the new total and approve again.'
			};
		}
		if (result.reason === 'float_blocked') {
			return {
				summary: 'Approved, but nothing was sent: the platform balance is below the float.'
			};
		}
		if (!result.paid) return { summary: 'Batch recorded. No transfer was sent.' };
		return { summary: 'Batch approved and a transfer was sent.' };
	}
};
