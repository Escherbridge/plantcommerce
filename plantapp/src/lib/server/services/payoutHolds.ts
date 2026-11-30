// Admin decisions that release held affiliate money. Rules and what each records: src/lib/server/AGENTS.md "Held money".
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { encodeTransferFailure, redactSecrets } from '$lib/server/logRedaction';
import { createTransfer, orderRef } from '$lib/server/stripeBrand';
import { AffiliateCommissionService } from './affiliateCommission';
import { readOptionalMinor } from './payoutExecution';
import {
	affiliateFloatAllows,
	listTransfersByMetadata,
	payApprovedAffiliateBatch,
	type AffiliateTransferClient
} from './payoutJobs';
import { isDefinitiveStripeRefusal } from './refundCore';

export type HoldResult<T = Record<never, never>> =
	| ({ ok: true } & T)
	| { ok: false; message: string };
const refuse = (message: string) => ({ ok: false as const, message });

export const CREDIT_HOLD = 'credit_unbound_manual_review';
const REVIEW_KEY = (batchId: string) => `affiliate-batch:${batchId}:review`;

async function openHold(executor: any, batchId: string) {
	const [hold] = await executor
		.select({ id: table.payoutTransfer.id, reason: table.payoutTransfer.failureReason })
		.from(table.payoutTransfer)
		.where(
			and(
				eq(table.payoutTransfer.idempotencyKey, REVIEW_KEY(batchId)),
				eq(table.payoutTransfer.status, 'failed')
			)
		)
		.limit(1);
	return hold as { id: string; reason: string | null } | undefined;
}

/** Close the hold row, keeping who closed it and why on the row itself. */
async function closeHold(tx: any, holdId: string, actorId: string, note: string) {
	await tx
		.update(table.payoutTransfer)
		.set({
			status: 'skipped',
			failureReason: note.slice(0, 400),
			approvedBy: actorId,
			approvedAt: sql`now()`,
			updatedAt: sql`now()`
		})
		.where(eq(table.payoutTransfer.id, holdId));
}

async function batchAffiliate(tx: any, batchId: string) {
	const [payout] = await tx
		.select({ id: table.affiliatePayout.id, affiliateId: table.affiliatePayout.affiliateId })
		.from(table.affiliatePayout)
		.where(eq(table.affiliatePayout.payoutReference, `batch:${batchId}`))
		.limit(1);
	return payout as { id: string; affiliateId: number } | undefined;
}

/** The same lock the batch builder and claimer take, so balance and credit are read from one state. */
async function lockAffiliateAccount(tx: any, affiliateId: number) {
	await tx
		.select({ id: table.payoutAccount.id })
		.from(table.payoutAccount)
		.where(eq(table.payoutAccount.affiliateId, affiliateId))
		.for('update');
}

/**
 * "Release commissions, set credit aside": the batch's credit becomes its own held item (still owed, still visible) and
 * the batch, now commission-only, goes through the normal approved send. A credit-only batch has nothing left and ends
 * `skipped` (no debt or credit was applied to it, so nothing is half-paid).
 */
export async function splitCreditFromBatch(input: {
	batchId: string;
	expectedCreditMinor: number;
	actorId: string;
	client?: AffiliateTransferClient | null;
	source?: Record<string, string | undefined>;
	now?: Date;
}): Promise<HoldResult<{ creditItemId: string; batchStatus: string }>> {
	const now = input.now ?? new Date();
	const done = await db.transaction(async (tx) => {
		const [batch] = await tx
			.select()
			.from(table.affiliatePayoutBatch)
			.where(eq(table.affiliatePayoutBatch.id, input.batchId))
			.for('update');
		if (!batch || batch.status !== 'approved')
			return refuse('This batch is not waiting to be sent.');
		const hold = await openHold(tx, batch.id);
		if (hold?.reason !== CREDIT_HOLD) return refuse('This batch is not held for credit.');
		const payout = await batchAffiliate(tx, batch.id);
		if (!payout) return refuse('This batch has no affiliate.');
		await lockAffiliateAccount(tx, payout.affiliateId);
		if (batch.creditPlannedMinor <= 0 || batch.creditPlannedMinor !== input.expectedCreditMinor) {
			return refuse('The credit changed since this page loaded. Reload and decide again.');
		}
		const creditItemId = crypto.randomUUID();
		const remainingMinor = batch.totalMinor - batch.creditPlannedMinor;
		await tx.insert(table.affiliateCreditItem).values({
			id: creditItemId,
			affiliateId: payout.affiliateId,
			currency: batch.currency,
			amountMinor: batch.creditPlannedMinor,
			sourceBatchId: batch.id,
			createdBy: input.actorId,
			createdAt: now
		});
		await tx
			.update(table.affiliatePayoutBatch)
			.set({
				totalMinor: remainingMinor,
				creditPlannedMinor: 0,
				status: remainingMinor > 0 ? 'approved' : 'skipped',
				approvedBy: input.actorId,
				blockedReason: null,
				blockedAt: null
			})
			.where(eq(table.affiliatePayoutBatch.id, batch.id));
		await closeHold(
			tx,
			hold.id,
			input.actorId,
			`credit_set_aside;item=${creditItemId};by=${input.actorId}`
		);
		return {
			ok: true as const,
			creditItemId,
			batchStatus: remainingMinor > 0 ? 'approved' : 'skipped'
		};
	});
	if (!done.ok) return done;
	if (done.batchStatus === 'approved' && input.client) {
		await payApprovedAffiliateBatch(input.client, input.batchId, now, input.source ?? {});
	}
	return done;
}

