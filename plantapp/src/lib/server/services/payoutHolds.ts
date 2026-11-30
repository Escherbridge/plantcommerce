// Admin decisions that release held affiliate money. Rules and what each records: src/lib/server/AGENTS.md "Held money".
import { and, desc, eq, inArray, like, ne, not, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { encodeTransferFailure, redactSecrets } from '$lib/server/logRedaction';
import { createTransfer, orderRef } from '$lib/server/stripeBrand';
import { AffiliateCommissionService } from './affiliateCommission';
import { formatMinor } from './ledgerBuckets';
import { readOptionalMinor } from './payoutExecution';
import {
	affiliateBalanceMinor,
	affiliateFloatAllows,
	listTransfersByMetadata,
	openPlannedCreditMinor,
	payApprovedAffiliateBatch,
	type AffiliateTransferClient,
	type FoundTransfer
} from './payoutJobs';
import { isDefinitiveStripeRefusal } from './refundCore';

export type HoldResult<T = Record<never, never>> =
	| ({ ok: true } & T)
	| { ok: false; message: string };
const refuse = (message: string) => ({ ok: false as const, message });

export const CREDIT_HOLD = 'credit_unbound_manual_review';
/** An in-flight credit payment whose recorded destination is no longer the affiliate's payout account. */
export const CREDIT_DESTINATION_HOLD = 'credit_destination_changed_manual_review';
/** Stripe holds a transfer for an attempt that is larger than what the item still owes. */
export const CREDIT_AMOUNT_HOLD = 'credit_amount_mismatch_manual_review';
const REVIEW_KEY = (batchId: string) => `affiliate-batch:${batchId}:review`;
/** The Stripe key and the payout_transfer key of one credit payment attempt: never the amount or the charge. */
export const creditAttemptKey = (creditId: string, attempt: number) =>
	`affiliate-credit:${creditId}:${attempt}`;
/** Same lease as batch claims: an attempt started less than two minutes ago belongs to a live request. */
const STALE_ATTEMPT_SQL = sql`now() - interval '2 minutes'`;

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

async function activeAccount(executor: any, affiliateId: number): Promise<string | null> {
	const [account] = await executor
		.select({ stripeAccountId: table.payoutAccount.stripeAccountId })
		.from(table.payoutAccount)
		.where(
			and(
				eq(table.payoutAccount.affiliateId, affiliateId),
				eq(table.payoutAccount.transfersActive, true)
			)
		)
		.limit(1);
	return account?.stripeAccountId ?? null;
}

/** In-flight credit payments for an affiliate and currency (optionally excluding one item): sum and count. */
async function creditPaymentsInFlight(
	executor: any,
	affiliateId: number,
	currency: string,
	exceptCreditId?: string
): Promise<{ count: number; amountMinor: number }> {
	const [row] = await executor
		.select({
			count: sql<string>`count(*)`,
			total: sql<string>`COALESCE(SUM(${table.affiliateCreditPayment.amountMinor}), 0)`
		})
		.from(table.affiliateCreditPayment)
		.innerJoin(
			table.affiliateCreditItem,
			eq(table.affiliateCreditItem.id, table.affiliateCreditPayment.creditId)
		)
		.where(
			and(
				eq(table.affiliateCreditItem.affiliateId, affiliateId),
				eq(table.affiliateCreditItem.currency, currency),
				eq(table.affiliateCreditPayment.status, 'sending'),
				exceptCreditId ? ne(table.affiliateCreditItem.id, exceptCreditId) : undefined
			)
		);
	return { count: Number(row?.count ?? 0), amountMinor: Number(row?.total ?? 0) };
}

/** Mark every unpaid commission of a batch paid (one idempotent event each). */
async function markBatchCommissionsPaid(
	tx: any,
	batchId: string,
	payoutId: string,
	causationReference: string,
	now: Date
) {
	const lines: { commissionId: string }[] = await tx
		.select({ commissionId: table.affiliatePayoutBatchLine.commissionId })
		.from(table.affiliatePayoutBatchLine)
		.where(eq(table.affiliatePayoutBatchLine.batchId, batchId));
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
			payoutId,
			causationReference,
			now
		});
	}
}

/**
 * Reconcile a claimed batch with Stripe before a person decides on it: every transfer Stripe holds for the batch, at
 * every destination it may have used, is recorded as a succeeded leg with its ACTUAL amount. Returns what Stripe (or an
 * earlier recorded leg) already sent. Throws if Stripe cannot be read. Credit payments (`credit_id`) are never counted.
 */
