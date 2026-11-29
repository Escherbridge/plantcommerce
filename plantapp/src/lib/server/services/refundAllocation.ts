import { and, asc, eq, ne } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { decimalToMinorUnits } from './checkoutDraft';
import { AffiliateCommissionService } from './affiliateCommission';
import { loadLineSellerUsers } from './affiliateSelfReferral';
import { apportionMinor } from './sellerEarnings';
import { clawbackRows, earningBalance, loadEarningEvents } from './sellerLedgerBalance';
import {
	clawbackEarning,
	findReversal,
	restoreCommissionsForDispute,
	reverseCommissions,
	settleReservedDebt,
	type ClawbackContext,
	type PendingReversal,
	type ReversalClient
} from './refundCore';

/**
 * A partial refund cannot be attributed from the order total alone when the order has several sellers (house lines
 * count as one) or when it carries shipping or tax: the amount may be items, shipping (recovered from the seller who
 * received it) or tax (store-carried), and only an allocation can tell them apart. Full refunds keep the
 * proportional rule; so does a partial refund on a single-seller order with neither shipping nor tax.
 */
export function isAmbiguousRefund(input: {
	sellerKeys: number[];
	refundedMinor: number;
	orderTotalMinor: number;
	shippingMinor?: number;
	taxMinor?: number;
}): boolean {
	if (input.refundedMinor >= input.orderTotalMinor) return false;
	return (
		new Set(input.sellerKeys).size > 1 ||
		(input.shippingMinor ?? 0) > 0 ||
		(input.taxMinor ?? 0) > 0
	);
}

/** One allocation per money source: the charge's running refund total, or a single dispute. Never merged. */
export const refundSourceKey = (chargeId: string) => `refund:${chargeId}`;

const allocationHoldObject = (allocationId: string) => `alloc:${allocationId}`;

async function openAllocationHold(
	tx: any,
	allocationId: string,
	orderId: number,
	now: Date
): Promise<void> {
	await tx
		.insert(table.orderBalanceHold)
		.values({
			id: `hold:alloc:${allocationId}`,
			orderId,
			kind: 'refund',
			status: 'open',
			stripeObjectId: allocationHoldObject(allocationId),
			createdAt: now
		})
		.onConflictDoUpdate({
			target: table.orderBalanceHold.stripeObjectId,
			set: { status: 'open', closedAt: null }
		});
}

async function closeAllocationHold(tx: any, allocationId: string, now: Date): Promise<void> {
	await tx
		.update(table.orderBalanceHold)
		.set({ status: 'closed', closedAt: now })
		.where(eq(table.orderBalanceHold.stripeObjectId, allocationHoldObject(allocationId)));
}

/** Record that a partial refund or dispute needs line allocation and hold the order. Runs inside the order lock. */
export async function recordAllocationNeed(
	tx: any,
	input: {
		orderId: number;
		chargeId: string;
		/** `refund:<charge>` for the cumulative refund total, or the dispute id. */
		sourceKey: string;
		refundedMinor: number;
		reasonCode: 'refund' | 'chargeback';
		feeMinor: number;
		sellerPaysFee: boolean;
		now: Date;
	}
): Promise<void> {
	const [existing] = await tx
		.select()
		.from(table.refundAllocation)
		.where(
			and(
				eq(table.refundAllocation.orderId, input.orderId),
				eq(table.refundAllocation.sourceKey, input.sourceKey)
			)
		)
		.for('update');
	if (!existing) {
		const id = crypto.randomUUID();
		await tx.insert(table.refundAllocation).values({
			id,
			orderId: input.orderId,
			chargeId: input.chargeId,
			sourceKey: input.sourceKey,
			refundedMinor: input.refundedMinor,
			allocatedMinor: 0,
			feeMinor: input.feeMinor,
			sellerPaysFee: input.sellerPaysFee,
			status: 'needs_allocation',
			reasonCode: input.reasonCode,
			createdAt: input.now
		});
		await openAllocationHold(tx, id, input.orderId, input.now);
		return;
	}
	// A cancelled dispute stays cancelled; a late duplicate event must not resurrect it.
	if (existing.status === 'cancelled') return;
	// Within one source the figure is a running total (refunds) or constant (one dispute), so max is right.
	const refundedMinor = Math.max(existing.refundedMinor, input.refundedMinor);
	const needs = refundedMinor > existing.allocatedMinor;
	await tx
		.update(table.refundAllocation)
		.set({
			refundedMinor,
			feeMinor: Math.max(existing.feeMinor, input.feeMinor),
			sellerPaysFee: existing.sellerPaysFee || input.sellerPaysFee,
			status: needs ? 'needs_allocation' : existing.status
		})
		.where(eq(table.refundAllocation.id, existing.id));
	if (needs) await openAllocationHold(tx, existing.id, input.orderId, input.now);
}

