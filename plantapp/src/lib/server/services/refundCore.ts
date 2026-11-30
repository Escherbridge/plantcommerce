import { and, eq, inArray, like } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { AffiliateCommissionService } from './affiliateCommission';
import { clawbackDelta, proportionalShare } from './refundClawback';
import { clawbackRows, earningBalance, loadEarningEvents } from './sellerLedgerBalance';

export type ClawbackContext = {
	refundedMinor: number;
	/** What `refundedMinor` is a share of: the order total, or one seller's line total for an allocation. */
	totalMinor: number;
	/** Order total, used to size a dispute fee. */
	orderTotalMinor: number;
	sourceKey: string;
	objectId: string;
	/** True when refundedMinor is a running total (refunds, allocations) rather than one dispute's amount. */
	cumulative: boolean;
	reasonCode: 'refund' | 'chargeback';
	feeMinor: number;
	sellerPaysFee: boolean;
	/** A dispute fee already assigned to this earning (line allocation); overrides the order-share split. */
	feeForEarningMinor?: number;
	/**
	 * Item-line allocation: the base is the item part of the net (shipping passthrough excluded) and shipping rows
	 * are not counted against it, so an item refund never eats into the shipping the seller received.
	 */
	itemsOnly?: boolean;
	/**
	 * A shipping refund assigned to this earning (exact amount, from the seller's persisted passthrough). Recovered
	 * like an item refund (explicit debit, reserved/nettable rules) but sized directly, never proportionally.
	 */
	shippingMinor?: number;
	now: Date;
};

/** Shipping-recovery rows carry `:ship:` in their reference (`alloc:<id>:ship:<running shipping total>`). */
const isShippingRow = (row: { reference: string }) => row.reference.includes(':ship:');

/**
 * Claw back one earning inside the caller's transaction. Locks the earning row first (lock order: order ->
 * earning -> commission -> payout account), so a transfer success transaction and this handler serialize.
 * An in-flight (pending) transfer counts as paid: the refund becomes debt, never a silent pre-transfer reduction.
 */
export async function clawbackEarning(
	tx: any,
	earning: typeof table.sellerEarning.$inferSelect,
	ctx: ClawbackContext
): Promise<void> {
	await tx
		.select({ id: table.sellerEarning.id })
		.from(table.sellerEarning)
		.where(eq(table.sellerEarning.id, earning.id))
		.for('update');
	const events = await loadEarningEvents(tx, earning.id);
	const balance = earningBalance(events);
	const clawbacks = clawbackRows(events);
	const takenOf = (rows: { takenMinor: number }[]) =>
		rows.reduce((sum, row) => sum + row.takenMinor, 0);
	let clawback: number;
	if (ctx.shippingMinor !== undefined) {
		const room = Math.min(
			earning.shippingPassthroughMinor - takenOf(clawbacks.filter(isShippingRow)),
			earning.netMinor - takenOf(clawbacks)
		);
		clawback = Math.max(Math.min(ctx.shippingMinor, room), 0);
	} else {
		const counted = ctx.itemsOnly ? clawbacks.filter((row) => !isShippingRow(row)) : clawbacks;
		clawback = clawbackDelta({
			baseMinor: ctx.itemsOnly
				? earning.netMinor - earning.shippingPassthroughMinor
				: earning.netMinor,
			refundedMinor: ctx.refundedMinor,
			totalMinor: ctx.totalMinor,
			alreadyAllMinor: takenOf(counted),
			alreadyForSourceMinor: takenOf(
				counted.filter((row) =>
					ctx.cumulative
						? row.reasonCode === ctx.reasonCode
						: row.reference.endsWith(`:${ctx.objectId}`)
				)
			)
		});
	}
	const transfers = await tx
		.select()
		.from(table.payoutTransfer)
		.where(
			and(
				eq(table.payoutTransfer.earningId, earning.id),
				inArray(table.payoutTransfer.status, ['succeeded', 'pending'])
			)
		);
	const transfer =
		transfers.find((row: { status: string }) => row.status === 'succeeded') ?? transfers[0];

	const plainReference = `seller-earning:${earning.id}:debt:${ctx.sourceKey}`;
	if (clawback > 0 && transfer) {
		await tx
			.insert(table.sellerEarningEvent)
			.values({
				id: crypto.randomUUID(),
				earningId: earning.id,
				eventType: 'debt',
				amountDeltaMinor: clawback,
				currency: earning.currency,
				eventReference: plainReference,
				reasonCode: ctx.reasonCode,
				createdAt: ctx.now
			})
			.onConflictDoNothing();
	} else if (clawback > 0) {
		await tx
			.insert(table.sellerEarningEvent)
			.values({
				id: crypto.randomUUID(),
				earningId: earning.id,
				eventType: 'reversed',
				amountDeltaMinor: -clawback,
				currency: earning.currency,
				eventReference: `seller-earning:${earning.id}:reversed:${ctx.sourceKey}`,
				reasonCode: ctx.reasonCode,
				createdAt: ctx.now
			})
			.onConflictDoNothing();
	}

	const feeDebt = ctx.sellerPaysFee
		? (ctx.feeForEarningMinor ??
			proportionalShare(
				ctx.feeMinor,
				earning.lineTotalMinor,
				ctx.orderTotalMinor || earning.lineTotalMinor
			))
		: 0;
	if (feeDebt > 0) {
		await tx
			.insert(table.sellerEarningEvent)
			.values({
				id: crypto.randomUUID(),
				earningId: earning.id,
				eventType: 'debt',
				amountDeltaMinor: feeDebt,
				currency: earning.currency,
				eventReference: `seller-earning:${earning.id}:debt-fee:${ctx.objectId}`,
				reasonCode: 'dispute_fee',
				createdAt: ctx.now
			})
			.onConflictDoNothing();
	}
}

