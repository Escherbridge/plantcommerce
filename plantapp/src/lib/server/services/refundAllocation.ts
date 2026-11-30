import { and, asc, eq, ne } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { decimalToMinorUnits } from './checkoutDraft';
import { AffiliateCommissionService } from './affiliateCommission';
import { loadLineSellerUsers } from './affiliateSelfReferral';
import { apportionMinor } from './sellerEarnings';
import { clawbackRows, earningBalance, loadEarningEvents } from './sellerLedgerBalance';
import { clawbackEarning, reverseCommissions, type ClawbackContext } from './refundCore';

const allocationHoldObject = (allocationId: string) => `alloc:${allocationId}`;

async function closeAllocationHold(tx: any, allocationId: string, now: Date): Promise<void> {
	await tx
		.update(table.orderBalanceHold)
		.set({ status: 'closed', closedAt: now })
		.where(eq(table.orderBalanceHold.stripeObjectId, allocationHoldObject(allocationId)));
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
	now?: Date;
};

export async function allocateRefund(input: AllocateInput): Promise<AllocateResult> {
	const now = input.now ?? new Date();
	return await db.transaction((tx) => allocateInTransaction(tx, input, now));
}

/** The allocation itself, inside the caller's transaction. */
export async function allocateInTransaction(
	tx: any,
	input: AllocateInput,
	now: Date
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
		await clawbackEarning(tx, earning, {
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
			now
		});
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
			now
		};
		await clawbackEarning(tx, earning, context);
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