async function reconcileBatchLegs(
	tx: any,
	client: AffiliateTransferClient,
	batch: { id: string; currency: string; sendStripeAccountId: string | null },
	payout: { id: string; affiliateId: number },
	now: Date
): Promise<{ sentMinor: number; wholeBatch: boolean }> {
	const recorded: {
		stripeAccountId: string | null;
		stripeTransferId: string | null;
		amountMinor: number;
	}[] = await tx
		.select({
			stripeAccountId: table.payoutTransfer.stripeAccountId,
			stripeTransferId: table.payoutTransfer.stripeTransferId,
			amountMinor: table.payoutTransfer.amountMinor
		})
		.from(table.payoutTransfer)
		.where(
			and(
				eq(table.payoutTransfer.batchId, batch.id),
				eq(table.payoutTransfer.kind, 'affiliate'),
				eq(table.payoutTransfer.channel, 'stripe'),
				like(table.payoutTransfer.idempotencyKey, `affiliate-batch:${batch.id}%`),
				not(like(table.payoutTransfer.idempotencyKey, '%:review'))
			)
		);
	const accounts: { stripeAccountId: string | null }[] = await tx
		.select({ stripeAccountId: table.payoutAccount.stripeAccountId })
		.from(table.payoutAccount)
		.where(eq(table.payoutAccount.affiliateId, payout.affiliateId));
	const destinations = new Set<string>(
		[
			batch.sendStripeAccountId,
			...recorded.map((row) => row.stripeAccountId),
			...accounts.map((row) => row.stripeAccountId)
		].filter((value): value is string => Boolean(value))
	);
	const found = new Map<string, FoundTransfer & { destination: string }>();
	for (const destination of destinations) {
		const hits = await listTransfersByMetadata(client, {
			destination,
			key: 'batch_id',
			value: batch.id,
			excludeKeys: ['credit_id']
		});
		for (const hit of hits) found.set(hit.id, { ...hit, destination });
	}
	for (const transfer of found.values()) {
		const charge = transfer.metadata?.source_charge;
		const key = charge ? `affiliate-batch:${batch.id}:${charge}` : `affiliate-batch:${batch.id}`;
		await tx
			.insert(table.payoutTransfer)
			.values({
				id: crypto.randomUUID(),
				kind: 'affiliate',
				batchId: batch.id,
				payoutId: payout.id,
				stripeAccountId: transfer.destination,
				amountMinor: transfer.amount,
				currency: batch.currency,
				status: 'succeeded',
				idempotencyKey: key,
				stripeTransferId: transfer.id,
				sourceTransaction: charge ?? null,
				createdAt: now,
				updatedAt: sql`now()`
			})
			.onConflictDoUpdate({
				target: table.payoutTransfer.idempotencyKey,
				set: {
					status: 'succeeded',
					stripeTransferId: transfer.id,
					stripeAccountId: transfer.destination,
					amountMinor: transfer.amount,
					failureReason: null,
					updatedAt: sql`now()`
				}
			});
	}
	// Union by transfer id: a leg recorded earlier but not listed now still counts as sent (never resend it).
	let sentMinor = [...found.values()].reduce((sum, transfer) => sum + transfer.amount, 0);
	const seen = new Set(found.keys());
	for (const row of recorded) {
		if (row.stripeTransferId && !seen.has(row.stripeTransferId)) {
			seen.add(row.stripeTransferId);
			sentMinor += row.amountMinor;
		}
	}
	return {
		sentMinor,
		wholeBatch: [...found.values()].some((transfer) => !transfer.metadata?.source_charge)
	};
}

/**
 * "Release commissions, set credit aside": the batch's credit becomes its own held item (still owed, still visible) and
 * the batch, now commission-only, goes through the normal send. An `approved` batch is split as planned. A `sending`
 * batch (claimed before the credit hold was raised) is first reconciled with Stripe; if what Stripe already holds
 * covers its commissions, it closes `paid` here, otherwise its missing legs are resumed.
 */