/** A full refund covers everything; the partial refund still waiting for allocation is settled by it. */
export async function resolveAllocationOnFullRefund(
	tx: any,
	orderId: number,
	chargeId: string,
	refundedMinor: number,
	now: Date
): Promise<void> {
	const [existing] = await tx
		.select()
		.from(table.refundAllocation)
		.where(
			and(
				eq(table.refundAllocation.orderId, orderId),
				eq(table.refundAllocation.sourceKey, refundSourceKey(chargeId))
			)
		)
		.for('update');
	if (!existing || existing.status !== 'needs_allocation') return;
	await tx
		.update(table.refundAllocation)
		.set({
			status: 'allocated',
			refundedMinor: Math.max(existing.refundedMinor, refundedMinor),
			allocatedMinor: Math.max(existing.refundedMinor, refundedMinor),
			resolvedAt: now
		})
		.where(eq(table.refundAllocation.id, existing.id));
	await closeAllocationHold(tx, existing.id, now);
}

/**
 * A dispute that closed in the platform's favour (won, warning closed, funds reinstated). Anything it left behind
 * is undone through the ledger, never by editing rows: a waiting allocation is cancelled and its hold closed; an
 * assigned clawback, Stripe recovery and dispute fee are credited with explicit credit events that name the row they
 * undo. A credit does not move money by itself.
 * Lock order is order (held by the caller) -> earning -> payout account. Under the payout-account lock, a reservation
 * still waiting on Stripe is looked up at Stripe first: a reversal that was already made is recorded and credited
 * back; if Stripe cannot be read the webhook fails and is retried.
 */
export async function cancelAllocationForDispute(
	tx: any,
	orderId: number,
	disputeId: string,
	now: Date,
	client: ReversalClient | null
): Promise<void> {
	const [allocation] = await tx
		.select()
		.from(table.refundAllocation)
		.where(
			and(
				eq(table.refundAllocation.orderId, orderId),
				eq(table.refundAllocation.sourceKey, disputeId)
			)
		)
		.for('update');
	if (allocation?.status === 'cancelled') return;
	// What this dispute left behind: rows assigned through an allocation, or written directly under its id.
	const belongsToDispute = (reference: string | undefined) =>
		Boolean(reference) &&
		((allocation && reference!.includes(`:alloc:${allocation.id}`)) ||
			reference!.endsWith(`:${disputeId}`));
	if (!allocation || allocation.status === 'allocated') {
		const earnings = await tx
			.select()
			.from(table.sellerEarning)
			.where(eq(table.sellerEarning.orderId, orderId));
		for (const earning of earnings) {
			await tx
				.select({ id: table.sellerEarning.id })
				.from(table.sellerEarning)
				.where(eq(table.sellerEarning.id, earning.id))
				.for('update');
			await tx
				.select({ id: table.payoutAccount.id })
				.from(table.payoutAccount)
				.where(eq(table.payoutAccount.sellerId, earning.sellerId))
				.for('update');
			const credit = async (
				original: { eventReference?: string; amountDeltaMinor: number; reasonCode?: string | null },
				eventType: 'reversal_credited' | 'debt_credited' | 'fee_credited',
				currency: string
			) => {
				await tx
					.insert(table.sellerEarningEvent)
					.values({
						id: crypto.randomUUID(),
						earningId: earning.id,
						eventType,
						amountDeltaMinor: -original.amountDeltaMinor,
						currency,
						eventReference: `${original.eventReference}:credit`,
						creditsReference: original.eventReference,
						reasonCode: 'dispute_won',
						createdAt: now
					})
					.onConflictDoNothing();
			};

			let events = await loadEarningEvents(tx, earning.id);
			const reservations = earningBalance(events).reservations.filter((row) =>
				belongsToDispute(row.reference)
			);
			for (const reservation of reservations) {
				if (!reservation.active) continue;
				if (!client) {
					throw new Error(
						'A Stripe reversal is reserved for this dispute; retry with Stripe available'
					);
				}
				const [transfer] = await tx
					.select()
					.from(table.payoutTransfer)
					.where(
						and(
							eq(table.payoutTransfer.earningId, earning.id),
							eq(table.payoutTransfer.status, 'succeeded')
						)
					)
					.limit(1);
				const found = transfer?.stripeTransferId
					? await findReversal(client, transfer.stripeTransferId, earning.id, reservation.sourceKey)
					: null;
				if (found) {
					// The reversal reached Stripe after all: record it, so the credit below undoes a real row.
					await tx
						.insert(table.sellerEarningEvent)
						.values({
							id: crypto.randomUUID(),
							earningId: earning.id,
							eventType: 'reversed',
							amountDeltaMinor: -found.amount,
							currency: earning.currency,
							eventReference: `seller-earning:${earning.id}:reversed-at-stripe:${reservation.sourceKey}`,
							reasonCode: 'reversal_of_debt',
							stripeReversalId: found.id,
							createdAt: now
						})
						.onConflictDoNothing();
				}
			}

			events = await loadEarningEvents(tx, earning.id);
			const credited = new Set(events.map((event) => event.creditsReference).filter(Boolean));
			const undo = events.filter(
				(event) =>
					belongsToDispute(event.eventReference) &&
					!credited.has(event.eventReference) &&
					!event.creditsReference &&
					event.amountDeltaMinor !== 0 &&
					(event.eventType === 'reversed' || event.eventType === 'debt')
			);
			for (const row of undo) {
				if (row.eventType === 'reversed') await credit(row, 'reversal_credited', earning.currency);
				else if (row.reasonCode === 'dispute_fee')
					await credit(row, 'fee_credited', earning.currency);
				else await credit(row, 'debt_credited', earning.currency);
			}
		}
		// The affiliate's commission that this dispute reversed comes back the same way: an explicit credit event.
		await restoreCommissionsForDispute(tx, orderId, belongsToDispute, disputeId, now);
	}
	if (!allocation) return;
	await tx
		.update(table.refundAllocation)
		.set({ status: 'cancelled', resolvedAt: now })
		.where(eq(table.refundAllocation.id, allocation.id));
	await closeAllocationHold(tx, allocation.id, now);
}

