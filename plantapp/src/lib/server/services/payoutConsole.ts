import { describeStoredFailure } from '$lib/server/logRedaction';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { listAllocationsNeedingAction, type AllocationRow } from './refundAllocation';
import { AffiliateCommissionService } from './affiliateCommission';
import { BATCH_UNRECORDABLE_HOLD, affiliateBalanceMinor } from './payoutJobs';
import {
	CREDIT_AFTER_CLOSE_HOLD,
	CREDIT_AMOUNT_HOLD,
	CREDIT_DESTINATION_HOLD,
	RESUME_CHECK_FAILED,
	creditAttemptsInFlight,
	creditEligibleOrders,
	openUnrecordedTransfers
} from './payoutHolds';
import { listReservedDebt } from './refundCore';
import { expireStaleMoneyEvents } from './refundApply';
import { earningBalance } from './sellerLedgerBalance';
import {
	addBuckets,
	affiliateCommissionBuckets,
	emptyBuckets,
	reconcileLedgers,
	sellerEarningBuckets,
	type MoneyBuckets
} from './ledgerBuckets';

/** Readable text for a stored batch reason; admins never see the raw token. */
export function describeBatchReason(reason: string | null): string | null {
	if (reason === null) return null;
	if (reason === 'float')
		return 'the platform balance is below the float; it will be sent once the balance covers it';
	if (reason === 'credit_changed') {
		return 'the credit owed to the affiliate changed after it was approved, so it needs approving again at the new total';
	}
	if (reason === 'credit_unbound_manual_review') {
		return 'the affiliate is owed credit that no charge in this batch paid for, so nothing was sent. Use "Release commissions, set credit aside": the commissions are sent and the credit stays owed.';
	}
	if (reason === 'transfer_refused_manual_review') {
		return 'Stripe refused a transfer for this batch and will keep refusing it as sent. Fix the cause in Stripe, then "Retry after fix", or "Mark settled outside Stripe" if it was paid another way.';
	}
	if (reason === 'funding_charge_missing_manual_review') {
		return 'a commission in this batch belongs to an order with no recorded charge, so it cannot be tied to the money that paid for it. Fix the order, then "Retry after fix".';
	}
	if (reason === 'destination_changed_manual_review') {
		return 'the affiliate changed payout account after this batch started sending, and an earlier transfer cannot be ruled out. Check the transfers in Stripe, then "Retry after fix" or "Mark settled outside Stripe".';
	}
	return reason.replaceAll('_', ' ');
}

/** Readable text for a credit item's note or an attempt's review reason / last Stripe failure. */
function describeCreditNote(note: string | null): string | null {
	if (note === CREDIT_DESTINATION_HOLD) {
		return 'The affiliate changed payout account while this payment was in flight. Check Stripe, then cancel the attempt.';
	}
	if (note === CREDIT_AMOUNT_HOLD) {
		return 'Stripe holds a larger transfer for this attempt than is owed. Check it in Stripe.';
	}
	if (note?.startsWith(`${RESUME_CHECK_FAILED};order_not_eligible`)) {
		return 'The last payment was stopped before sending: its order can no longer fund it. Start a new payment.';
	}
	if (note?.startsWith(`${RESUME_CHECK_FAILED};over_owed`)) {
		return 'The last payment was stopped before sending: the affiliate is now owed less than it claimed. Start a new payment.';
	}
	return describeStoredFailure(note);
}