export async function splitCreditFromBatch(input: {
	batchId: string;
	expectedCreditMinor: number;
	actorId: string;
	client?: AffiliateTransferClient | null;
	source?: Record<string, string | undefined>;
	now?: Date;
}): Promise<HoldResult<{ creditItemId: string | null; batchStatus: string }>> {
	const now = input.now ?? new Date();
	let done: HoldResult<{ creditItemId: string | null; batchStatus: string }>;
	try {
		done = await db.transaction(async (tx) => {
			const [batch] = await tx
				.select()
				.from(table.affiliatePayoutBatch)
				.where(eq(table.affiliatePayoutBatch.id, input.batchId))
				.for('update');
			if (!batch || (batch.status !== 'approved' && batch.status !== 'sending'))
				return refuse('This batch is not waiting to be sent.');
			const hold = await openHold(tx, batch.id);
			if (hold?.reason !== CREDIT_HOLD) return refuse('This batch is not held for credit.');
			const payout = await batchAffiliate(tx, batch.id);
			if (!payout) return refuse('This batch has no affiliate.');
			await lockAffiliateAccount(tx, payout.affiliateId);
			if ((await creditPaymentsInFlight(tx, payout.affiliateId, batch.currency)).count > 0) {
				return refuse(
					'A credit payment to this affiliate is in flight. Finish it on the credit below first.'
				);
			}
			const creditMinor =
				batch.status === 'approved' ? batch.creditPlannedMinor : batch.creditAppliedMinor;
			if (creditMinor <= 0 || creditMinor !== input.expectedCreditMinor) {
				return refuse('The credit changed since this page loaded. Reload and decide again.');
			}
			const insertItem = async (amountMinor: number) => {
				if (amountMinor <= 0) return null;
				const creditItemId = crypto.randomUUID();
				await tx.insert(table.affiliateCreditItem).values({
					id: creditItemId,
					affiliateId: payout.affiliateId,
					currency: batch.currency,
					amountMinor,
					sourceBatchId: batch.id,
					createdBy: input.actorId,
					createdAt: now
				});
				return creditItemId;
			};

			if (batch.status === 'approved') {
				const remainingMinor = batch.totalMinor - creditMinor;
				const creditItemId = await insertItem(creditMinor);
				const batchStatus = remainingMinor > 0 ? 'approved' : 'skipped';
				await tx
					.update(table.affiliatePayoutBatch)
					.set({
						totalMinor: remainingMinor,
						creditPlannedMinor: 0,
						status: batchStatus,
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
				return { ok: true as const, creditItemId, batchStatus };
			}

			// `sending`: the credit is already applied to the affiliate's balance; reconcile before moving it.
			if (!input.client) {
				return refuse('Stripe cannot be read, so nothing was changed. Turn affiliate payouts on.');
			}
			const { sentMinor } = await reconcileBatchLegs(tx, input.client, batch, payout, now);
			const commissionsMinor = Math.max((batch.sendAmountMinor ?? 0) - creditMinor, 0);
			if (sentMinor >= commissionsMinor) {
				// Stripe already holds the commissions; anything beyond them was credit that reached the affiliate.
				const creditSentMinor = Math.min(sentMinor - commissionsMinor, creditMinor);
				const creditItemId = await insertItem(creditMinor - creditSentMinor);
				await markBatchCommissionsPaid(
					tx,
					batch.id,
					payout.id,
					`batch:${batch.id}:reconciled:admin:${input.actorId}`,
					now
				);
				await tx
					.update(table.affiliatePayoutBatch)
					.set({
						totalMinor: batch.totalMinor - creditMinor + creditSentMinor,
						sendAmountMinor: commissionsMinor + creditSentMinor,
						creditAppliedMinor: creditSentMinor,
						creditPlannedMinor: creditSentMinor,
						status: 'paid',
						blockedReason: null,
						blockedAt: null
					})
					.where(eq(table.affiliatePayoutBatch.id, batch.id));
				await closeHold(
					tx,
					hold.id,
					input.actorId,
					`credit_set_aside;item=${creditItemId};sent=${sentMinor};by=${input.actorId}`
				);
				return { ok: true as const, creditItemId, batchStatus: 'paid' };
			}
			const creditItemId = await insertItem(creditMinor);
			await tx
				.update(table.affiliatePayoutBatch)
				.set({
					totalMinor: batch.totalMinor - creditMinor,
					sendAmountMinor: commissionsMinor,
					creditAppliedMinor: 0,
					creditPlannedMinor: 0,
					// Resumable at once: the next send finds the legs Stripe holds and sends only the missing ones.
					sendStartedAt: null,
					blockedReason: null,
					blockedAt: null
				})
				.where(eq(table.affiliatePayoutBatch.id, batch.id));
			await closeHold(
				tx,
				hold.id,
				input.actorId,
				`credit_set_aside;item=${creditItemId};sent=${sentMinor};by=${input.actorId}`
			);
			return { ok: true as const, creditItemId, batchStatus: 'sending' };
		});
	} catch (error) {
		console.error(
			'[Affiliate credit] Split failed',
			input.batchId,
			redactSecrets(String((error as Error)?.message ?? error))
		);
		return refuse('Stripe could not be read, so nothing was changed. Try again.');
	}
	if (!done.ok) return done;
	if ((done.batchStatus === 'approved' || done.batchStatus === 'sending') && input.client) {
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

/**
 * "Mark settled outside Stripe": under the batch lock, record every leg Stripe already holds, then settle only what is
 * still unsent. The admin confirms that exact amount; it is recorded as a `payout_transfer` row with channel
 * `outside_stripe` (never a Stripe transfer) and the admin id. Refuses when Stripe cannot be read.
 */
export async function settleBatchOutsideStripe(input: {
	batchId: string;
	expectedAmountMinor: number;
	reason: string;
	actorId: string;
	client: AffiliateTransferClient | null;
	now?: Date;
}): Promise<HoldResult<{ unsentMinor: number; stripeMinor: number }>> {
	const reason = input.reason.trim().replace(/\s+/g, ' ').slice(0, 200);
	if (reason.length < 3) return refuse('Say why this was settled outside Stripe.');
	const client = input.client;
	if (!client) {
		return refuse(
			'Stripe cannot be read, so nothing was settled: what was already sent must be checked first.'
		);
	}
	const now = input.now ?? new Date();
	try {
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
			if (batch.status !== 'sending') {
				return refuse(
					'Only a batch that was claimed and then refused can be settled outside Stripe.'
				);
			}
			const payout = await batchAffiliate(tx, batch.id);
			if (!payout) return refuse('This batch has no affiliate.');
			await lockAffiliateAccount(tx, payout.affiliateId);
			// Reconcile first: legs Stripe holds are recorded (and committed even if the admin must confirm again).
			const { sentMinor } = await reconcileBatchLegs(tx, client, batch, payout, now);
			const unsentMinor = Math.max((batch.sendAmountMinor ?? batch.totalMinor) - sentMinor, 0);
			if (unsentMinor !== input.expectedAmountMinor) {
				return refuse(
					`Stripe already holds ${formatMinor(sentMinor)} for this batch, now recorded. Still unsent: ${formatMinor(unsentMinor)}. Reload and confirm that amount.`
				);
			}
			if (unsentMinor > 0) {
				await tx.insert(table.payoutTransfer).values({
					id: crypto.randomUUID(),
					kind: 'affiliate',
					channel: 'outside_stripe',
					batchId: batch.id,
					payoutId: payout.id,
					amountMinor: unsentMinor,
					currency: batch.currency,
					status: 'succeeded',
					failureReason: `settled_outside_stripe;reason=${reason}`.slice(0, 400),
					idempotencyKey: `affiliate-batch:${batch.id}:outside`,
					approvedBy: input.actorId,
					approvedAt: now,
					createdAt: now,
					updatedAt: now
				});
			}
			await markBatchCommissionsPaid(
				tx,
				batch.id,
				payout.id,
				`batch:${batch.id}:settled-outside-stripe:admin:${input.actorId}`,
				now
			);
			await tx
				.update(table.affiliatePayoutBatch)
				.set({ status: 'paid', blockedReason: null, blockedAt: null })
				.where(eq(table.affiliatePayoutBatch.id, batch.id));
			await closeHold(
				tx,
				hold.id,
				input.actorId,
				`settled_outside_stripe;outside=${unsentMinor};stripe=${sentMinor};reason=${reason}`
			);
			return { ok: true as const, unsentMinor, stripeMinor: sentMinor };
		});
	} catch (error) {
		console.error(
			'[Affiliate batch] Settle failed',
			input.batchId,
			redactSecrets(String((error as Error)?.message ?? error))
		);
		return refuse(
			'Stripe could not be read, so nothing was settled. Try again once Stripe answers.'
		);
	}
}

/** The affiliate's own orders in a currency with a captured charge that is not fully refunded. */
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
				eq(table.affiliateCommissionLedger.currency, currency),
				ne(table.order.status, 'refunded')
			)
		)
		.orderBy(desc(table.order.id));
	return rows.flatMap((row) =>
		row.chargeId
			? [{ orderId: row.orderId, orderNumber: row.orderNumber, chargeId: row.chargeId }]
			: []
	);
}