const SUBSET_COMPONENT_CAP = 16;

/** Subset-sum counting (bounded DP over reachable sums): ways to reach the target, capped at 2; over the component cap, 2 (ambiguous). */
export function countSubsetWays(amounts: number[], target: number): number {
	const parts = amounts.filter((amount) => amount > 0);
	if (parts.length > SUBSET_COMPONENT_CAP) return 2;
	const ways = new Map<number, number>([[0, 1]]);
	for (const amount of parts) {
		for (const [sum, count] of [...ways]) {
			const next = sum + amount;
			if (next <= target) ways.set(next, Math.min((ways.get(next) ?? 0) + count, 2));
		}
	}
	return ways.get(target) ?? 0;
}

/**
 * The lines (a line with quantity above one offers its units separately) that make `target`, or null unless exactly
 * one selection does (subset-sum enumeration, bounded by the component cap).
 */
export function uniqueLineSelection(
	lines: { itemId: number; remainingMinor: number; unitMinor: number; quantity: number }[],
	target: number
): { orderItemId: number; amountMinor: number }[] | null {
	const components: { itemId: number; amountMinor: number }[] = [];
	for (const line of lines) {
		if (line.remainingMinor <= 0) continue;
		if (line.unitMinor > 0) {
			for (let unit = 0; unit < line.quantity; unit += 1) {
				components.push({ itemId: line.itemId, amountMinor: line.unitMinor });
			}
		} else components.push({ itemId: line.itemId, amountMinor: line.remainingMinor });
	}
	if (components.length > SUBSET_COMPONENT_CAP) return null;
	let found: number | null = null;
	for (let mask = 1; mask < 1 << components.length; mask += 1) {
		let sum = 0;
		for (let index = 0; index < components.length; index += 1) {
			if (mask & (1 << index)) sum += components[index].amountMinor;
		}
		if (sum !== target) continue;
		if (found !== null) return null;
		found = mask;
	}
	if (found === null) return null;
	const byLine = new Map<number, number>();
	components.forEach((component, index) => {
		if (found! & (1 << index)) {
			byLine.set(component.itemId, (byLine.get(component.itemId) ?? 0) + component.amountMinor);
		}
	});
	return [...byLine].map(([orderItemId, amountMinor]) => ({ orderItemId, amountMinor }));
}

/**
 * Allocate a waiting REFUND without an admin only when its amount can only mean one thing: it equals exactly one
 * remaining part (tax, shipping, all items) or one remaining item line, and no combination of the remaining parts
 * (tax + shipping, ...) makes the same amount. A single-seller fallback to items applies only when no tax or
 * shipping remains. Disputes are never auto-allocated. Everything else waits, held exactly as before. Runs in the
 * caller's transaction.
 */