export type PayoutConsole = {
	buckets: MoneyBuckets;
	/** Debt a payout run can net. Reserved refund debt waiting on Stripe is counted separately. */
	debtMinor: number;
	reservedDebt: { count: number; totalMinor: number; oldestAt: Date | null };
	allocations: AllocationRow[];
	accountsNeedingSetup: { id: string; ownerType: string; transfersActive: boolean }[];
	failedTransfers: {
		id: string;
		kind: string;
		amountMinor: number;
		failureReason: string | null;
		/** A sentence derived from the stored code; never Stripe's own text. */
		failureText: string | null;
	}[];
	pendingBatches: { id: string; totalMinor: number; currency: string; reason: string | null }[];
	/** Credit owed to each affiliate (a netted reversal a won dispute undid), including below the payout minimum. */
	affiliateCredits: { affiliateId: number; currency: string; creditMinor: number }[];
	/** Refund/dispute events parked before their order existed that are stuck: waiting too long, expired, or failed to apply. */
	moneyEventsNeedingAttention: {
		id: string;
		eventType: string;
		status: string;
		createdAt: Date;
		failureReason: string | null;
	}[];
	/** Refunds and disputes the system assigned itself (no admin), newest first, so a wrong guess can be seen. */
	autoResolved: {
		allocationId: string;
		orderNumber: string;
		amountMinor: number;
		/** The stored split of the refund: what went to tax, to shipping, and to item lines (the rest). */
		parts: { itemsMinor: number; shippingMinor: number; taxMinor: number };
		resolvedAt: Date | null;
	}[];
	/** Ready batches that were not sent (for example `float`), apart from batches that simply have not run yet. */
	blockedBatches: {
		id: string;
		totalMinor: number;
		currency: string;
		reason: string;
		blockedAt: Date | null;
	}[];
	/** Batches held for a person (an open review hold), each with the reason code that picks its actions. */
	heldBatches: {
		id: string;
		status: string;
		currency: string;
		totalMinor: number;
		creditMinor: number;
		/** What a decision is checked against: the amount being sent, else the batch total. */
		amountMinor: number;
		/** The amount minus legs already recorded as sent (what "settle outside Stripe" confirms). */
		unsentMinor: number;
		reason: string;
	}[];
	/** Credit set aside from a batch and still owed, with the orders it may be paid against. */
	heldCredits: {
		id: string;
		affiliateId: number;
		currency: string;
		remainingMinor: number;
		holdNote: string | null;
		orders: { orderId: number; orderNumber: string }[];
		/** The payment attempt in flight, if any; while it exists no other decision is accepted. */
		inFlight: {
			attempt: number;
			amountMinor: number;
			orderId: number;
			orderNumber: string;
			destinationLast4: string;
			state: 'sending' | 'needs_review';
			note: string | null;
		} | null;
	}[];
	/** Credit items per currency: money SENT (settled) apart from credit WAIVED (written off). */
	creditTotals: { currency: string; paidMinor: number; writtenOffMinor: number }[];
	/** Transfers Stripe holds that nothing records; each blocks its credit item until an admin decides. */
	unrecordedTransfers: {
		id: string;
		affiliateId: number;
		amountMinor: number;
		currency: string;
		destinationLast4: string;
		creditId: string | null;
		batchId: string | null;
		text: string;
	}[];
	reconciliation: { ok: boolean; mismatches: string[] };
};

function groupEvents<T extends { id: string; eventType: string; amountDeltaMinor: number }>(
	rows: T[]
): Map<string, { eventType: string; amountDeltaMinor: number }[]> {
	const grouped = new Map<string, { eventType: string; amountDeltaMinor: number }[]>();
	for (const row of rows) {
		const list = grouped.get(row.id) ?? [];
		list.push({ eventType: row.eventType, amountDeltaMinor: row.amountDeltaMinor });
		grouped.set(row.id, list);
	}
	return grouped;
}

/** A parked event that is still waiting after this long is shown to the admin (its order normally follows in seconds). */
const PARKED_EVENT_ALERT_AFTER_MS = 60 * 60 * 1000;