type CreditItem = typeof table.affiliateCreditItem.$inferSelect;
type CreditPayment = typeof table.affiliateCreditPayment.$inferSelect;
type PaymentRequest = {
	orderId: number;
	amountMinor: number;
	expectedRemainingMinor: number;
	/** The last four characters of the destination the admin confirmed; a different account refuses. */
	expectedDestinationLast4?: string;
};
const owedOn = (item: CreditItem) => item.amountMinor - item.settledMinor - item.writtenOffMinor;
const lastFour = (accountId: string) => accountId.slice(-4);

/**
 * Every rule a new payment must pass, read from one state (the claim runs it under the item and account locks).
 * The cap is the smaller of what the item still owes and what the affiliate is owed now (a clawback after the split
 * shrinks it), minus other items' payments in flight.
 */
async function checkPayment(
	executor: any,
	item: CreditItem,
	request: PaymentRequest
): Promise<
	HoldResult<{
		order: { orderId: number; orderNumber: string; chargeId: string };
		destination: string;
	}>
> {
	const remainingMinor = owedOn(item);
	if (remainingMinor !== request.expectedRemainingMinor) {
		return refuse('The credit changed since this page loaded. Reload and decide again.');
	}
	if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
		return refuse('Enter an amount to pay, more than zero, in dollars and cents.');
	}
	if (request.amountMinor > remainingMinor) {
		return refuse(`That is more than the credit still owed (${formatMinor(remainingMinor)}).`);
	}
	const balanceMinor = await affiliateBalanceMinor(executor, item.affiliateId, item.currency);
	const plannedByBatchesMinor = await openPlannedCreditMinor(
		executor,
		item.affiliateId,
		item.currency,
		undefined,
		{ includeItems: false }
	);
	const inFlight = await creditPaymentsInFlight(executor, item.affiliateId, item.currency, item.id);
	const owedNowMinor = Math.max(-balanceMinor - plannedByBatchesMinor - inFlight.amountMinor, 0);
	if (request.amountMinor > owedNowMinor) {
		return refuse(
			`The affiliate is owed ${formatMinor(owedNowMinor)} now (a commission was clawed back since the credit was set aside). Pay at most that, or write off the rest.`
		);
	}
	const order = (await creditEligibleOrders(executor, item.affiliateId, item.currency)).find(
		(row) => row.orderId === request.orderId
	);
	if (!order) {
		return refuse(
			"Choose one of this affiliate's funded orders in the same currency that is not fully refunded."
		);
	}
	const destination = await activeAccount(executor, item.affiliateId);
	if (!destination) return refuse('The affiliate has no active payout account.');
	if (
		request.expectedDestinationLast4 !== undefined &&
		lastFour(destination) !== request.expectedDestinationLast4
	) {
		return refuse('The payout account changed since you checked. Review the payment again.');
	}
	return { ok: true as const, order, destination };
}