export async function autoAllocateUnambiguous(
	tx: any,
	input: {
		orderId: number;
		sourceKey: string;
		now: Date;
		client: ReversalClient | null;
		pendingReversals: PendingReversal[];
	}
): Promise<boolean> {
	const [allocation] = await tx
		.select()
		.from(table.refundAllocation)
		.where(
			and(
				eq(table.refundAllocation.orderId, input.orderId),
				eq(table.refundAllocation.sourceKey, input.sourceKey)
			)
		)
		.for('update');
	if (!allocation || allocation.status !== 'needs_allocation') return false;
	const waitingMinor = allocation.refundedMinor - allocation.allocatedMinor;
	if (waitingMinor <= 0) return false;
	const [order] = await tx.select().from(table.order).where(eq(table.order.id, input.orderId));
	const items: (typeof table.orderItem.$inferSelect)[] = await tx
		.select()
		.from(table.orderItem)
		.where(eq(table.orderItem.orderId, input.orderId))
		.orderBy(asc(table.orderItem.id));
	const earlier: (typeof table.refundAllocationLine.$inferSelect)[] = await tx
		.select()
		.from(table.refundAllocationLine)
		.where(eq(table.refundAllocationLine.allocationId, allocation.id));
	const taxRemaining = Math.max(
		decimalToMinorUnits(order.taxAmount) - (await sumAllocated(tx, order.id, 'tax')),
		0
	);
	const shippingRemaining = Math.max(
		decimalToMinorUnits(order.shippingAmount) - (await sumAllocated(tx, order.id, 'shipping')),
		0
	);
	const itemRemaining = items.map((item) => ({
		item,
		remainingMinor:
			decimalToMinorUnits(item.totalPrice) -
			earlier
				.filter((row) => row.orderItemId === item.id)
				.reduce((sum, row) => sum + row.amountMinor, 0)
	}));
	const itemsRemaining = itemRemaining.reduce((sum, row) => sum + row.remainingMinor, 0);

	// A dispute that is not the whole charge is never guessed: a person decides whose it was.
	if (allocation.reasonCode === 'chargeback') return false;

	// Candidates: each remaining part, and each remaining item line (when there is more than one line).
	type Candidate = {
		kind: 'tax' | 'shipping' | 'items' | 'line';
		amountMinor: number;
		itemId?: number;
	};
	const candidates: Candidate[] = [
		{ kind: 'tax', amountMinor: taxRemaining },
		{ kind: 'shipping', amountMinor: shippingRemaining },
		{ kind: 'items', amountMinor: itemsRemaining }
	];
	const liveLines = itemRemaining.filter((row) => row.remainingMinor > 0);
	if (liveLines.length > 1) {
		for (const row of liveLines) {
			candidates.push({ kind: 'line', amountMinor: row.remainingMinor, itemId: row.item.id });
		}
	}
	const matches = candidates.filter(
		(candidate) => candidate.amountMinor > 0 && candidate.amountMinor === waitingMinor
	);
	// Subset sums of the three remaining parts: an amount that tax + shipping (or any other combination) could
	// also make is ambiguous, however exactly it matches one part.
	// Parts with nothing left cannot contribute to a combination.
	const parts = [taxRemaining, shippingRemaining, itemsRemaining].filter((part) => part > 0);
	let combinationMatches = false;
	for (let mask = 1; mask < 1 << parts.length; mask += 1) {
		const members = parts.filter((_, index) => (mask & (1 << index)) !== 0);
		if (members.length < 2) continue;
		if (members.reduce((sum, part) => sum + part, 0) === waitingMinor) combinationMatches = true;
	}
	// Any single match is only safe when it is the one way the amount can be made from tax, shipping and every live line.
	const lineAmounts = liveLines.map((row) => row.remainingMinor);
	const ambiguousSingleMatch =
		matches.length === 1 &&
		countSubsetWays([taxRemaining, shippingRemaining, ...lineAmounts], waitingMinor) !== 1;
	const singleSeller = new Set(items.map((item) => item.sellerId ?? 0)).size <= 1;
	let chosen: Candidate | null = null;
	let pickedLines: { orderItemId: number; amountMinor: number }[] | null = null;
	if (matches.length === 1 && !combinationMatches && !ambiguousSingleMatch) chosen = matches[0];
	else if (
		matches.length === 0 &&
		!combinationMatches &&
		singleSeller &&
		taxRemaining === 0 &&
		shippingRemaining === 0 &&
		waitingMinor <= itemsRemaining
	) {
		// One seller owns every line, but WHICH lines (or units) it was is only known when exactly one set makes the amount.
		pickedLines =
			liveLines.length === 1
				? [{ orderItemId: liveLines[0].item.id, amountMinor: waitingMinor }]
				: uniqueLineSelection(
						itemRemaining.map((row) => ({
							itemId: row.item.id,
							remainingMinor: row.remainingMinor,
							unitMinor:
								row.item.quantity > 1 &&
								row.remainingMinor === decimalToMinorUnits(row.item.totalPrice)
									? decimalToMinorUnits(row.item.unitPrice)
									: 0,
							quantity: row.item.quantity
						})),
						waitingMinor
					);
		if (pickedLines) chosen = { kind: 'items', amountMinor: waitingMinor };
	}
	if (!chosen) return false;
	const kind = chosen.kind;

	const lines: { orderItemId: number; amountMinor: number }[] = [];
	if (kind === 'line') {
		lines.push({ orderItemId: chosen.itemId as number, amountMinor: waitingMinor });
	} else if (kind === 'items' && pickedLines) {
		lines.push(...pickedLines);
	} else if (kind === 'items') {
		let left = waitingMinor;
		for (const row of itemRemaining) {
			const take = Math.min(left, row.remainingMinor);
			if (take > 0) lines.push({ orderItemId: row.item.id, amountMinor: take });
			left -= take;
		}
	}
	const result = await allocateInTransaction(
		tx,
		{
			allocationId: allocation.id,
			lines,
			shippingMinor: kind === 'shipping' ? waitingMinor : 0,
			taxMinor: kind === 'tax' ? waitingMinor : 0,
			actorId: 'auto',
			client: input.client,
			now: input.now
		},
		input.now,
		input.pendingReversals
	);
	return result.ok;
}