/** Reverse affiliate commission on an order by the same cumulative-delta rule. */
export async function reverseCommissions(
	tx: any,
	orderId: number,
	ctx: Pick<
		ClawbackContext,
		'refundedMinor' | 'sourceKey' | 'objectId' | 'cumulative' | 'reasonCode' | 'now'
	> & { orderTotalMinor: number }
): Promise<void> {
	// With the affiliate ledger off (the live default) the commission tables may not exist: do not query them.
	if (!AffiliateCommissionService.isEnabled()) return;
	const commissions = await tx
		.select()
		.from(table.affiliateCommissionLedger)
		.where(eq(table.affiliateCommissionLedger.sourceOrderId, orderId));
	for (const commission of commissions) {
		const events: {
			eventType: string;
			amount: number;
			reasonCode: string;
			eventReference: string;
		}[] = await tx
			.select({
				eventType: table.affiliateCommissionLedgerEvent.eventType,
				amount: table.affiliateCommissionLedgerEvent.amountDeltaMinor,
				reasonCode: table.affiliateCommissionLedgerEvent.reasonCode,
				eventReference: table.affiliateCommissionLedgerEvent.eventReference
			})
			.from(table.affiliateCommissionLedgerEvent)
			.where(eq(table.affiliateCommissionLedgerEvent.commissionId, commission.id));
		// One dispute reverses a commission once. A reference that already has a reversal row, credited or not, is
		// done: re-deriving it after a refund changed the remaining amount would collide with the stored row.
		if (
			!ctx.cumulative &&
			events.some(
				(row) => row.eventType === 'reversed' && row.eventReference.endsWith(`:${ctx.objectId}`)
			)
		) {
			continue;
		}
		// A reversal undone by a won dispute (`<reference>:credit`) no longer counts against the commission.
		const credited = new Map(
			events
				.filter((row) => row.eventType === 'reversal_credited')
				.map((row) => [row.eventReference.replace(/:credit$/, ''), row.amount])
		);
		const reversals = events
			.filter((row) => row.eventType === 'reversed')
			.map((row) => ({
				...row,
				amount: Math.abs(row.amount) - (credited.get(row.eventReference) ?? 0)
			}));
		const portion = clawbackDelta({
			baseMinor: commission.quotedAmountMinor,
			refundedMinor: ctx.refundedMinor,
			totalMinor: ctx.orderTotalMinor,
			alreadyForSourceMinor: reversals
				.filter((row) =>
					ctx.cumulative
						? row.reasonCode === ctx.reasonCode
						: row.eventReference.endsWith(`:${ctx.objectId}`)
				)
				.reduce((sum, row) => sum + row.amount, 0),
			alreadyAllMinor: reversals.reduce((sum, row) => sum + row.amount, 0)
		});
		if (portion <= 0) continue;
		// recordReversal takes its own row lock on the commission.
		await AffiliateCommissionService.recordReversal(tx, {
			commissionId: commission.id,
			amountMinor: portion,
			eventReference: `commission:${commission.id}:reversal:${ctx.reasonCode}:${ctx.sourceKey}`,
			reasonCode: ctx.reasonCode,
			causationReference: ctx.objectId,
			now: ctx.now
		});
	}
}