/** "Retry after fix": release any hold except the credit one; a refused leg gets a fresh Stripe key version. */
export async function retryBatchAfterFix(input: {
	batchId: string;
	expectedAmountMinor: number;
	actorId: string;
}): Promise<HoldResult> {
	return await db.transaction(async (tx) => {
		const [batch] = await tx
			.select()
			.from(table.affiliatePayoutBatch)
			.where(eq(table.affiliatePayoutBatch.id, input.batchId))
			.for('update');
		const hold = batch ? await openHold(tx, batch.id) : undefined;
		if (!batch || !hold) return refuse('This batch is not held.');
		if (hold.reason === CREDIT_HOLD) {
			return refuse(
				'This batch is held for credit. Release the commissions and set the credit aside.'
			);
		}
		if ((batch.sendAmountMinor ?? batch.totalMinor) !== input.expectedAmountMinor) {
			return refuse('The batch changed since this page loaded. Reload and decide again.');
		}
		if (hold.reason === 'transfer_refused_manual_review') {
			await tx
				.update(table.affiliatePayoutBatch)
				.set({ sendAttempt: (batch.sendAttempt ?? 0) + 1 })
				.where(eq(table.affiliatePayoutBatch.id, batch.id));
		}
		await closeHold(tx, hold.id, input.actorId, `${hold.reason};released_by=${input.actorId}`);
		return { ok: true as const };
	});
}

/** "Mark settled outside Stripe": the commissions count as paid and the batch closes. Needs a reason. */
export async function settleBatchOutsideStripe(input: {
	batchId: string;
	expectedAmountMinor: number;
	reason: string;
	actorId: string;
	now?: Date;
}): Promise<HoldResult> {
	const reason = input.reason.trim().replace(/\s+/g, ' ').slice(0, 200);
	if (reason.length < 3) return refuse('Say why this was settled outside Stripe.');
	const now = input.now ?? new Date();
	return await db.transaction(async (tx) => {
		const [batch] = await tx
			.select()
			.from(table.affiliatePayoutBatch)
			.where(eq(table.affiliatePayoutBatch.id, input.batchId))
			.for('update');
		const hold = batch ? await openHold(tx, batch.id) : undefined;
		if (!batch || !hold) return refuse('This batch is not held.');
		if (hold.reason === CREDIT_HOLD || batch.status !== 'sending') {
			return refuse(
				'Only a batch that was claimed and then refused can be settled outside Stripe.'
			);
		}
		if ((batch.sendAmountMinor ?? batch.totalMinor) !== input.expectedAmountMinor) {
			return refuse('The batch changed since this page loaded. Reload and decide again.');
		}
		const payout = await batchAffiliate(tx, batch.id);
		if (!payout) return refuse('This batch has no affiliate.');
		await lockAffiliateAccount(tx, payout.affiliateId);
		const lines: { commissionId: string }[] = await tx
			.select({ commissionId: table.affiliatePayoutBatchLine.commissionId })
			.from(table.affiliatePayoutBatchLine)
			.where(eq(table.affiliatePayoutBatchLine.batchId, batch.id));
		for (const { commissionId } of lines) {
			const events: { eventType: string; amountDeltaMinor: number }[] = await tx
				.select({
					eventType: table.affiliateCommissionLedgerEvent.eventType,
					amountDeltaMinor: table.affiliateCommissionLedgerEvent.amountDeltaMinor
				})
				.from(table.affiliateCommissionLedgerEvent)
				.where(eq(table.affiliateCommissionLedgerEvent.commissionId, commissionId));
			const net = events.reduce((sum, event) => sum + event.amountDeltaMinor, 0);
			if (net <= 0 || events.some((event) => event.eventType === 'paid')) continue;
			await AffiliateCommissionService.recordLifecycleEvent(tx, {
				commissionId,
				eventType: 'paid',
				eventReference: `commission:${commissionId}:paid`,
				payoutId: payout.id,
				causationReference: `batch:${batch.id}:settled-outside-stripe:admin:${input.actorId}`,
				now
			});
		}
		await tx
			.update(table.affiliatePayoutBatch)
			.set({ status: 'paid', blockedReason: null, blockedAt: null })
			.where(eq(table.affiliatePayoutBatch.id, batch.id));
		await closeHold(tx, hold.id, input.actorId, `settled_outside_stripe;reason=${reason}`);
		return { ok: true as const };
	});
}