export type AllocationRow = {
	allocationId: string;
	orderId: number;
	orderNumber: string;
	source: string;
	unallocatedMinor: number;
	feeMinor: number;
	items: { id: number; name: string; sellerId: number | null; remainingMinor: number }[];
};

/** Refunds and disputes waiting for an admin, with each order line and how much of it can still be assigned. */
export async function listAllocationsNeedingAction(): Promise<AllocationRow[]> {
	const waiting = await db
		.select()
		.from(table.refundAllocation)
		.where(eq(table.refundAllocation.status, 'needs_allocation'));
	const rows: AllocationRow[] = [];
	for (const allocation of waiting) {
		const [order] = await db
			.select({ orderNumber: table.order.orderNumber })
			.from(table.order)
			.where(eq(table.order.id, allocation.orderId));
		const items = await db
			.select()
			.from(table.orderItem)
			.where(eq(table.orderItem.orderId, allocation.orderId));
		const assigned = await db
			.select()
			.from(table.refundAllocationLine)
			.where(eq(table.refundAllocationLine.allocationId, allocation.id));
		rows.push({
			allocationId: allocation.id,
			orderId: allocation.orderId,
			orderNumber: order?.orderNumber ?? String(allocation.orderId),
			source: allocation.reasonCode === 'chargeback' ? 'Dispute' : 'Refund',
			unallocatedMinor: allocation.refundedMinor - allocation.allocatedMinor,
			feeMinor: allocation.sellerPaysFee ? allocation.feeMinor : 0,
			items: items.map((item) => ({
				id: item.id,
				name: item.productName,
				sellerId: item.sellerId,
				remainingMinor:
					decimalToMinorUnits(item.totalPrice) -
					assigned
						.filter((line) => line.orderItemId === item.id)
						.reduce((sum, line) => sum + line.amountMinor, 0)
			}))
		});
	}
	return rows;
}

export type AllocateResult = { ok: true } | { ok: false; message: string };

/** Shipping or tax already assigned on this order by allocations that still stand (a cancelled dispute frees its part). */
async function sumAllocated(tx: any, orderId: number, part: 'shipping' | 'tax'): Promise<number> {
	const column =
		part === 'shipping'
			? table.refundAllocation.shippingAllocatedMinor
			: table.refundAllocation.taxAllocatedMinor;
	const rows: { amount: number }[] = await tx
		.select({ amount: column })
		.from(table.refundAllocation)
		.where(
			and(
				eq(table.refundAllocation.orderId, orderId),
				ne(table.refundAllocation.status, 'cancelled')
			)
		);
	return rows.reduce((sum, row) => sum + row.amount, 0);
}