export async function loadPayoutConsole(): Promise<PayoutConsole> {
	const sellerRows = await db
		.select({
			earningId: table.sellerEarningEvent.earningId,
			eventType: table.sellerEarningEvent.eventType,
			amountDeltaMinor: table.sellerEarningEvent.amountDeltaMinor,
			reasonCode: table.sellerEarningEvent.reasonCode,
			eventReference: table.sellerEarningEvent.eventReference,
			creditsReference: table.sellerEarningEvent.creditsReference,
			stripeReversalId: table.sellerEarningEvent.stripeReversalId
		})
		.from(table.sellerEarningEvent);
	let buckets = emptyBuckets();
	let debtMinor = 0;
	const transferredEarningIds: string[] = [];
	const reversedWithStripeIds: string[] = [];
	const byEarning = new Map<string, typeof sellerRows>();
	for (const row of sellerRows) {
		const list = byEarning.get(row.earningId) ?? [];
		list.push(row);
		byEarning.set(row.earningId, list);
	}
	for (const [earningId, events] of byEarning) {
		buckets = addBuckets(buckets, sellerEarningBuckets(events));
		// Collectable debt only: reserved refund debt waiting on Stripe is reported separately.
		debtMinor += earningBalance(events).nettableDebtMinor;
		if (events.some((event) => event.eventType === 'transferred'))
			transferredEarningIds.push(earningId);
	}
	for (const row of sellerRows) {
		if (row.eventType === 'reversed' && row.stripeReversalId) {
			reversedWithStripeIds.push(row.stripeReversalId);
		}
	}

	// The commission tables come from a source-only artifact; with the ledger off they may not exist, so do not read them.
	const affiliateRows = !AffiliateCommissionService.isEnabled()
		? []
		: await db
				.select({
					id: table.affiliateCommissionLedger.id,
					eventType: table.affiliateCommissionLedgerEvent.eventType,
					amountDeltaMinor: table.affiliateCommissionLedgerEvent.amountDeltaMinor
				})
				.from(table.affiliateCommissionLedgerEvent)
				.innerJoin(
					table.affiliateCommissionLedger,
					eq(table.affiliateCommissionLedgerEvent.commissionId, table.affiliateCommissionLedger.id)
				);
	for (const events of groupEvents(affiliateRows).values()) {
		buckets = addBuckets(buckets, affiliateCommissionBuckets(events));
	}

	const accounts = await db
		.select({
			id: table.payoutAccount.id,
			ownerType: table.payoutAccount.ownerType,
			transfersActive: table.payoutAccount.transfersActive,
			stripeAccountId: table.payoutAccount.stripeAccountId
		})
		.from(table.payoutAccount);
	const transfers = await db
		.select({
			id: table.payoutTransfer.id,
			earningId: table.payoutTransfer.earningId,
			kind: table.payoutTransfer.kind,
			amountMinor: table.payoutTransfer.amountMinor,
			status: table.payoutTransfer.status,
			failureReason: table.payoutTransfer.failureReason
		})
		.from(table.payoutTransfer);
	const batches = await db
		.select({
			id: table.affiliatePayoutBatch.id,
			totalMinor: table.affiliatePayoutBatch.totalMinor,
			currency: table.affiliatePayoutBatch.currency,
			status: table.affiliatePayoutBatch.status,
			blockedReason: table.affiliatePayoutBatch.blockedReason,
			blockedAt: table.affiliatePayoutBatch.blockedAt,
			creditPlannedMinor: table.affiliatePayoutBatch.creditPlannedMinor,
			creditAppliedMinor: table.affiliatePayoutBatch.creditAppliedMinor,
			sendAmountMinor: table.affiliatePayoutBatch.sendAmountMinor
		})
		.from(table.affiliatePayoutBatch);

	// Ledger off: the affiliate tables may not exist, so there is no credit to read.
	const affiliateCredits: PayoutConsole['affiliateCredits'] = [];
	if (AffiliateCommissionService.isEnabled()) {
		const holders = await db
			.selectDistinct({
				affiliateId: table.affiliatePayout.affiliateId,
				currency: table.affiliatePayout.currency
			})
			.from(table.affiliatePayout);
		for (const holder of holders) {
			const balanceMinor = await affiliateBalanceMinor(db, holder.affiliateId, holder.currency);
			if (balanceMinor < 0) {
				affiliateCredits.push({ ...holder, creditMinor: -balanceMinor });
			}
		}
	}

	const heldRows = await db
		.select({
			batchId: table.payoutTransfer.batchId,
			reason: table.payoutTransfer.failureReason
		})
		.from(table.payoutTransfer)
		.where(
			and(
				eq(table.payoutTransfer.kind, 'affiliate'),
				eq(table.payoutTransfer.status, 'failed'),
				sql`${table.payoutTransfer.idempotencyKey} LIKE 'affiliate-batch:%:review'`
			)
		);
	const heldBatches: PayoutConsole['heldBatches'] = [];
	for (const held of heldRows) {
		const batch = batches.find((row) => row.id === held.batchId);
		if (!batch || !held.reason) continue;
		const amountMinor = batch.sendAmountMinor ?? batch.totalMinor;
		const [sent] = await db
			.select({ total: sql<string>`COALESCE(SUM(${table.payoutTransfer.amountMinor}), 0)` })
			.from(table.payoutTransfer)
			.where(
				and(
					eq(table.payoutTransfer.batchId, batch.id),
					eq(table.payoutTransfer.status, 'succeeded'),
					eq(table.payoutTransfer.channel, 'stripe'),
					sql`${table.payoutTransfer.idempotencyKey} LIKE 'affiliate-batch:%'`
				)
			);
		heldBatches.push({
			id: batch.id,
			status: batch.status,
			currency: batch.currency,
			totalMinor: batch.totalMinor,
			// What a decision moves: planned credit before the claim, applied credit after it.
			creditMinor: batch.status === 'sending' ? batch.creditAppliedMinor : batch.creditPlannedMinor,
			amountMinor,
			unsentMinor: Math.max(amountMinor - Number(sent?.total ?? 0), 0),
			reason: held.reason
		});
	}
	const heldCredits: PayoutConsole['heldCredits'] = [];
	const creditTotals: PayoutConsole['creditTotals'] = [];
	if (AffiliateCommissionService.isEnabled()) {
		const items = await db
			.select()
			.from(table.affiliateCreditItem)
			.where(eq(table.affiliateCreditItem.status, 'held'));
		const attempts = await creditAttemptsInFlight(items.map((item) => item.id));
		for (const item of items) {
			const orders = await creditEligibleOrders(db, item.affiliateId, item.currency);
			const attempt = attempts.get(item.id);
			let inFlight: PayoutConsole['heldCredits'][number]['inFlight'] = null;
			if (attempt) {
				const [order] = await db
					.select({ orderNumber: table.order.orderNumber })
					.from(table.order)
					.where(eq(table.order.id, attempt.orderId))
					.limit(1);
				inFlight = {
					attempt: attempt.attempt,
					amountMinor: attempt.amountMinor,
					orderId: attempt.orderId,
					orderNumber: order?.orderNumber ?? String(attempt.orderId),
					destinationLast4: attempt.destinationLast4,
					state: attempt.reviewReason ? 'needs_review' : 'sending',
					note: describeCreditNote(attempt.reviewReason ?? attempt.failureReason)
				};
			}
			heldCredits.push({
				id: item.id,
				affiliateId: item.affiliateId,
				currency: item.currency,
				remainingMinor: item.amountMinor - item.settledMinor - item.writtenOffMinor,
				holdNote: inFlight ? null : describeCreditNote(item.holdNote),
				orders: orders.map(({ orderId, orderNumber }) => ({ orderId, orderNumber })),
				inFlight
			});
		}
		const totals = await db
			.select({
				currency: table.affiliateCreditItem.currency,
				paid: sql<string>`COALESCE(SUM(${table.affiliateCreditItem.settledMinor}), 0)`,
				writtenOff: sql<string>`COALESCE(SUM(${table.affiliateCreditItem.writtenOffMinor}), 0)`
			})
			.from(table.affiliateCreditItem)
			.groupBy(table.affiliateCreditItem.currency);
		for (const row of totals) {
			creditTotals.push({
				currency: row.currency,
				paidMinor: Number(row.paid),
				writtenOffMinor: Number(row.writtenOff)
			});
		}
	}

	const autoRows = await db
		.select({
			allocationId: table.refundAllocation.id,
			orderNumber: table.order.orderNumber,
			amountMinor: table.refundAllocation.refundedMinor,
			shippingMinor: table.refundAllocation.shippingAllocatedMinor,
			taxMinor: table.refundAllocation.taxAllocatedMinor,
			resolvedAt: table.refundAllocation.resolvedAt
		})
		.from(table.refundAllocation)
		.innerJoin(table.order, eq(table.refundAllocation.orderId, table.order.id))
		.where(eq(table.refundAllocation.resolvedBy, 'auto'))
		.orderBy(desc(table.refundAllocation.resolvedAt))
		.limit(50);
	// Expiry is an alerting state, so mark it here too: the section below must not depend on another webhook arriving.
	await expireStaleMoneyEvents(db, new Date());
	const stuckBefore = new Date(Date.now() - PARKED_EVENT_ALERT_AFTER_MS);
	const moneyEventsNeedingAttention = await db
		.select({
			id: table.pendingMoneyEvent.id,
			eventType: table.pendingMoneyEvent.eventType,
			status: table.pendingMoneyEvent.status,
			createdAt: table.pendingMoneyEvent.createdAt,
			failureReason: table.pendingMoneyEvent.failureReason
		})
		.from(table.pendingMoneyEvent)
		.where(
			or(
				inArray(table.pendingMoneyEvent.status, ['expired', 'failed']),
				and(
					eq(table.pendingMoneyEvent.status, 'pending'),
					lt(table.pendingMoneyEvent.createdAt, stuckBefore)
				)
			)
		)
		.orderBy(desc(table.pendingMoneyEvent.createdAt))
		.limit(50);
	const autoResolved = autoRows.map((row) => ({
		allocationId: row.allocationId,
		orderNumber: row.orderNumber,
		amountMinor: row.amountMinor,
		parts: {
			taxMinor: row.taxMinor,
			shippingMinor: row.shippingMinor,
			itemsMinor: Math.max(row.amountMinor - row.taxMinor - row.shippingMinor, 0)
		},
		resolvedAt: row.resolvedAt
	}));

	const succeededEarningIds = transfers
		.filter((row) => row.kind === 'seller' && row.status === 'succeeded' && row.earningId)
		.map((row) => row.earningId as string);

	const reserved = await listReservedDebt();
	const reconciliation = reconcileLedgers({
		transferredEarningIds,
		succeededEarningIds,
		reversedWithStripeIds,
		recordedReversalIds: reversedWithStripeIds
	});
	if (reserved.length > 0) {
		reconciliation.mismatches.push(
			`${reserved.length} refund reversal(s) are reserved and waiting on Stripe.`
		);
		reconciliation.ok = false;
	}
	const allocations = await listAllocationsNeedingAction();
	if (allocations.length > 0) {
		reconciliation.mismatches.push(
			`${allocations.length} partial refund(s) need line allocation; their orders are held.`
		);
		reconciliation.ok = false;
	}

	return {
		buckets,
		debtMinor,
		reservedDebt: {
			count: reserved.length,
			totalMinor: reserved.reduce((sum, row) => sum + row.reservedMinor, 0),
			oldestAt: reserved.length
				? new Date(Math.min(...reserved.map((row) => row.createdAt.getTime())))
				: null
		},
		allocations,
		accountsNeedingSetup: accounts
			.filter((row) => !row.stripeAccountId || !row.transfersActive)
			.map((row) => ({
				id: row.id,
				ownerType: row.ownerType,
				transfersActive: row.transfersActive
			})),
		failedTransfers: transfers
			.filter(
				(row) =>
					row.status === 'failed' ||
					row.status === 'skipped' ||
					(row.status === 'pending' && row.failureReason !== null)
			)
			.map((row) => ({
				id: row.id,
				kind: row.kind,
				amountMinor: row.amountMinor,
				failureReason: row.failureReason,
				failureText: describeStoredFailure(row.failureReason)
			})),
		pendingBatches: batches
			.filter((row) => row.status === 'pending_approval')
			.map((row) => ({
				id: row.id,
				totalMinor: row.totalMinor,
				currency: row.currency,
				reason: row.blockedReason
			})),
		blockedBatches: batches
			.filter((row) => row.blockedReason !== null && row.status === 'approved')
			.map((row) => ({
				id: row.id,
				totalMinor: row.totalMinor,
				currency: row.currency,
				reason: row.blockedReason as string,
				blockedAt: row.blockedAt
			})),
		affiliateCredits,
		heldBatches,
		heldCredits,
		creditTotals,
		unrecordedTransfers: (await openUnrecordedTransfers()).map((row) => ({
			id: row.id,
			affiliateId: row.affiliateId,
			amountMinor: row.amountMinor,
			currency: row.currency,
			destinationLast4: row.destination.slice(-4),
			creditId: row.creditId,
			batchId: row.batchId,
			text:
				row.reason === CREDIT_AFTER_CLOSE_HOLD
					? 'Stripe sent this for a credit payment attempt that had already been closed, so it is not recorded and the credit is blocked.'
					: row.reason === BATCH_UNRECORDABLE_HOLD
						? 'A batch sender created this leg after another run or an admin had taken the batch over, so it is not recorded.'
						: 'Stripe holds this transfer with our metadata, but nothing records it.'
		})),
		autoResolved,
		moneyEventsNeedingAttention,
		reconciliation
	};
}

