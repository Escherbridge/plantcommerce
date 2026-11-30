import { and, asc, eq, gt, inArray, lt, or, sql } from 'drizzle-orm';
import { redactSecrets } from '$lib/server/logRedaction';
import { env } from '$env/dynamic/private';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { AffiliateCommissionService } from './affiliateCommission';
import { decimalToMinorUnits } from './checkoutDraft';
import {
	clawbackEarning,
	reverseCommissions,
	settleReservedDebt,
	type ClawbackContext,
	type PendingReversal,
	type ReversalClient
} from './refundCore';
import { moneyEventFacts, type MoneyEventFacts } from './refundClawback';
import {
	autoAllocateUnambiguous,
	cancelAllocationForDispute,
	isAmbiguousRefund,
	recordAllocationNeed,
	refundSourceKey,
	resolveAllocationOnFullRefund
} from './refundAllocation';
import { apportionMinor, readOptionalWholeDays } from './sellerEarnings';
import type { OwnershipBasis } from './stripeOwnership';

export type { ReversalClient } from './refundCore';
export { isDefinitiveStripeRefusal } from './refundCore';

export type MoneyEventOutcome = 'processed' | 'ignored' | 'parked';

/** How long a parked event waits for its order: past the 23h draft life plus Stripe's slowest webhook retry. */
const PARKED_EVENT_TTL_MS = 48 * 60 * 60 * 1000;
/** Serializes "park an event" against "create an order" so an event can never fall between the two. */
const MONEY_PARKING_LOCK = 'pending_money_event';

type MoneyEventLinks = { paymentIntentId: string | null; transferGroup: string | null };

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function idOf(value: unknown): string | null {
	if (typeof value === 'string' && value.length > 0) return value;
	const id = asRecord(value)?.id;
	return typeof id === 'string' && id.length > 0 ? id : null;
}

/** The identifiers a refund (a Charge) or dispute carries besides the charge id. */
function moneyEventLinks(object: unknown): MoneyEventLinks {
	const body = asRecord(object);
	const transferGroup = body?.transfer_group;
	return {
		paymentIntentId: idOf(body?.payment_intent),
		transferGroup:
			typeof transferGroup === 'string' && transferGroup.length > 0 ? transferGroup : null
	};
}

/** Only what moneyEventFacts reads, so a parked row never holds customer or evidence data. */
function minimalMoneyObject(object: unknown): Record<string, unknown> {
	const body = asRecord(object) ?? {};
	const transactions = Array.isArray(body.balance_transactions) ? body.balance_transactions : [];
	return {
		id: body.id,
		status: body.status,
		reason: body.reason,
		amount: body.amount,
		amount_refunded: body.amount_refunded,
		charge: idOf(body.charge),
		payment_intent: idOf(body.payment_intent),
		transfer_group: moneyEventLinks(body).transferGroup,
		balance_transactions: transactions.map((entry) => ({ fee: asRecord(entry)?.fee }))
	};
}

type OrderLookup = Pick<typeof db, 'select'>;

/** The order a money event belongs to: by charge id, else by PaymentIntent, else by transfer group. */
async function findOrderForMoneyEvent(
	client: OrderLookup,
	chargeId: string,
	links: MoneyEventLinks
): Promise<{ id: number } | null> {
	const candidates = [
		eq(table.order.stripeChargeId, chargeId),
		links.paymentIntentId ? eq(table.order.stripePaymentIntentId, links.paymentIntentId) : null,
		links.transferGroup ? eq(table.order.transferGroup, links.transferGroup) : null
	];
	for (const condition of candidates) {
		if (!condition) continue;
		const [row] = await client
			.select({ id: table.order.id })
			.from(table.order)
			.where(condition)
			.limit(1);
		if (row) return row;
	}
	return null;
}

/**
 * Legacy guess for an object that pre-dates brand stamping (see stripeOwnership.ts for the exact rules): a transfer
 * group is the draft reference we sent and decides exactly; otherwise it counts as ours while a checkout is in
 * flight. Only reached for unstamped, unrecorded objects created before stamping began.
 */