async function loadInFlight(executor: any, creditId: string): Promise<CreditPayment | undefined> {
	const [payment] = await executor
		.select()
		.from(table.affiliateCreditPayment)
		.where(
			and(
				eq(table.affiliateCreditPayment.creditId, creditId),
				eq(table.affiliateCreditPayment.status, 'sending')
			)
		)
		.limit(1);
	return payment;
}

async function orderNumberOf(orderId: number): Promise<string> {
	const [row] = await db
		.select({ orderNumber: table.order.orderNumber })
		.from(table.order)
		.where(eq(table.order.id, orderId))
		.limit(1);
	return row?.orderNumber ?? String(orderId);
}

/** What the confirm step shows: exactly what would be sent, checked by the same rules as the claim. */
export async function previewCreditPayment(input: PaymentRequest & { creditId: string }): Promise<
	HoldResult<{
		amountMinor: number;
		currency: string;
		orderId: number;
		orderNumber: string;
		destinationLast4: string;
		expectedRemainingMinor: number;
	}>
> {
	const [item] = await db
		.select()
		.from(table.affiliateCreditItem)
		.where(eq(table.affiliateCreditItem.id, input.creditId))
		.limit(1);
	if (!item || item.status !== 'held') return refuse('This credit is not held.');
	const inFlight = await loadInFlight(db, item.id);
	if (inFlight) {
		return refuse(
			`A payment of ${formatMinor(inFlight.amountMinor)} is already in flight for this credit. It must finish (or be cancelled) before a new one.`
		);
	}
	const checked = await checkPayment(db, item, input);
	if (!checked.ok) return checked;
	return {
		ok: true as const,
		amountMinor: input.amountMinor,
		currency: item.currency,
		orderId: checked.order.orderId,
		orderNumber: checked.order.orderNumber,
		destinationLast4: lastFour(checked.destination),
		expectedRemainingMinor: input.expectedRemainingMinor
	};
}

type PayResult = HoldResult<{
	transferId: string;
	paidMinor: number;
	remainingMinor: number;
	/** True when an earlier in-flight attempt was finished instead of the payment this request named. */
	resumed: boolean;
}>;
type SendContext = {
	client: AffiliateTransferClient;
	floatMinor: number;
	actorId: string;
	now: Date;
	resumed: boolean;
};

/**
 * "Pay credit against an order", claim-then-send (outbox-style): CLAIM an attempt row under the item lock before any
 * Stripe call, SEND under `affiliate-credit:<creditId>:<attempt>` with the attempt's own parameters, RECORD under the
 * item lock. An attempt already in flight is finished first (RESUME) and the request's amount and order are not used.
 */
export async function payCreditItem(
	input: PaymentRequest & {
		creditId: string;
		actorId: string;
		client: AffiliateTransferClient;
		source: Record<string, string | undefined>;
		now?: Date;
	}
): Promise<PayResult> {
	const now = input.now ?? new Date();
	const floatMinor = readOptionalMinor(input.source, 'AFFILIATE_PAYOUT_FLOAT_MINOR');
	if (floatMinor === null) return refuse('Nothing was sent: the platform float is not set.');
	const context = { client: input.client, floatMinor, actorId: input.actorId, now };

	const pending = await loadInFlight(db, input.creditId);
	if (pending) return await resumeAttempt(pending, { ...context, resumed: true });

	const [preview] = await db
		.select()
		.from(table.affiliateCreditItem)
		.where(eq(table.affiliateCreditItem.id, input.creditId))
		.limit(1);
	if (!preview || preview.status !== 'held') return refuse('This credit is not held.');
	if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
		return refuse('Enter an amount to pay, more than zero, in dollars and cents.');
	}
	// Read-only balance check before claiming, so a low balance does not leave an attempt in flight.
	if (
		!(await affiliateFloatAllows(input.client, {
			currency: preview.currency,
			sendMinor: input.amountMinor,
			floatMinor
		}))
	) {
		return refuse('Nothing was sent: the platform balance is below the float.');
	}

	// CLAIM: the item lock serializes every decision on this credit; the attempt row exists before Stripe is called.
	const claimed = await db.transaction(
		async (tx): Promise<HoldResult<{ payment: CreditPayment; fresh: boolean }>> => {
			const [item] = await tx
				.select()
				.from(table.affiliateCreditItem)
				.where(eq(table.affiliateCreditItem.id, input.creditId))
				.for('update');
			if (!item || item.status !== 'held') return refuse('This credit is not held.');
			const inFlight = await loadInFlight(tx, item.id);
			if (inFlight) return { ok: true as const, payment: inFlight, fresh: false };
			await lockAffiliateAccount(tx, item.affiliateId);
			const checked = await checkPayment(tx, item, input);
			if (!checked.ok) return checked;
			const [last] = await tx
				.select({
					attempt: sql<number>`COALESCE(MAX(${table.affiliateCreditPayment.attempt}), 0)::int`
				})
				.from(table.affiliateCreditPayment)
				.where(eq(table.affiliateCreditPayment.creditId, item.id));
			const [payment] = await tx
				.insert(table.affiliateCreditPayment)
				.values({
					id: crypto.randomUUID(),
					creditId: item.id,
					attempt: Number(last?.attempt ?? 0) + 1,
					status: 'sending',
					amountMinor: input.amountMinor,
					currency: item.currency,
					orderId: checked.order.orderId,
					sourceCharge: checked.order.chargeId,
					destination: checked.destination,
					createdBy: input.actorId,
					createdAt: now,
					startedAt: sql`now()`
				})
				.returning();
			return { ok: true as const, payment, fresh: true };
		}
	);
	if (!claimed.ok) return claimed;
	if (!claimed.fresh) return await resumeAttempt(claimed.payment, { ...context, resumed: true });
	return await sendAttempt(claimed.payment, { ...context, resumed: false });
}