/**
 * Assign the unallocated part of a refund or dispute to order lines, plus (optionally) a shipping and a tax part.
 * The normal clawback then runs for just the sellers who own those lines, sized by what was assigned to their lines;
 * a dispute fee follows the assignment. House lines absorb their share.
 * Shipping is recovered from the sellers who received it: the shipping amount is apportioned (largest remainder)
 * over what each seller still holds of the shipping persisted on their earning, and the store's own share (house
 * lines) is absorbed. Tax is carried by the store: it creates no seller debit and no commission reversal.
 */
/**
 * What a refund is measured against for commission: the eligible items refunded (cumulative) over the item base the
 * commission was quoted on. Lines sold by the affiliate's own seller account were never in that base, so refunding
 * them reverses nothing. The base is the one stored on the checkout draft at quote time; an order without one falls
 * back to its eligible item total (frozen order lines), then to the plain subtotal.
 */
async function commissionBasis(
	tx: any,
	order: typeof table.order.$inferSelect,
	items: (typeof table.orderItem.$inferSelect)[],
	assigned: { orderItemId: number; amountMinor: number }[]
): Promise<{ refundedMinor: number; baseMinor: number }> {
	const plain = {
		refundedMinor: assigned.reduce((sum, line) => sum + line.amountMinor, 0),
		baseMinor: decimalToMinorUnits(order.subtotalAmount)
	};
	if (!AffiliateCommissionService.isEnabled()) return plain;
	const [commission] = await tx
		.select({ affiliateId: table.affiliateCommissionLedger.affiliateId })
		.from(table.affiliateCommissionLedger)
		.where(eq(table.affiliateCommissionLedger.sourceOrderId, order.id))
		.limit(1);
	if (!commission) return plain;
	const [affiliate] = await tx
		.select({ userId: table.affiliate.userId })
		.from(table.affiliate)
		.where(eq(table.affiliate.id, commission.affiliateId));
	const owners = await loadLineSellerUsers(
		tx,
		items.map((item) => ({
			sellerId: item.sellerId,
			totalPriceMinor: decimalToMinorUnits(item.totalPrice)
		}))
	);
	const ownLine = new Set(
		items
			.filter((_, index) => owners[index].sellerUserId === affiliate?.userId)
			.map((item) => item.id)
	);
	const eligibleItemsMinor = items
		.filter((item) => !ownLine.has(item.id))
		.reduce((sum, item) => sum + decimalToMinorUnits(item.totalPrice), 0);
	const [draft] = order.checkoutDraftId
		? await tx
				.select({ base: table.checkoutDraft.affiliateCommissionBaseMinor })
				.from(table.checkoutDraft)
				.where(eq(table.checkoutDraft.id, order.checkoutDraftId))
		: [];
	return {
		refundedMinor: assigned
			.filter((line) => !ownLine.has(line.orderItemId))
			.reduce((sum, line) => sum + line.amountMinor, 0),
		baseMinor: draft?.base ?? (eligibleItemsMinor || plain.baseMinor)
	};
}

export type AllocateInput = {
	allocationId: string;
	lines: { orderItemId: number; amountMinor: number }[];
	/** Part of the waiting amount that was a shipping refund. */
	shippingMinor?: number;
	/** Part of the waiting amount that was a tax refund. */
	taxMinor?: number;
	actorId: string;
	client: ReversalClient | null;
	now?: Date;
};

export async function allocateRefund(input: AllocateInput): Promise<AllocateResult> {
	const now = input.now ?? new Date();
	const pendingReversals: PendingReversal[] = [];
	const outcome = await db.transaction((tx) =>
		allocateInTransaction(tx, input, now, pendingReversals)
	);
	for (const work of pendingReversals) await settleReservedDebt(input.client, work, now);
	return outcome;
}

/**
 * The allocation itself, inside the caller's transaction (the order lock is re-entrant), so the webhook can
 * auto-allocate an unambiguous refund in the same transaction that recorded it. Reservations that still need a
 * Stripe reversal are appended to `pendingReversals` for the caller to settle after commit.
 */