/** The affiliate's own funded orders in a currency: the only charges a credit may be bound to. */
export async function creditEligibleOrders(
	executor: any,
	affiliateId: number,
	currency: string
): Promise<{ orderId: number; orderNumber: string; chargeId: string }[]> {
	const rows: { orderId: number; orderNumber: string; chargeId: string | null }[] = await executor
		.selectDistinct({
			orderId: table.order.id,
			orderNumber: table.order.orderNumber,
			chargeId: table.order.stripeChargeId
		})
		.from(table.affiliateCommissionLedger)
		.innerJoin(table.order, eq(table.order.id, table.affiliateCommissionLedger.sourceOrderId))
		.where(
			and(
				eq(table.affiliateCommissionLedger.affiliateId, affiliateId),
				eq(table.affiliateCommissionLedger.currency, currency)
			)
		)
		.orderBy(desc(table.order.id));
	return rows.flatMap((row) =>
		row.chargeId
			? [{ orderId: row.orderId, orderNumber: row.orderNumber, chargeId: row.chargeId }]
			: []
	);
}

/**
 * "Pay credit against an order": one transfer bound to that order's charge, at most what is still owed. A crash after
 * Stripe created it is found by metadata on the retry (whatever order or amount the retry names) before anything is
 * created. A definitive refusal records nothing as paid and leaves the item held with the refusal shown.
 */
