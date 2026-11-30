import { and, eq, inArray, like } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { createTransferReversal } from '$lib/server/stripeBrand';
import { AffiliateCommissionService } from './affiliateCommission';
import { clawbackDelta, proportionalShare } from './refundClawback';
import { clawbackRows, earningBalance, loadEarningEvents } from './sellerLedgerBalance';

export type ReversalClient = {
	transfers: {
		createReversal: (
			transferId: string,
			params: { amount?: number; metadata?: Record<string, string> },
			options?: { idempotencyKey?: string }
		) => Promise<{ id: string }>;
		listReversals: (
			transferId: string,
			params: { limit?: number; starting_after?: string }
		) => Promise<{
			data: { id: string; amount: number; metadata?: Record<string, string> | null }[];
			has_more: boolean;
		}>;
	};
};

/** Refund debt reserved for a Stripe reversal. Payout netting skips it until the outcome is recorded. */
export type PendingReversal = {
	earningId: string;
	sellerId: number;
	currency: string;
	transferId: string;
	transferAmountMinor: number;
	reservedMinor: number;
	sourceKey: string;
};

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
	client: ReversalClient | null;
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
): Promise<PendingReversal | null> {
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

	// Reserved for a Stripe reversal only when there is a Stripe transfer to reverse; otherwise plain nettable debt.
	const reservable = Boolean(ctx.client && transfer?.stripeTransferId);
	const reservedReference = `seller-earning:${earning.id}:debt-reserved:${ctx.sourceKey}`;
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
				eventReference: reservable ? reservedReference : plainReference,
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

	// A reservation (this delivery's or an earlier one's) without an outcome still needs one.
	const reservation = balance.reservations.find((row) => row.reference === reservedReference);
	const reservedMinor = reservation ? reservation.amountMinor : reservable ? clawback : 0;
	const hasOutcome = reservation ? !reservation.active : false;
	if (transfer?.stripeTransferId && reservedMinor > 0 && !hasOutcome) {
		return {
			earningId: earning.id,
			sellerId: earning.sellerId,
			currency: earning.currency,
			transferId: transfer.stripeTransferId,
			transferAmountMinor: transfer.amountMinor,
			reservedMinor,
			sourceKey: ctx.sourceKey
		};
	}
	return null;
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

/**
 * Phase 2 for one reservation. Holds the seller's payout-account lock, so a payout run cannot net this debt
 * meanwhile. Every path to Stripe looks first, then creates, then records: a reversal Stripe already holds (from a
 * timed-out earlier attempt, even past the 24h idempotency window) is adopted, never repeated.
 */
export async function settleReservedDebt(
	client: ReversalClient | null,
	work: PendingReversal,
	now: Date
): Promise<void> {
	const { sourceKey } = work;
	const reservedReference = `seller-earning:${work.earningId}:debt-reserved:${sourceKey}`;
	await db.transaction(async (tx) => {
		await tx
			.select({ id: table.payoutAccount.id })
			.from(table.payoutAccount)
			.where(eq(table.payoutAccount.sellerId, work.sellerId))
			.for('update');
		const balance = earningBalance(await loadEarningEvents(tx, work.earningId));
		const settledReference = `seller-earning:${work.earningId}:reversed-at-stripe:${sourceKey}`;
		const releasedReference = `seller-earning:${work.earningId}:debt-released:${sourceKey}`;
		// Settled, released or cancelled (credited by a won dispute) all show as an inactive reservation.
		const reservation = balance.reservations.find((row) => row.reference === reservedReference);
		if (!reservation || !reservation.active) return;

		const reverseMinor = client
			? Math.min(
					work.reservedMinor,
					Math.max(work.transferAmountMinor - balance.stripeReversedGrossMinor, 0)
				)
			: 0;

		let recovered: { id: string; amount: number } | null = null;
		if (client && reverseMinor > 0) {
			// 1. Find first. If Stripe cannot be read, nothing is created and the reservation stays (webhook retries).
			recovered = await findReversal(client, work.transferId, work.earningId, sourceKey);
			if (!recovered) {
				const key = `reversal:${work.earningId}:${sourceKey}`;
				try {
					// 2. Create under a stable key.
					const created = await createTransferReversal(
						client,
						work.transferId,
						{ amount: reverseMinor, metadata: { earning_id: work.earningId, source: sourceKey } },
						{ ref: `earning:${work.earningId}`, kind: 'transfer_reversal' },
						{ idempotencyKey: key }
					);
					recovered = { id: created.id, amount: reverseMinor };
				} catch (error) {
					// 3. Only a definitive refusal, re-confirmed by a second look, proves no reversal exists. Anything
					// else (connection, timeout, rate limit, unknown) may have succeeded: stay reserved and retry.
					const existing = await findReversal(client, work.transferId, work.earningId, sourceKey);
					if (existing) recovered = existing;
					else if (!isDefinitiveStripeRefusal(error)) throw error;
				}
			}
		}

		if (recovered) {
			await tx.insert(table.sellerEarningEvent).values({
				id: crypto.randomUUID(),
				earningId: work.earningId,
				eventType: 'reversed',
				amountDeltaMinor: -recovered.amount,
				currency: work.currency,
				eventReference: settledReference,
				reasonCode: 'reversal_of_debt',
				stripeReversalId: recovered.id,
				createdAt: now
			});
		}
		const remainder = work.reservedMinor - (recovered?.amount ?? 0);
		if (remainder > 0) {
			// Not recovered at Stripe: from here it is ordinary debt, netted from the next transfer, once.
			await tx.insert(table.sellerEarningEvent).values({
				id: crypto.randomUUID(),
				earningId: work.earningId,
				eventType: 'debt',
				amountDeltaMinor: remainder,
				currency: work.currency,
				eventReference: releasedReference,
				reasonCode: 'debt_released',
				createdAt: now
			});
		}
	});
}

/** A 4xx invalid-request error (insufficient funds, already fully reversed): Stripe did not create the reversal. */
export function isDefinitiveStripeRefusal(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const { type, statusCode } = error as { type?: unknown; statusCode?: unknown };
	return (
		type === 'StripeInvalidRequestError' &&
		typeof statusCode === 'number' &&
		statusCode >= 400 &&
		statusCode < 500
	);
}

export async function findReversal(
	client: ReversalClient,
	transferId: string,
	earningId: string,
	sourceKey: string
): Promise<{ id: string; amount: number } | null> {
	let startingAfter: string | undefined;
	for (;;) {
		const page = await client.transfers.listReversals(transferId, {
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {})
		});
		const hit = page.data.find(
			(reversal) =>
				reversal.metadata?.earning_id === earningId && reversal.metadata?.source === sourceKey
		);
		if (hit) return { id: hit.id, amount: hit.amount };
		if (!page.has_more || page.data.length === 0) return null;
		startingAfter = page.data[page.data.length - 1].id;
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

/** Reservations with no recorded outcome: waiting on Stripe. Shown apart from collectable debt. */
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

/** Re-drive reservations that no webhook retry will reach. Find-first inside, so it is safe to run repeatedly. */
export async function sweepReservedDebt(
	client: ReversalClient | null,
	now = new Date()
): Promise<{ settled: number; stillReserved: number }> {
	const reservations = await listReservedDebt();
	// Without a Stripe client a sweep would release every reservation as nettable debt; it only runs with one.
	if (!client) return { settled: 0, stillReserved: reservations.length };
	let settled = 0;
	let stillReserved = 0;
	for (const reservation of reservations) {
		const [transfer] = await db
			.select()
			.from(table.payoutTransfer)
			.where(
				and(
					eq(table.payoutTransfer.earningId, reservation.earningId),
					eq(table.payoutTransfer.status, 'succeeded')
				)
			)
			.limit(1);
		if (!transfer?.stripeTransferId) {
			stillReserved += 1;
			continue;
		}
		try {
			await settleReservedDebt(
				client,
				{
					earningId: reservation.earningId,
					sellerId: reservation.sellerId,
					currency: reservation.currency,
					transferId: transfer.stripeTransferId,
					transferAmountMinor: transfer.amountMinor,
					reservedMinor: reservation.reservedMinor,
					sourceKey: reservation.sourceKey
				},
				now
			);
			settled += 1;
		} catch {
			stillReserved += 1;
		}
	}
	return { settled, stillReserved };
}