export async function loadSellerBuckets(userId: string): Promise<MoneyBuckets | null> {
	const [seller] = await db
		.select({ id: table.seller.id })
		.from(table.seller)
		.where(eq(table.seller.userId, userId))
		.limit(1);
	if (!seller) return emptyBuckets();
	const rows = await db
		.select({
			earningId: table.sellerEarningEvent.earningId,
			eventType: table.sellerEarningEvent.eventType,
			amountDeltaMinor: table.sellerEarningEvent.amountDeltaMinor,
			reasonCode: table.sellerEarningEvent.reasonCode,
			eventReference: table.sellerEarningEvent.eventReference,
			creditsReference: table.sellerEarningEvent.creditsReference
		})
		.from(table.sellerEarningEvent)
		.innerJoin(table.sellerEarning, eq(table.sellerEarningEvent.earningId, table.sellerEarning.id))
		.where(eq(table.sellerEarning.sellerId, seller.id));
	let buckets = emptyBuckets();
	const grouped = new Map<string, typeof rows>();
	for (const row of rows) {
		const list = grouped.get(row.earningId) ?? [];
		list.push(row);
		grouped.set(row.earningId, list);
	}
	for (const events of grouped.values()) {
		buckets = addBuckets(buckets, sellerEarningBuckets(events));
	}
	return buckets;
}