/**
 * A dispute closed in the platform's favour: credit back each commission reversal it caused, as an explicit
 * `reversal_credited` event naming the reversal. Idempotent on the reversal's reference, which carries the Stripe
 * dispute id, so a replayed `charge.dispute.closed` credits nothing twice. Runs inside the order lock.
 */
export async function restoreCommissionsForDispute(
	tx: any,
	orderId: number,
	belongsToDispute: (eventReference: string) => boolean,
	disputeId: string,
	now: Date
): Promise<void> {
	if (!AffiliateCommissionService.isEnabled()) return;
	const commissions = await tx
		.select({ id: table.affiliateCommissionLedger.id })
		.from(table.affiliateCommissionLedger)
		.where(eq(table.affiliateCommissionLedger.sourceOrderId, orderId));
	for (const commission of commissions) {
		const events: { eventType: string; reasonCode: string; eventReference: string }[] = await tx
			.select({
				eventType: table.affiliateCommissionLedgerEvent.eventType,
				reasonCode: table.affiliateCommissionLedgerEvent.reasonCode,
				eventReference: table.affiliateCommissionLedgerEvent.eventReference
			})
			.from(table.affiliateCommissionLedgerEvent)
			.where(eq(table.affiliateCommissionLedgerEvent.commissionId, commission.id));
		for (const reversal of events) {
			if (
				reversal.eventType !== 'reversed' ||
				reversal.reasonCode !== 'chargeback' ||
				!belongsToDispute(reversal.eventReference)
			) {
				continue;
			}
			await AffiliateCommissionService.recordReversalCredit(tx, {
				reversalEventReference: reversal.eventReference,
				causationReference: disputeId,
				now
			});
		}
	}
}

export type ReservedDebt = {
	earningId: string;
	sellerId: number;
	currency: string;
	sourceKey: string;
	reservedMinor: number;
	createdAt: Date;
};

/** Existing reservations with no recorded outcome (nothing settles them now). Shown apart from collectable debt. */
export async function listReservedDebt(): Promise<ReservedDebt[]> {
	const candidates = await db
		.select({
			earningId: table.sellerEarningEvent.earningId,
			sellerId: table.sellerEarning.sellerId,
			currency: table.sellerEarningEvent.currency,
			createdAt: table.sellerEarningEvent.createdAt,
			reference: table.sellerEarningEvent.eventReference
		})
		.from(table.sellerEarningEvent)
		.innerJoin(table.sellerEarning, eq(table.sellerEarningEvent.earningId, table.sellerEarning.id))
		.where(like(table.sellerEarningEvent.eventReference, '%:debt-reserved:%'));
	const result: ReservedDebt[] = [];
	for (const candidate of candidates) {
		const balance = earningBalance(await loadEarningEvents(db, candidate.earningId));
		const reservation = balance.reservations.find((row) => row.reference === candidate.reference);
		if (!reservation?.active) continue;
		result.push({
			earningId: candidate.earningId,
			sellerId: candidate.sellerId,
			currency: candidate.currency,
			sourceKey: reservation.sourceKey,
			reservedMinor: reservation.amountMinor,
			createdAt: candidate.createdAt
		});
	}
	return result;
}