async function isOursPendingOrder(links: MoneyEventLinks, now: Date): Promise<boolean> {
	if (links.transferGroup) {
		const [draft] = await db
			.select({ id: table.checkoutDraft.id })
			.from(table.checkoutDraft)
			.where(eq(table.checkoutDraft.reference, links.transferGroup))
			.limit(1);
		return Boolean(draft);
	}
	if (links.paymentIntentId) {
		const [attempt] = await db
			.select({ id: table.checkoutPaymentAttempt.id })
			.from(table.checkoutPaymentAttempt)
			.where(eq(table.checkoutPaymentAttempt.stripePaymentIntentId, links.paymentIntentId))
			.limit(1);
		if (attempt) return true;
	}
	// A checkout in flight is an attempt whose order is not written yet. Attempts stay `paid` after fulfilment, so
	// `paid` counts only while no order carries that draft; otherwise every foreign dispute would park.
	const [inFlight] = await db
		.select({ id: table.checkoutPaymentAttempt.id })
		.from(table.checkoutPaymentAttempt)
		.where(
			and(
				gt(table.checkoutPaymentAttempt.createdAt, new Date(now.getTime() - PARKED_EVENT_TTL_MS)),
				or(
					eq(table.checkoutPaymentAttempt.status, 'checkout_created'),
					and(
						eq(table.checkoutPaymentAttempt.status, 'paid'),
						sql`NOT EXISTS (SELECT 1 FROM "order" o WHERE o.checkout_draft_id = ${table.checkoutPaymentAttempt.draftId})`
					)
				)
			)
		)
		.limit(1);
	return Boolean(inFlight);
}