export async function loadAffiliateBuckets(affiliateId: number): Promise<MoneyBuckets> {
	// Ledger off (the live default): the commission tables may not exist, and there is nothing to show.
	if (!AffiliateCommissionService.isEnabled()) return emptyBuckets();
	const rows = await db
		.select({
			id: table.affiliateCommissionLedger.id,
			eventType: table.affiliateCommissionLedgerEvent.eventType,
			amountDeltaMinor: table.affiliateCommissionLedgerEvent.amountDeltaMinor
		})
		.from(table.affiliateCommissionLedgerEvent)
		.innerJoin(
			table.affiliateCommissionLedger,
			eq(table.affiliateCommissionLedgerEvent.commissionId, table.affiliateCommissionLedger.id)
		)
		.where(eq(table.affiliateCommissionLedger.affiliateId, affiliateId));
	let buckets = emptyBuckets();
	for (const events of groupEvents(rows).values()) {
		buckets = addBuckets(buckets, affiliateCommissionBuckets(events));
	}
	return buckets;
}

export function consoleCsv(consoleData: PayoutConsole): string {
	const lines = [
		'section,id,detail,amount_minor',
		`buckets,pending,,${consoleData.buckets.pendingMinor}`,
		`buckets,held,,${consoleData.buckets.heldMinor}`,
		`buckets,released,,${consoleData.buckets.releasedMinor}`,
		`buckets,paid,,${consoleData.buckets.paidMinor}`,
		`debt,seller,,${consoleData.debtMinor}`,
		`reserved_debt,seller,${consoleData.reservedDebt.count} waiting on Stripe,${consoleData.reservedDebt.totalMinor}`
	];
	for (const allocation of consoleData.allocations) {
		lines.push(
			`needs_allocation,${allocation.orderId},${allocation.orderNumber},${allocation.unallocatedMinor}`
		);
	}
	for (const account of consoleData.accountsNeedingSetup) {
		lines.push(`account,${account.id},${account.ownerType},`);
	}
	for (const transfer of consoleData.failedTransfers) {
		lines.push(
			`transfer,${transfer.id},${transfer.failureReason ?? transfer.kind},${transfer.amountMinor}`
		);
	}
	for (const batch of consoleData.pendingBatches) {
		lines.push(`batch,${batch.id},pending_approval,${batch.totalMinor}`);
	}
	for (const row of consoleData.autoResolved) {
		for (const [part, amountMinor] of [
			['items', row.parts.itemsMinor],
			['shipping', row.parts.shippingMinor],
			['tax', row.parts.taxMinor]
		] as const) {
			if (amountMinor > 0) lines.push(`auto_allocation,${row.allocationId},${part},${amountMinor}`);
		}
	}
	for (const credit of consoleData.affiliateCredits) {
		lines.push(`credit,affiliate:${credit.affiliateId},owed_to_affiliate,${credit.creditMinor}`);
	}
	for (const batch of consoleData.blockedBatches) {
		lines.push(`batch,${batch.id},blocked_${batch.reason},${batch.totalMinor}`);
	}
	for (const mismatch of consoleData.reconciliation.mismatches) {
		lines.push(`reconciliation,,${mismatch.replaceAll(',', ';')},`);
	}
	return `${lines.join('\n')}\n`;
}