/** Release the lease so the next request may resume the attempt at once. */
async function releaseLease(paymentId: string, set: Partial<CreditPayment> = {}) {
	await db
		.update(table.affiliateCreditPayment)
		.set({ ...set, startedAt: null })
		.where(
			and(
				eq(table.affiliateCreditPayment.id, paymentId),
				eq(table.affiliateCreditPayment.status, 'sending')
			)
		);
}

/** The transfer Stripe holds for this attempt at its RECORDED destination (credit_id + credit_attempt), if any. */
async function findAttemptTransfer(
	client: AffiliateTransferClient,
	payment: CreditPayment
): Promise<FoundTransfer | undefined> {
	const hits = await listTransfersByMetadata(client, {
		destination: payment.destination,
		key: 'credit_id',
		value: payment.creditId,
		excludeKeys: ['batch_id']
	});
	return hits.find((transfer) => transfer.metadata?.credit_attempt === String(payment.attempt));
}

/** RESUME: finish an attempt left in flight. Find first at the recorded destination, then re-send the same attempt. */
async function resumeAttempt(payment: CreditPayment, context: SendContext): Promise<PayResult> {
	// Lease (same rule as batch claims): only a stale attempt is taken over, and only one caller wins the UPDATE.
	const taken = await db
		.update(table.affiliateCreditPayment)
		.set({ startedAt: sql`now()` })
		.where(
			and(
				eq(table.affiliateCreditPayment.id, payment.id),
				eq(table.affiliateCreditPayment.status, 'sending'),
				sql`(${table.affiliateCreditPayment.startedAt} IS NULL OR ${table.affiliateCreditPayment.startedAt} < ${STALE_ATTEMPT_SQL})`
			)
		)
		.returning({ id: table.affiliateCreditPayment.id });
	const described = `${formatMinor(payment.amountMinor)} against order ${await orderNumberOf(payment.orderId)}`;
	if (taken.length === 0) {
		return refuse(
			`A payment of ${described} is already in progress for this credit, so nothing new was sent. Reload in a few minutes.`
		);
	}
	let found: FoundTransfer | undefined;
	try {
		found = await findAttemptTransfer(context.client, payment);
	} catch {
		await releaseLease(payment.id);
		return refuse('Stripe could not be read, so nothing was sent. Try again.');
	}
	if (found) return await recordAttempt(payment, found.id, found.amount, context);
	if (payment.reviewReason) {
		await releaseLease(payment.id);
		return refuse(
			`The payment of ${described} is held for review: the affiliate's payout account changed after it started. Check Stripe, then cancel the attempt.`
		);
	}
	const [item] = await db
		.select()
		.from(table.affiliateCreditItem)
		.where(eq(table.affiliateCreditItem.id, payment.creditId))
		.limit(1);
	const current = item ? await activeAccount(db, item.affiliateId) : null;
	if (current !== payment.destination) {
		// Destination rule: never re-send an in-flight attempt anywhere but where it may already have gone.
		await releaseLease(payment.id, { reviewReason: CREDIT_DESTINATION_HOLD });
		await db
			.update(table.affiliateCreditItem)
			.set({ holdNote: CREDIT_DESTINATION_HOLD })
			.where(eq(table.affiliateCreditItem.id, payment.creditId));
		return refuse(
			`Nothing was sent: the affiliate's payout account changed while a payment of ${described} was in flight. Check Stripe, then cancel the attempt.`
		);
	}
	return await sendAttempt(payment, context);
}