export async function payCreditItem(input: {
	creditId: string;
	orderId: number;
	amountMinor: number;
	expectedRemainingMinor: number;
	actorId: string;
	client: AffiliateTransferClient;
	source: Record<string, string | undefined>;
	now?: Date;
}): Promise<HoldResult<{ transferId: string; paidMinor: number; remainingMinor: number }>> {
	const now = input.now ?? new Date();
	const floatMinor = readOptionalMinor(input.source, 'AFFILIATE_PAYOUT_FLOAT_MINOR');
	if (floatMinor === null) return refuse('Nothing was sent: the platform float is not set.');
	const [item] = await db
		.select()
		.from(table.affiliateCreditItem)
		.where(eq(table.affiliateCreditItem.id, input.creditId))
		.limit(1);
	if (!item || item.status !== 'held') return refuse('This credit is not held.');
	const remainingMinor = item.amountMinor - item.settledMinor;
	if (remainingMinor !== input.expectedRemainingMinor) {
		return refuse('The credit changed since this page loaded. Reload and decide again.');
	}
	if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
		return refuse('Enter an amount to pay.');
	}
	if (input.amountMinor > remainingMinor) {
		return refuse('That is more than the credit still owed.');
	}
	const order = (await creditEligibleOrders(db, item.affiliateId, item.currency)).find(
		(row) => row.orderId === input.orderId
	);
	if (!order) {
		return refuse("Choose one of this affiliate's funded orders in the same currency.");
	}
	const [account] = await db
		.select({ stripeAccountId: table.payoutAccount.stripeAccountId })
		.from(table.payoutAccount)
		.where(
			and(
				eq(table.payoutAccount.affiliateId, item.affiliateId),
				eq(table.payoutAccount.transfersActive, true)
			)
		)
		.limit(1);
	if (!account?.stripeAccountId) return refuse('The affiliate has no active payout account.');

	let transferId: string | null = null;
	let paidMinor = input.amountMinor;
	let chargeId = order.chargeId;
	try {
		const existing = (
			await listTransfersByMetadata(input.client, {
				destination: account.stripeAccountId,
				key: 'credit_id',
				value: item.id
			})
		).find((transfer) => transfer.metadata?.credit_settled_before === String(item.settledMinor));
		if (existing) {
			transferId = existing.id;
			paidMinor = existing.amount;
			chargeId = existing.metadata?.source_charge ?? chargeId;
		}
	} catch {
		return refuse('Stripe could not be read, so nothing was sent. Try again.');
	}
	if (!transferId) {
		if (
			!(await affiliateFloatAllows(input.client, {
				currency: item.currency,
				sendMinor: input.amountMinor,
				floatMinor
			}))
		) {
			return refuse('Nothing was sent: the platform balance is below the float.');
		}
		try {
			const transfer = await createTransfer(
				input.client,
				{
					amount: input.amountMinor,
					currency: item.currency.toLowerCase(),
					destination: account.stripeAccountId,
					source_transaction: order.chargeId,
					metadata: {
						credit_id: item.id,
						credit_settled_before: String(item.settledMinor),
						source_charge: order.chargeId,
						...(item.sourceBatchId ? { batch_id: item.sourceBatchId } : {})
					}
				},
				{ ref: orderRef(order.orderId), kind: 'affiliate_transfer' },
				{
					idempotencyKey: `affiliate-credit:${item.id}:${item.settledMinor}:${input.amountMinor}:${order.chargeId}`
				}
			);
			transferId = transfer.id;
		} catch (error) {
			console.error(
				'[Affiliate credit] Transfer failed',
				item.id,
				redactSecrets(String((error as Error)?.message ?? error))
			);
			if (isDefinitiveStripeRefusal(error)) {
				await db
					.update(table.affiliateCreditItem)
					.set({ holdNote: encodeTransferFailure(error) })
					.where(eq(table.affiliateCreditItem.id, item.id));
				return refuse('Stripe refused this transfer, so nothing was paid. The credit stays held.');
			}
			return refuse('Stripe did not confirm the transfer. Try again; it will not be sent twice.');
		}
	}

	const recordedTransferId = transferId;
	return await db.transaction(async (tx) => {
		await lockAffiliateAccount(tx, item.affiliateId);
		const [fresh] = await tx
			.select()
			.from(table.affiliateCreditItem)
			.where(eq(table.affiliateCreditItem.id, item.id))
			.for('update');
		// Another request recorded this same payment first: nothing more to write.
		if (!fresh || fresh.settledMinor !== item.settledMinor) {
			return refuse('This credit was already updated. Reload to see it.');
		}
		const settledMinor = fresh.settledMinor + paidMinor;
		await tx
			.update(table.affiliateCreditItem)
			.set({
				settledMinor,
				status: settledMinor >= fresh.amountMinor ? 'paid' : 'held',
				holdNote: null,
				...(settledMinor >= fresh.amountMinor
					? { closedBy: input.actorId, closedReason: 'paid', closedAt: now }
					: {})
			})
			.where(eq(table.affiliateCreditItem.id, item.id));
		await tx
			.insert(table.payoutTransfer)
			.values({
				id: crypto.randomUUID(),
				kind: 'affiliate',
				batchId: item.sourceBatchId,
				stripeAccountId: account.stripeAccountId,
				amountMinor: paidMinor,
				currency: item.currency,
				status: 'succeeded',
				idempotencyKey: `affiliate-credit:${item.id}:${item.settledMinor}`,
				stripeTransferId: recordedTransferId,
				sourceTransaction: chargeId,
				approvedBy: input.actorId,
				approvedAt: now,
				createdAt: now,
				updatedAt: now
			})
			.onConflictDoNothing();
		return {
			ok: true as const,
			transferId: recordedTransferId,
			paidMinor,
			remainingMinor: fresh.amountMinor - settledMinor
		};
	});
}

/** "Write off credit": the affiliate is no longer owed it. Needs a reason; the item keeps who, why and when. */
export async function writeOffCredit(input: {
	creditId: string;
	expectedRemainingMinor: number;
	reason: string;
	actorId: string;
	now?: Date;
}): Promise<HoldResult> {
	const reason = input.reason.trim().replace(/\s+/g, ' ').slice(0, 200);
	if (reason.length < 3) return refuse('Say why this credit is written off.');
	const now = input.now ?? new Date();
	return await db.transaction(async (tx) => {
		const [item] = await tx
			.select()
			.from(table.affiliateCreditItem)
			.where(eq(table.affiliateCreditItem.id, input.creditId))
			.for('update');
		if (!item || item.status !== 'held') return refuse('This credit is not held.');
		await lockAffiliateAccount(tx, item.affiliateId);
		if (item.amountMinor - item.settledMinor !== input.expectedRemainingMinor) {
			return refuse('The credit changed since this page loaded. Reload and decide again.');
		}
		await tx
			.update(table.affiliateCreditItem)
			.set({
				settledMinor: item.amountMinor,
				status: 'written_off',
				closedBy: input.actorId,
				closedReason: reason,
				closedAt: now
			})
			.where(eq(table.affiliateCreditItem.id, item.id));
		return { ok: true as const };
	});
}