export async function allocateInTransaction(
	tx: any,
	input: AllocateInput,
	now: Date,
	pendingReversals: PendingReversal[]
): Promise<AllocateResult> {
	const [allocationRef] = await tx
		.select({ orderId: table.refundAllocation.orderId })
		.from(table.refundAllocation)
		.where(eq(table.refundAllocation.id, input.allocationId));
	if (!allocationRef) return { ok: false, message: 'That refund was not found.' };
	// Lock order: order first, like the webhook handler.
	const [order] = await tx
		.select()
		.from(table.order)
		.where(eq(table.order.id, allocationRef.orderId))
		.for('update');
	const [allocation] = await tx
		.select()
		.from(table.refundAllocation)
		.where(eq(table.refundAllocation.id, input.allocationId))
		.for('update');
	if (!allocation || allocation.status !== 'needs_allocation') {
		return { ok: false, message: 'This refund was already allocated or cancelled.' };
	}
	const items: (typeof table.orderItem.$inferSelect)[] = await tx
		.select()
		.from(table.orderItem)
		.where(eq(table.orderItem.orderId, order.id));
	const earlier: (typeof table.refundAllocationLine.$inferSelect)[] = await tx
		.select()
		.from(table.refundAllocationLine)
		.where(eq(table.refundAllocationLine.allocationId, allocation.id));

	const lines = input.lines.filter((line) => line.amountMinor !== 0);
	let newTotal = 0;
	const perItem = new Set<number>();
	for (const line of lines) {
		const item = items.find((candidate) => candidate.id === line.orderItemId);
		if (!item) return { ok: false, message: 'A selected line is not on this order.' };
		if (!Number.isSafeInteger(line.amountMinor) || line.amountMinor <= 0) {
			return { ok: false, message: 'Each amount must be a positive number of cents.' };
		}
		if (perItem.has(item.id)) return { ok: false, message: 'Each line can appear once.' };
		const assigned = earlier
			.filter((row) => row.orderItemId === item.id)
			.reduce((sum, row) => sum + row.amountMinor, 0);
		if (assigned + line.amountMinor > decimalToMinorUnits(item.totalPrice)) {
			return { ok: false, message: `${item.productName} cannot take more than its line total.` };
		}
		perItem.add(item.id);
		newTotal += line.amountMinor;
	}
	const shippingMinor = input.shippingMinor ?? 0;
	const taxMinor = input.taxMinor ?? 0;
	if (
		!Number.isSafeInteger(shippingMinor) ||
		shippingMinor < 0 ||
		!Number.isSafeInteger(taxMinor) ||
		taxMinor < 0
	) {
		return { ok: false, message: 'Shipping and tax amounts must be whole, non-negative cents.' };
	}
	newTotal += shippingMinor + taxMinor;
	const expected = allocation.refundedMinor - allocation.allocatedMinor;
	if (newTotal !== expected) {
		return {
			ok: false,
			message: `The lines must add up to the amount that is waiting (${expected} cents); they add up to ${newTotal}.`
		};
	}

	// Cumulative amount assigned to each seller's lines, including earlier allocations.
	const bySeller = new Map<number, number>();
	for (const row of [
		...earlier.map((line) => ({ orderItemId: line.orderItemId, amountMinor: line.amountMinor })),
		...lines
	]) {
		const item = items.find((candidate) => candidate.id === row.orderItemId);
		if (item?.sellerId == null) continue;
		bySeller.set(item.sellerId, (bySeller.get(item.sellerId) ?? 0) + row.amountMinor);
	}
	const orderTotalMinor = decimalToMinorUnits(order.totalAmount);
	const reasonCode = allocation.reasonCode;
	const cumulative = reasonCode === 'refund';
	const earnings = await tx
		.select()
		.from(table.sellerEarning)
		.where(eq(table.sellerEarning.orderId, order.id))
		.orderBy(asc(table.sellerEarning.sellerId));
	const shippingTotalMinor = allocation.shippingAllocatedMinor + shippingMinor;
	const taxTotalMinor = allocation.taxAllocatedMinor + taxMinor;
	if (taxMinor > 0) {
		const taxCharged = decimalToMinorUnits(order.taxAmount);
		const taxTaken = await sumAllocated(tx, order.id, 'tax');
		if (taxMinor > taxCharged - taxTaken) {
			return { ok: false, message: 'The tax part is more than the tax charged on this order.' };
		}
	}
	const shippingParts = new Map<string, number>();
	if (shippingMinor > 0) {
		// What each seller still holds of the shipping persisted on their earning, plus the store's own share.
		const capacities: { earningId: string | null; capacityMinor: number }[] = [];
		let sellerPassthroughMinor = 0;
		let sellerTakenMinor = 0;
		for (const earning of earnings) {
			const taken = clawbackRows(await loadEarningEvents(tx, earning.id))
				.filter((row) => row.reference.includes(':ship:'))
				.reduce((sum, row) => sum + row.takenMinor, 0);
			sellerPassthroughMinor += earning.shippingPassthroughMinor;
			sellerTakenMinor += taken;
			capacities.push({
				earningId: earning.id,
				capacityMinor: Math.max(earning.shippingPassthroughMinor - taken, 0)
			});
		}
		const shippingTaken = await sumAllocated(tx, order.id, 'shipping');
		const houseHeldMinor = Math.max(
			decimalToMinorUnits(order.shippingAmount) - sellerPassthroughMinor,
			0
		);
		const houseTakenMinor = Math.max(shippingTaken - sellerTakenMinor, 0);
		capacities.push({
			earningId: null,
			capacityMinor: Math.max(houseHeldMinor - houseTakenMinor, 0)
		});
		const capacityMinor = capacities.reduce((sum, entry) => sum + entry.capacityMinor, 0);
		if (shippingMinor > capacityMinor) {
			return { ok: false, message: 'The shipping part is more than the shipping charged.' };
		}
		const parts = apportionMinor(
			shippingMinor,
			capacities.map((entry) => entry.capacityMinor)
		);
		capacities.forEach((entry, index) => {
			if (entry.earningId && parts[index] > 0) shippingParts.set(entry.earningId, parts[index]);
		});
	}
	for (const [earningId, partMinor] of shippingParts) {
		const earning = earnings.find((row: { id: string }) => row.id === earningId);
		if (!earning) continue;
		const shippingKey = `alloc:${allocation.id}:ship:${shippingTotalMinor}`;
		const pending = await clawbackEarning(tx, earning, {
			refundedMinor: partMinor,
			totalMinor: partMinor,
			orderTotalMinor,
			sourceKey: shippingKey,
			objectId: shippingKey,
			cumulative: false,
			reasonCode,
			feeMinor: 0,
			sellerPaysFee: false,
			shippingMinor: partMinor,
			client: input.client,
			now
		});
		if (pending) pendingReversals.push(pending);
	}
	// The whole dispute fee is split over the sellers assigned here, by their assigned amounts (largest remainder).
	const assignedEarnings = earnings.filter((earning: { sellerId: number }) =>
		bySeller.get(earning.sellerId)
	);
	const feeParts = apportionMinor(
		allocation.sellerPaysFee ? allocation.feeMinor : 0,
		assignedEarnings.map((earning: { sellerId: number }) => bySeller.get(earning.sellerId) ?? 0)
	);
	for (const earning of earnings) {
		const assignedMinor = bySeller.get(earning.sellerId);
		if (!assignedMinor) continue;
		const context: ClawbackContext = {
			refundedMinor: assignedMinor,
			totalMinor: earning.lineTotalMinor,
			orderTotalMinor,
			// A refund allocation is a running total per seller; a dispute allocation happens once.
			sourceKey: cumulative ? `alloc:${allocation.id}:${assignedMinor}` : `alloc:${allocation.id}`,
			objectId: `alloc:${allocation.id}`,
			cumulative,
			reasonCode,
			itemsOnly: true,
			feeMinor: 0,
			sellerPaysFee: allocation.sellerPaysFee,
			feeForEarningMinor: feeParts[assignedEarnings.indexOf(earning)],
			client: input.client,
			now
		};
		const pending = await clawbackEarning(tx, earning, context);
		if (pending) pendingReversals.push(pending);
	}
	// Commission follows eligible items only: shipping, tax and the affiliate's own seller lines do not reverse it.
	const basis = await commissionBasis(tx, order, items, [...earlier, ...lines]);
	await reverseCommissions(tx, order.id, {
		refundedMinor: basis.refundedMinor,
		orderTotalMinor: basis.baseMinor,
		sourceKey: cumulative
			? `alloc:${allocation.id}:${allocation.refundedMinor}`
			: `alloc:${allocation.id}`,
		objectId: `alloc:${allocation.id}`,
		cumulative,
		reasonCode,
		now
	});

	for (const line of lines) {
		await tx.insert(table.refundAllocationLine).values({
			id: crypto.randomUUID(),
			allocationId: allocation.id,
			orderItemId: line.orderItemId,
			amountMinor: line.amountMinor,
			createdAt: now
		});
	}
	await tx
		.update(table.refundAllocation)
		.set({
			allocatedMinor: allocation.refundedMinor,
			shippingAllocatedMinor: shippingTotalMinor,
			taxAllocatedMinor: taxTotalMinor,
			status: 'allocated',
			resolvedAt: now,
			resolvedBy: input.actorId
		})
		.where(
			and(
				eq(table.refundAllocation.id, allocation.id),
				eq(table.refundAllocation.status, 'needs_allocation')
			)
		);
	await closeAllocationHold(tx, allocation.id, now);
	return { ok: true };
}