/** SEND: the persisted attempt, under its own key. A definitive refusal ends it; anything else leaves it in flight. */
async function sendAttempt(payment: CreditPayment, context: SendContext): Promise<PayResult> {
	const [item] = await db
		.select({
			affiliateId: table.affiliateCreditItem.affiliateId,
			sourceBatchId: table.affiliateCreditItem.sourceBatchId
		})
		.from(table.affiliateCreditItem)
		.where(eq(table.affiliateCreditItem.id, payment.creditId))
		.limit(1);
	if (context.resumed) {
		if (
			!(await affiliateFloatAllows(context.client, {
				currency: payment.currency,
				sendMinor: payment.amountMinor,
				floatMinor: context.floatMinor
			}))
		) {
			await releaseLease(payment.id);
			return refuse(
				`Nothing was sent: the platform balance is below the float. The payment of ${formatMinor(payment.amountMinor)} stays in flight and is retried next time.`
			);
		}
	}
	let transfer: { id: string; amount?: number };
	try {
		transfer = await createTransfer(
			context.client,
			{
				amount: payment.amountMinor,
				currency: payment.currency.toLowerCase(),
				destination: payment.destination,
				source_transaction: payment.sourceCharge,
				metadata: {
					credit_id: payment.creditId,
					credit_attempt: String(payment.attempt),
					source_charge: payment.sourceCharge,
					affiliate_id: String(item?.affiliateId ?? ''),
					// Never `batch_id`: a batch resume adopts transfers carrying its batch_id.
					...(item?.sourceBatchId ? { source_batch_id: item.sourceBatchId } : {})
				}
			},
			{ ref: orderRef(payment.orderId), kind: 'affiliate_transfer' },
			{ idempotencyKey: creditAttemptKey(payment.creditId, payment.attempt) }
		);
	} catch (error) {
		console.error(
			'[Affiliate credit] Transfer failed',
			payment.creditId,
			redactSecrets(String((error as Error)?.message ?? error))
		);
		const failure = encodeTransferFailure(error);
		if (isDefinitiveStripeRefusal(error)) {
			await db.transaction(async (tx) => {
				await tx
					.update(table.affiliateCreditPayment)
					.set({ status: 'failed', failureReason: failure, closedAt: context.now, startedAt: null })
					.where(
						and(
							eq(table.affiliateCreditPayment.id, payment.id),
							eq(table.affiliateCreditPayment.status, 'sending')
						)
					);
				await tx
					.update(table.affiliateCreditItem)
					.set({ holdNote: failure })
					.where(eq(table.affiliateCreditItem.id, payment.creditId));
			});
			return refuse(
				'Stripe refused this transfer, so nothing was paid. The credit stays held; you can try again.'
			);
		}
		await releaseLease(payment.id, { failureReason: failure });
		return refuse(
			`Stripe did not confirm the transfer. Try again: the same payment of ${formatMinor(payment.amountMinor)} is retried, never a second one.`
		);
	}
	return await recordAttempt(
		payment,
		transfer.id,
		typeof transfer.amount === 'number' ? transfer.amount : payment.amountMinor,
		context
	);
}

/** RECORD: under the item lock, the transfer's actual amount is added to what was sent and the attempt closes. */
async function recordAttempt(
	payment: CreditPayment,
	transferId: string,
	sentMinor: number,
	context: SendContext
): Promise<PayResult> {
	return await db.transaction(async (tx): Promise<PayResult> => {
		const [item] = await tx
			.select()
			.from(table.affiliateCreditItem)
			.where(eq(table.affiliateCreditItem.id, payment.creditId))
			.for('update');
		const [fresh] = await tx
			.select()
			.from(table.affiliateCreditPayment)
			.where(eq(table.affiliateCreditPayment.id, payment.id))
			.for('update');
		if (!item || !fresh) return refuse('This credit no longer exists.');
		if (fresh.status === 'succeeded') {
			// Another request recorded this same attempt first: report it, write nothing.
			return {
				ok: true as const,
				transferId: fresh.stripeTransferId ?? transferId,
				paidMinor: fresh.sentMinor ?? sentMinor,
				remainingMinor: owedOn(item),
				resumed: context.resumed
			};
		}
		if (fresh.status !== 'sending') {
			return refuse('This payment attempt was already closed. Reload to see the credit.');
		}
		await lockAffiliateAccount(tx, item.affiliateId);
		const owedMinor = owedOn(item);
		if (sentMinor > owedMinor) {
			await tx
				.update(table.affiliateCreditPayment)
				.set({ reviewReason: CREDIT_AMOUNT_HOLD, stripeTransferId: transferId, startedAt: null })
				.where(eq(table.affiliateCreditPayment.id, payment.id));
			await tx
				.update(table.affiliateCreditItem)
				.set({ holdNote: CREDIT_AMOUNT_HOLD })
				.where(eq(table.affiliateCreditItem.id, item.id));
			return refuse(
				`Stripe holds a transfer of ${formatMinor(sentMinor)} for this attempt, more than the ${formatMinor(owedMinor)} still owed. Nothing was recorded; check it in Stripe.`
			);
		}
		const settledMinor = item.settledMinor + sentMinor;
		const remainingMinor = owedMinor - sentMinor;
		await tx
			.update(table.affiliateCreditItem)
			.set({
				settledMinor,
				status: remainingMinor > 0 ? 'held' : 'paid',
				holdNote: null,
				...(remainingMinor > 0
					? {}
					: { closedBy: context.actorId, closedReason: 'paid', closedAt: context.now })
			})
			.where(eq(table.affiliateCreditItem.id, item.id));
		await tx
			.update(table.affiliateCreditPayment)
			.set({
				status: 'succeeded',
				stripeTransferId: transferId,
				sentMinor,
				reviewReason: null,
				failureReason: null,
				startedAt: null,
				closedBy: context.actorId,
				closedAt: context.now
			})
			.where(eq(table.affiliateCreditPayment.id, payment.id));
		await tx
			.insert(table.payoutTransfer)
			.values({
				id: crypto.randomUUID(),
				kind: 'affiliate',
				// No batch id: this money is the credit item's, never the source batch's payout.
				batchId: null,
				stripeAccountId: payment.destination,
				amountMinor: sentMinor,
				currency: payment.currency,
				status: 'succeeded',
				idempotencyKey: creditAttemptKey(payment.creditId, payment.attempt),
				stripeTransferId: transferId,
				sourceTransaction: payment.sourceCharge,
				approvedBy: payment.createdBy,
				approvedAt: payment.createdAt,
				createdAt: context.now,
				updatedAt: context.now
			})
			.onConflictDoNothing();
		return {
			ok: true as const,
			transferId,
			paidMinor: sentMinor,
			remainingMinor,
			resumed: context.resumed
		};
	});
}