/** Take the parking lock for the rest of this transaction. The order-creating transaction takes it too. */
export async function lockMoneyParking(tx: any): Promise<void> {
	await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_PARKING_LOCK}))`);
}

/**
 * Mark parked events past their age limit `expired`. This is an alerting state, not a drop: a matching order
 * still applies an expired row (see applyParkedMoneyEvents), and the console lists it until someone looks.
 */
export async function expireStaleMoneyEvents(client: any, now: Date): Promise<void> {
	const expired = await client
		.update(table.pendingMoneyEvent)
		.set({ status: 'expired' })
		.where(
			and(eq(table.pendingMoneyEvent.status, 'pending'), lt(table.pendingMoneyEvent.expiresAt, now))
		)
		.returning({ id: table.pendingMoneyEvent.id });
	for (const row of expired) {
		console.error(
			`[Refund] Parked money event ${row.id} expired without an order; review it in Stripe`
		);
	}
}

/**
 * Park the event, unless the order appeared while we waited for the lock (then it is applied normally).
 * The unique event id makes a re-delivery a no-op.
 */
async function parkMoneyEvent(
	type: string,
	object: unknown,
	facts: MoneyEventFacts,
	links: MoneyEventLinks,
	eventId: string | undefined,
	now: Date
): Promise<{ kind: 'parked' } | { kind: 'order'; id: number }> {
	return await db.transaction(async (tx) => {
		await lockMoneyParking(tx);
		const arrived = await findOrderForMoneyEvent(tx, facts.chargeId as string, links);
		if (arrived) return { kind: 'order' as const, id: arrived.id };
		await expireStaleMoneyEvents(tx, now);
		await tx
			.insert(table.pendingMoneyEvent)
			.values({
				// Without a Stripe event id (direct callers), a cumulative refund must not collapse into the previous one.
				id: eventId ?? `${type}:${facts.objectId}:${facts.amountMinor}`,
				eventType: type,
				chargeId: facts.chargeId,
				paymentIntentId: links.paymentIntentId,
				transferGroup: links.transferGroup,
				object: minimalMoneyObject(object),
				expiresAt: new Date(now.getTime() + PARKED_EVENT_TTL_MS),
				createdAt: now
			})
			.onConflictDoNothing();
		return { kind: 'parked' as const };
	});
}

/**
 * Apply every parked event for a just-created order, in arrival order, inside the transaction that created it
 * (the caller holds the parking lock). Each parked row is applied once: it is marked `applied` in the same
 * transaction. Returns the Stripe reversals to settle after commit.
 */
export async function applyParkedMoneyEvents(
	tx: any,
	order: { id: number; chargeId: string | null; paymentIntentId: string; transferGroup: string },
	client: ReversalClient | null,
	now: Date
): Promise<PendingReversal[]> {
	const matches = [
		order.chargeId ? eq(table.pendingMoneyEvent.chargeId, order.chargeId) : null,
		eq(table.pendingMoneyEvent.paymentIntentId, order.paymentIntentId),
		eq(table.pendingMoneyEvent.transferGroup, order.transferGroup)
	].filter((condition) => condition !== null);
	// Exact ids make this safe at any age, so an `expired` row (alerting state only) is applied too.
	const parked = await tx
		.select()
		.from(table.pendingMoneyEvent)
		.where(and(inArray(table.pendingMoneyEvent.status, ['pending', 'expired']), or(...matches)))
		.orderBy(asc(table.pendingMoneyEvent.seq))
		.for('update');
	const pendingReversals: PendingReversal[] = [];
	for (const row of parked) {
		const facts = moneyEventFacts(row.eventType, row.object);
		try {
			// One savepoint per row: a row that cannot be applied must never roll back the order itself.
			const reversals = await tx.transaction(async (savepoint: any) => {
				const work = facts?.chargeId
					? await applyMoneyFactsToOrder(savepoint, order.id, facts, client, now)
					: [];
				await savepoint
					.update(table.pendingMoneyEvent)
					.set({ status: 'applied', appliedAt: now, appliedOrderId: order.id })
					.where(eq(table.pendingMoneyEvent.id, row.id));
				return work;
			});
			pendingReversals.push(...reversals);
		} catch (error) {
			console.error(
				`[Refund] Parked money event ${row.id} could not be applied to order ${order.id}; order kept`,
				redactSecrets(String((error as Error)?.message ?? error))
			);
			await tx
				.update(table.pendingMoneyEvent)
				.set({
					status: 'failed',
					appliedOrderId: order.id,
					failureReason: `apply_failed;error=${safeToken((error as Error)?.name)};pg_code=${safeToken((error as { code?: string })?.code)}`
				})
				.where(eq(table.pendingMoneyEvent.id, row.id));
		}
	}
	await expireStaleMoneyEvents(tx, now);
	return pendingReversals;
}

function safeToken(value: unknown): string {
	return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(value) ? value : 'unknown';
}

/**
 * Record a refund or dispute. Stripe is called only when a reversal client is passed.
 * Phase 1, one transaction under a row lock on the order: concurrent webhooks for the charge serialize, and money
 * owed back by an already-paid seller is written as RESERVED debt (`:debt-reserved:`), which payout netting skips.
 * Phase 2, per reservation (see refundCore.settleReservedDebt): find at Stripe, create if absent, record the
 * outcome under the seller's payout-account lock.
 * A partial refund on an order with more than one seller (house lines count as one) is not allocated here: it is
 * recorded, the order's earnings are held, and an admin assigns it to order lines (refundAllocation.ts).
 * An event for a charge we will own but whose order is not written yet is parked (`pending_money_event`) and
 * applied by the transaction that creates the order; an event that is not ours is ignored.
 */
export async function applyMoneyEvent(
	type: string,
	object: unknown,
	client: ReversalClient | null,
	now = new Date(),
	eventId?: string,
	basis: OwnershipBasis = 'legacy_unrecorded'
): Promise<MoneyEventOutcome> {
	const facts = moneyEventFacts(type, object);
	if (!facts?.chargeId) return 'ignored';
	const links = moneyEventLinks(object);
	let found = await findOrderForMoneyEvent(db, facts.chargeId, links);
	if (!found) {
		// Decided ours (stamp or own tables): park until the order exists. Only a pre-stamping object is a guess.
		const decidedOurs = basis !== 'legacy_unrecorded' && basis !== 'none';
		if (!decidedOurs && !(await isOursPendingOrder(links, now))) return 'ignored';
		const parked = await parkMoneyEvent(type, object, facts, links, eventId, now);
		if (parked.kind === 'parked') return 'parked';
		found = { id: parked.id };
	}
	const orderId = found.id;
	const pendingReversals = await db.transaction((tx) =>
		applyMoneyFactsToOrder(tx, orderId, facts, client, now)
	);
	for (const work of pendingReversals) await settleReservedDebt(client, work, now);
	return 'processed';
}

/** Phase 1 for one order inside the caller's transaction. Returns the Stripe reversals to settle after commit. */
export async function applyMoneyFactsToOrder(
	tx: any,
	orderId: number,
	facts: MoneyEventFacts,
	client: ReversalClient | null,
	now: Date
): Promise<PendingReversal[]> {
	const pendingReversals: PendingReversal[] = [];
	if (facts.action === 'close') {
		const [order] = await tx
			.select({ status: table.order.status, deliveredAt: table.order.deliveredAt })
			.from(table.order)
			.where(eq(table.order.id, orderId))
			.for('update');
		// Upsert, not update: if the close is processed before the dispute was created, the later open finds this
		// closed row (opening is insert-or-nothing) and never leaves a hold that nothing will close.
		await tx
			.insert(table.orderBalanceHold)
			.values({
				id: `hold:${facts.objectId}`,
				orderId,
				kind: facts.kind,
				status: 'closed',
				stripeObjectId: facts.objectId,
				createdAt: now,
				closedAt: now
			})
			.onConflictDoUpdate({
				target: table.orderBalanceHold.id,
				set: { status: 'closed', closedAt: now }
			});
		// A dispute that closed in our favour cancels what it left behind (a waiting allocation, or a clawback).
		if (facts.kind === 'dispute') {
			await cancelAllocationForDispute(tx, orderId, facts.objectId, now, client);
		}
		// A commission whose hold blocked its approval, or that a won dispute just restored, is approved here
		// when the order is shipped/delivered: at once while the return window is unset, and once the window has
		// elapsed when it is set (otherwise the hold job approves it later).
		const holdDays = readOptionalWholeDays(env, 'PAYOUT_HOLD_DAYS_AFTER_DELIVERY');
		const windowElapsed =
			holdDays !== null &&
			order?.status === 'delivered' &&
			order.deliveredAt !== null &&
			now.getTime() >= order.deliveredAt.getTime() + holdDays * 86_400_000;
		if (
			(order?.status === 'shipped' || order?.status === 'delivered') &&
			(holdDays === null || windowElapsed)
		) {
			await AffiliateCommissionService.clearCommissionsForOrder(
				tx,
				orderId,
				`order:${orderId}:hold-closed`,
				now
			);
		}

		return pendingReversals;
	}

	// Refunds are cumulative per charge, so the reference carries the running total; a dispute is keyed by its id.
	const sourceKey = facts.cumulative ? `${facts.objectId}:${facts.amountMinor}` : facts.objectId;
	const [order] = await tx
		.select()
		.from(table.order)
		.where(eq(table.order.id, orderId))
		.for('update');
	await tx
		.insert(table.orderBalanceHold)
		.values({
			id: `hold:${facts.objectId}`,
			orderId: order.id,
			kind: facts.kind,
			status: 'open',
			stripeObjectId: facts.objectId,
			createdAt: now
		})
		.onConflictDoNothing();
	if (facts.action !== 'reverse') return pendingReversals;

	const orderTotalMinor = decimalToMinorUnits(order.totalAmount);
	const closeEventHold = () =>
		tx
			.update(table.orderBalanceHold)
			.set({ status: 'closed', closedAt: now })
			.where(eq(table.orderBalanceHold.stripeObjectId, facts.objectId));

	const items = await tx
		.select({ sellerId: table.orderItem.sellerId })
		.from(table.orderItem)
		.where(eq(table.orderItem.orderId, order.id));
	if (
		isAmbiguousRefund({
			sellerKeys: items.map((item: { sellerId: number | null }) => item.sellerId ?? 0),
			refundedMinor: facts.amountMinor,
			orderTotalMinor,
			shippingMinor: decimalToMinorUnits(order.shippingAmount),
			taxMinor: decimalToMinorUnits(order.taxAmount)
		})
	) {
		// No allocation policy is invented: hold the earnings, claw back nothing, and ask an admin.
		await recordAllocationNeed(tx, {
			orderId: order.id,
			chargeId: facts.chargeId as string,
			sourceKey: facts.cumulative ? refundSourceKey(facts.chargeId as string) : facts.objectId,
			refundedMinor: facts.amountMinor,
			reasonCode: facts.reasonCode,
			feeMinor: facts.feeMinor,
			sellerPaysFee: facts.sellerPaysFee,
			now
		});
		// An amount that can only mean one thing is assigned now; only a genuinely ambiguous amount waits for an
		// admin. The attempt runs in a savepoint: if it throws, only it is rolled back, the recorded need and its
		// hold stay, and the webhook still commits (a deterministic failure must not block the refund forever).
		const autoPending: PendingReversal[] = [];
		try {
			await tx.transaction(async (savepoint: any) => {
				await autoAllocateUnambiguous(savepoint, {
					orderId: order.id,
					sourceKey: facts.cumulative ? refundSourceKey(facts.chargeId as string) : facts.objectId,
					now,
					client,
					pendingReversals: autoPending
				});
			});
			pendingReversals.push(...autoPending);
		} catch (error) {
			console.error(
				`[Refund] Auto-allocation failed for ${facts.objectId}; left for an admin`,
				error
			);
		}
		await closeEventHold();
		return pendingReversals;
	}

	const context: ClawbackContext = {
		refundedMinor: facts.amountMinor,
		totalMinor: orderTotalMinor,
		orderTotalMinor,
		sourceKey,
		objectId: facts.objectId,
		cumulative: facts.cumulative,
		reasonCode: facts.reasonCode,
		feeMinor: facts.feeMinor,
		sellerPaysFee: facts.sellerPaysFee,
		client,
		now
	};
	const earnings = await tx
		.select()
		.from(table.sellerEarning)
		.where(eq(table.sellerEarning.orderId, order.id));
	// The WHOLE dispute fee falls on the sellers of the order, split by their line totals (largest remainder).
	const feeParts = apportionMinor(
		facts.sellerPaysFee ? facts.feeMinor : 0,
		earnings.map((earning: { lineTotalMinor: number }) => earning.lineTotalMinor)
	);
	for (const [index, earning] of earnings.entries()) {
		const pending = await clawbackEarning(tx, earning, {
			...context,
			feeForEarningMinor: feeParts[index]
		});
		if (pending) pendingReversals.push(pending);
	}
	// Commission is quoted on the item subtotal, so a refund is measured against that, not the total with tax and shipping.
	const subtotalMinor = decimalToMinorUnits(order.subtotalAmount) || orderTotalMinor;
	await reverseCommissions(tx, order.id, { ...context, orderTotalMinor: subtotalMinor });
	if (facts.amountMinor >= orderTotalMinor) {
		// A fully refunded order says so (statuses are the schema's own); a lost dispute is not a refund.
		if (facts.kind === 'refund' && order.status !== 'cancelled') {
			await tx
				.update(table.order)
				.set({ status: 'refunded', updatedAt: now })
				.where(eq(table.order.id, order.id));
		}
		// A full refund settles any partial refund still waiting for an admin to allocate it.
		await resolveAllocationOnFullRefund(
			tx,
			order.id,
			facts.chargeId as string,
			facts.amountMinor,
			now
		);
	}
	await closeEventHold();

	return pendingReversals;
}