/**
 * Resolve an attempt held for review: cancelled only after a lookup at its RECORDED destination proves Stripe holds no
 * transfer for it. If one is found it is recorded as paid instead. The admin is kept on the attempt row.
 */
export async function cancelCreditAttempt(input: {
	creditId: string;
	expectedAttempt: number;
	actorId: string;
	client: AffiliateTransferClient | null;
	now?: Date;
}): Promise<HoldResult> {
	const now = input.now ?? new Date();
	const payment = await loadInFlight(db, input.creditId);
	if (!payment || !payment.reviewReason || payment.attempt !== input.expectedAttempt) {
		return refuse('No payment attempt on this credit is waiting for a decision. Reload.');
	}
	if (!input.client) {
		return refuse(
			'Stripe cannot be read, so the attempt was not cancelled. Turn affiliate payouts on.'
		);
	}
	let found: FoundTransfer | undefined;
	try {
		found = await findAttemptTransfer(input.client, payment);
	} catch {
		return refuse('Stripe could not be read, so the attempt was not cancelled. Try again.');
	}
	if (found) {
		const recorded = await recordAttempt(payment, found.id, found.amount, {
			client: input.client,
			floatMinor: 0,
			actorId: input.actorId,
			now,
			resumed: true
		});
		if (!recorded.ok) return recorded;
		return refuse(
			`Stripe holds a transfer of ${formatMinor(found.amount)} for this attempt at the recorded account, so it was recorded as paid, not cancelled.`
		);
	}
	return await db.transaction(async (tx) => {
		const [item] = await tx
			.select()
			.from(table.affiliateCreditItem)
			.where(eq(table.affiliateCreditItem.id, input.creditId))
			.for('update');
		const [fresh] = await tx
			.select()
			.from(table.affiliateCreditPayment)
			.where(eq(table.affiliateCreditPayment.id, payment.id))
			.for('update');
		if (!item || fresh?.status !== 'sending') {
			return refuse('This attempt was already closed. Reload to see the credit.');
		}
		await tx
			.update(table.affiliateCreditPayment)
			.set({
				status: 'cancelled',
				failureReason: `cancelled;no_transfer_at=${lastFour(payment.destination)};by=${input.actorId}`,
				closedBy: input.actorId,
				closedAt: now,
				startedAt: null
			})
			.where(eq(table.affiliateCreditPayment.id, payment.id));
		await tx
			.update(table.affiliateCreditItem)
			.set({ holdNote: null })
			.where(eq(table.affiliateCreditItem.id, item.id));
		return { ok: true as const };
	});
}

/** "Write off credit": the affiliate is no longer owed what remains. Refused while a payment is in flight. */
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
		if (await loadInFlight(tx, item.id)) {
			return refuse(
				'A payment of this credit is in flight. It must finish (or be cancelled) before the credit can be written off.'
			);
		}
		await lockAffiliateAccount(tx, item.affiliateId);
		const remainingMinor = owedOn(item);
		if (remainingMinor !== input.expectedRemainingMinor) {
			return refuse('The credit changed since this page loaded. Reload and decide again.');
		}
		await tx
			.update(table.affiliateCreditItem)
			.set({
				writtenOffMinor: item.writtenOffMinor + remainingMinor,
				status: 'written_off',
				closedBy: input.actorId,
				closedReason: reason,
				closedAt: now
			})
			.where(eq(table.affiliateCreditItem.id, item.id));
		return { ok: true as const };
	});
}

/** For the console: each held item's in-flight attempt, if any (state, amount, order, destination's last four). */
export async function creditAttemptsInFlight(creditIds: string[]): Promise<
	Map<
		string,
		{
			attempt: number;
			amountMinor: number;
			orderId: number;
			destinationLast4: string;
			reviewReason: string | null;
			failureReason: string | null;
		}
	>
> {
	const result = new Map();
	if (creditIds.length === 0) return result;
	const rows: CreditPayment[] = await db
		.select()
		.from(table.affiliateCreditPayment)
		.where(
			and(
				inArray(table.affiliateCreditPayment.creditId, creditIds),
				eq(table.affiliateCreditPayment.status, 'sending')
			)
		);
	for (const row of rows) {
		result.set(row.creditId, {
			attempt: row.attempt,
			amountMinor: row.amountMinor,
			orderId: row.orderId,
			destinationLast4: lastFour(row.destination),
			reviewReason: row.reviewReason,
			failureReason: row.failureReason
		});
	}
	return result;
}
