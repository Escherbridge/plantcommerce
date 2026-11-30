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
/** Lease: an attempt claimed or taken over less than ten minutes ago belongs to a live request (AGENTS.md "Held money"). */
const STALE_ATTEMPT_SQL = sql`now() - interval '10 minutes'`;
/** Cancel waits this long after the attempt's last Stripe send, far past a transfer create's worst case (about 61 s). */
const CANCEL_WAIT_MINUTES = 10;
/** Stripe holds a transfer for an attempt that was already closed (cancelled or failed): an admin decides. */
export const CREDIT_AFTER_CLOSE_HOLD = 'credit_transfer_after_close_manual_review';
/** Found by "Check for unrecorded transfers": a transfer with our metadata and no payout_transfer row. */
export const UNRECORDED_TRANSFER_HOLD = 'unrecorded_transfer_manual_review';
/** Prefix of the reason a resumed attempt fails with when the re-check under lock refuses it. */
export const RESUME_CHECK_FAILED = 'resume_check_failed';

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

type ListedTransfer = FoundTransfer & { destination: string };
/** Stripe's view of a batch, read BEFORE any database lock, plus the state it was read against. */
type BatchListing = { fingerprint: string; transfers: ListedTransfer[] };
/** Returned by a decision whose batch changed between the Stripe listing and the lock: list again. */
const LISTING_STALE = refuse('The batch changed while Stripe was being checked. Try again.');
const LISTING_ROUNDS = 3;

/**
 * The batch state a Stripe listing depends on: status, amounts, claimed destination, the legs already recorded and
 * every destination the batch may have used. Compared again under the lock; any difference means list again.
 */
async function batchFingerprint(
	executor: any,
	batchId: string
): Promise<{ fingerprint: string; destinations: string[] }> {
	const [batch] = await executor
		.select()
		.from(table.affiliatePayoutBatch)
		.where(eq(table.affiliatePayoutBatch.id, batchId))
		.limit(1);
	if (!batch) return { fingerprint: 'missing', destinations: [] };
	const payout = await batchAffiliate(executor, batchId);
	const recorded: { stripeAccountId: string | null; stripeTransferId: string | null }[] =
		await executor
			.select({
				stripeAccountId: table.payoutTransfer.stripeAccountId,
				stripeTransferId: table.payoutTransfer.stripeTransferId
			})
			.from(table.payoutTransfer)
			.where(
				and(
					eq(table.payoutTransfer.batchId, batchId),
					eq(table.payoutTransfer.kind, 'affiliate'),
					eq(table.payoutTransfer.channel, 'stripe'),
					like(table.payoutTransfer.idempotencyKey, `affiliate-batch:${batchId}%`),
					not(like(table.payoutTransfer.idempotencyKey, '%:review'))
				)
			);
	const accounts: { stripeAccountId: string | null }[] = payout
		? await executor
				.select({ stripeAccountId: table.payoutAccount.stripeAccountId })
				.from(table.payoutAccount)
				.where(eq(table.payoutAccount.affiliateId, payout.affiliateId))
		: [];
	const destinations = [
		...new Set(
			[
				batch.sendStripeAccountId,
				...recorded.map((row) => row.stripeAccountId),
				...accounts.map((row) => row.stripeAccountId)
			].filter((value): value is string => Boolean(value))
		)
	].sort();
	const fingerprint = JSON.stringify([
		batch.status,
		batch.sendAmountMinor,
		batch.sendStripeAccountId,
		batch.creditAppliedMinor,
		batch.sendLeaseToken,
		batch.sendStartedAt?.toISOString() ?? null,
		batch.sendLastSentAt?.toISOString() ?? null,
		recorded.map((row) => row.stripeTransferId ?? '').sort(),
		destinations
	]);
	return { fingerprint, destinations };
}

async function batchStatusOf(batchId: string): Promise<string | null> {
	const [row] = await db
		.select({ status: table.affiliatePayoutBatch.status })
		.from(table.affiliatePayoutBatch)
		.where(eq(table.affiliatePayoutBatch.id, batchId))
		.limit(1);
	return row?.status ?? null;
}

/** List every transfer carrying the batch's `batch_id` (and no `credit_id`) at each destination. No lock is held. */
async function listBatchTransfers(
	client: AffiliateTransferClient,
	batchId: string
): Promise<BatchListing> {
	const { fingerprint, destinations } = await batchFingerprint(db, batchId);
	const transfers = new Map<string, ListedTransfer>();
	for (const destination of destinations) {
		const hits = await listTransfersByMetadata(client, {
			destination,
			key: 'batch_id',
			value: batchId,
			excludeKeys: ['credit_id']
		});
		for (const hit of hits) transfers.set(hit.id, { ...hit, destination });
	}
	return { fingerprint, transfers: [...transfers.values()] };
}

/**
 * Reconcile a claimed batch with a listing taken before the lock: under the batch lock, if the batch state still
 * matches the listing, every listed transfer is recorded as a succeeded leg with its ACTUAL amount. Returns what Stripe
 * (or an earlier recorded leg) already sent, or null when the state moved and the listing must be taken again.
 */
async function reconcileBatchLegs(
	tx: any,
	listing: BatchListing,
	batch: { id: string; currency: string },
	payout: { id: string; affiliateId: number },
	now: Date
): Promise<{ sentMinor: number; wholeBatch: boolean } | null> {
	if ((await batchFingerprint(tx, batch.id)).fingerprint !== listing.fingerprint) return null;
	const recorded: { stripeTransferId: string | null; amountMinor: number }[] = await tx
		.select({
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
	const found = new Map(listing.transfers.map((transfer) => [transfer.id, transfer]));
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
	let done: HoldResult<{ creditItemId: string | null; batchStatus: string }> = LISTING_STALE;
	try {
		for (let round = 0; round < LISTING_ROUNDS && done === LISTING_STALE; round += 1) {
			// Stripe is read before any lock; the transaction re-checks the state the listing was taken against.
			const listing =
				input.client && (await batchStatusOf(input.batchId)) === 'sending'
					? await listBatchTransfers(input.client, input.batchId)
					: null;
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
				const splitWait = await batchSendWaitSeconds(tx, batch.id);
				if (splitWait > 0) return refuse(batchWaitMessage(splitWait));
				if (!input.client) {
					return refuse(
						'Stripe cannot be read, so nothing was changed. Turn affiliate payouts on.'
					);
				}
				const reconciled = listing
					? await reconcileBatchLegs(tx, listing, batch, payout, now)
					: null;
				if (!reconciled) return LISTING_STALE;
				const { sentMinor } = reconciled;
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
		}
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
		if (batch.status === 'sending') {
			const retryWait = await batchSendWaitSeconds(tx, batch.id);
			if (retryWait > 0) return refuse(batchWaitMessage(retryWait));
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
		for (let round = 0; round < LISTING_ROUNDS; round += 1) {
			// Stripe is read before any lock; the transaction re-checks the state the listing was taken against.
			const listing = await listBatchTransfers(client, input.batchId);
			const done: HoldResult<{ unsentMinor: number; stripeMinor: number }> = await db.transaction(
				async (tx) => {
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
					const settleWait = await batchSendWaitSeconds(tx, batch.id);
					if (settleWait > 0) return refuse(batchWaitMessage(settleWait));
					const payout = await batchAffiliate(tx, batch.id);
					if (!payout) return refuse('This batch has no affiliate.');
					await lockAffiliateAccount(tx, payout.affiliateId);
					// Reconcile first: legs Stripe holds are recorded (and committed even if the admin must confirm again).
					const reconciled = await reconcileBatchLegs(tx, listing, batch, payout, now);
					if (!reconciled) return LISTING_STALE;
					const { sentMinor } = reconciled;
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
				}
			);
			if (done !== LISTING_STALE) return done;
		}
		return LISTING_STALE;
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
	if (await hasOpenTransferHold(executor, item.id)) {
		return refuse(
			'Stripe holds a transfer for this credit that is not recorded. Decide on it first (Needs a decision).'
		);
	}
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
	const owedNow = await owedNowMinor(executor, item);
	if (request.amountMinor > owedNow) {
		return refuse(
			`The affiliate is owed ${formatMinor(owedNow)} now (a commission was clawed back since the credit was set aside). Pay at most that, or write off the rest.`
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

/** An open unrecorded-transfer hold on a credit item blocks every new payment and write-off on it. */
async function hasOpenTransferHold(executor: any, creditId: string): Promise<boolean> {
	const [hold] = await executor
		.select({ id: table.affiliateUnrecordedTransfer.id })
		.from(table.affiliateUnrecordedTransfer)
		.where(
			and(
				eq(table.affiliateUnrecordedTransfer.creditId, creditId),
				eq(table.affiliateUnrecordedTransfer.status, 'open')
			)
		)
		.limit(1);
	return Boolean(hold);
}

/** What the affiliate is owed now, minus credit planned by open batches and other items' payments in flight. */
async function owedNowMinor(executor: any, item: CreditItem): Promise<number> {
	const balanceMinor = await affiliateBalanceMinor(executor, item.affiliateId, item.currency);
	const plannedByBatchesMinor = await openPlannedCreditMinor(
		executor,
		item.affiliateId,
		item.currency,
		undefined,
		{ includeItems: false }
	);
	const inFlight = await creditPaymentsInFlight(executor, item.affiliateId, item.currency, item.id);
	return Math.max(-balanceMinor - plannedByBatchesMinor - inFlight.amountMinor, 0);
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
	/** The lease token this request holds; it sends only while the attempt still carries it. */
	leaseToken: string | null;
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
	const context = {
		client: input.client,
		floatMinor,
		actorId: input.actorId,
		now,
		leaseToken: null
	};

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
					startedAt: sql`now()`,
					leaseToken: crypto.randomUUID()
				})
				.returning();
			return { ok: true as const, payment, fresh: true };
		}
	);
	if (!claimed.ok) return claimed;
	if (!claimed.fresh) return await resumeAttempt(claimed.payment, { ...context, resumed: true });
	return await sendAttempt(claimed.payment, {
		...context,
		resumed: false,
		leaseToken: claimed.payment.leaseToken
	});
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
	const leaseToken = crypto.randomUUID();
	const taken = await db
		.update(table.affiliateCreditPayment)
		.set({ startedAt: sql`now()`, leaseToken })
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
	context = { ...context, leaseToken };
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
	const gate = await sendGate(payment, context);
	if (!gate.ok) return gate;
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

/**
 * The last step before Stripe, under the item, attempt and account locks. Fencing token: the request must still hold
 * the lease token on a `sending` attempt, so a request that was taken over never sends. A RESUMED attempt is checked
 * again (order still eligible, amount still owed now). Stamps `last_sent_at`, which nothing clears.
 */
async function sendGate(payment: CreditPayment, context: SendContext): Promise<HoldResult> {
	return await db.transaction(async (tx): Promise<HoldResult> => {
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
		if (
			!item ||
			fresh?.status !== 'sending' ||
			!context.leaseToken ||
			fresh.leaseToken !== context.leaseToken
		) {
			return refuse(
				'Another request took over this payment, so this one sent nothing. Reload to see the credit.'
			);
		}
		if (context.resumed) {
			await lockAffiliateAccount(tx, item.affiliateId);
			const order = (await creditEligibleOrders(tx, item.affiliateId, item.currency)).find(
				(row) => row.orderId === fresh.orderId && row.chargeId === fresh.sourceCharge
			);
			const owedNow = Math.min(owedOn(item), await owedNowMinor(tx, item));
			const problem = !order
				? 'order_not_eligible'
				: fresh.amountMinor > owedNow
					? `over_owed;owed=${owedNow}`
					: null;
			if (problem) {
				const failure = `${RESUME_CHECK_FAILED};${problem}`;
				await tx
					.update(table.affiliateCreditPayment)
					.set({ status: 'failed', failureReason: failure, closedAt: context.now, startedAt: null })
					.where(eq(table.affiliateCreditPayment.id, payment.id));
				await tx
					.update(table.affiliateCreditItem)
					.set({ holdNote: failure })
					.where(eq(table.affiliateCreditItem.id, item.id));
				return refuse(
					!order
						? 'Nothing was sent: the order this payment was claimed against can no longer fund it. The attempt is closed; start a new payment.'
						: `Nothing was sent: the affiliate is owed ${formatMinor(owedNow)} now, less than the ${formatMinor(fresh.amountMinor)} this payment claimed. The attempt is closed; start a new payment.`
				);
			}
		}
		await tx
			.update(table.affiliateCreditPayment)
			.set({ lastSentAt: sql`now()` })
			.where(eq(table.affiliateCreditPayment.id, payment.id));
		return { ok: true as const };
	});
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
			// Backstop: Stripe holds money for an attempt already closed. Keep it visible and block the item.
			await tx
				.insert(table.affiliateUnrecordedTransfer)
				.values({
					id: crypto.randomUUID(),
					stripeTransferId: transferId,
					affiliateId: item.affiliateId,
					currency: item.currency,
					amountMinor: sentMinor,
					destination: payment.destination,
					creditId: item.id,
					reason: CREDIT_AFTER_CLOSE_HOLD
				})
				.onConflictDoNothing();
			return refuse(
				`Stripe holds a transfer of ${formatMinor(sentMinor)} for a payment attempt that was already closed. It is held under Needs a decision.`
			);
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
	const wait = await cancelWaitSeconds(db, payment.id);
	if (wait > 0) return refuse(cancelWaitMessage(wait));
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
			resumed: true,
			leaseToken: null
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
		// A send stamped since the lookup re-opens the window.
		const waitNow = await cancelWaitSeconds(tx, payment.id);
		if (waitNow > 0) return refuse(cancelWaitMessage(waitNow));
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

/** Seconds until the cancel window after the attempt's last Stripe send has passed (0 when it has, or none was sent). */
async function cancelWaitSeconds(executor: any, paymentId: string): Promise<number> {
	const [row] = await executor
		.select({
			wait: sql<number>`GREATEST(COALESCE(CEIL(EXTRACT(EPOCH FROM (${table.affiliateCreditPayment.lastSentAt} + make_interval(mins => ${CANCEL_WAIT_MINUTES}) - now()))), 0), 0)::int`
		})
		.from(table.affiliateCreditPayment)
		.where(eq(table.affiliateCreditPayment.id, paymentId));
	return Number(row?.wait ?? 0);
}

/** Seconds until 10 minutes have passed since the batch's last leg send (0 when they have, or none was sent). */
async function batchSendWaitSeconds(executor: any, batchId: string): Promise<number> {
	const [row] = await executor
		.select({
			wait: sql<number>`GREATEST(COALESCE(CEIL(EXTRACT(EPOCH FROM (${table.affiliatePayoutBatch.sendLastSentAt} + make_interval(mins => ${CANCEL_WAIT_MINUTES}) - now()))), 0), 0)::int`
		})
		.from(table.affiliatePayoutBatch)
		.where(eq(table.affiliatePayoutBatch.id, batchId));
	return Number(row?.wait ?? 0);
}

function batchWaitMessage(seconds: number): string {
	const minutes = Math.ceil(seconds / 60);
	return `Nothing was changed: a transfer for this batch was sent to Stripe less than ${CANCEL_WAIT_MINUTES} minutes ago, and a slow send could still land. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

function cancelWaitMessage(seconds: number): string {
	const minutes = Math.ceil(seconds / 60);
	return `Not cancelled: this attempt was last sent to Stripe less than ${CANCEL_WAIT_MINUTES} minutes ago, and a slow send could still land. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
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
		if ((await loadInFlight(tx, item.id)) || (await hasOpenTransferHold(tx, item.id))) {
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

type UnrecordedTransfer = typeof table.affiliateUnrecordedTransfer.$inferSelect;

/** Lock an open unrecorded-transfer hold, checking the amount the admin was shown. */
async function lockOpenTransferHold(
	tx: any,
	holdId: string,
	expectedAmountMinor: number
): Promise<HoldResult<{ hold: UnrecordedTransfer }>> {
	const [hold] = await tx
		.select()
		.from(table.affiliateUnrecordedTransfer)
		.where(eq(table.affiliateUnrecordedTransfer.id, holdId))
		.for('update');
	if (!hold || hold.status !== 'open') return refuse('This transfer was already decided. Reload.');
	if (hold.amountMinor !== expectedAmountMinor) {
		return refuse('The transfer changed since this page loaded. Reload and decide again.');
	}
	return { ok: true as const, hold };
}

/**
 * "Count this transfer as paid": the transfer's actual amount is recorded. On a credit item it is added to what was
 * sent, up to what the item still owes; any excess (and the whole amount of a stray batch transfer) is recorded as
 * debt the affiliate owes back (`debt_minor`, read by affiliateBalanceMinor and netted from later batches).
 */
export async function countUnrecordedTransferAsPaid(input: {
	holdId: string;
	expectedAmountMinor: number;
	actorId: string;
	now?: Date;
}): Promise<HoldResult<{ appliedMinor: number; debtMinor: number }>> {
	const now = input.now ?? new Date();
	return await db.transaction(async (tx) => {
		const locked = await lockOpenTransferHold(tx, input.holdId, input.expectedAmountMinor);
		if (!locked.ok) return locked;
		const { hold } = locked;
		let appliedMinor = 0;
		if (hold.creditId) {
			const [item] = await tx
				.select()
				.from(table.affiliateCreditItem)
				.where(eq(table.affiliateCreditItem.id, hold.creditId))
				.for('update');
			if (item) {
				appliedMinor = Math.min(hold.amountMinor, owedOn(item));
				const remainingMinor = owedOn(item) - appliedMinor;
				await tx
					.update(table.affiliateCreditItem)
					.set({
						settledMinor: item.settledMinor + appliedMinor,
						holdNote: null,
						...(item.status === 'held' && remainingMinor === 0
							? { status: 'paid', closedBy: input.actorId, closedReason: 'paid', closedAt: now }
							: {})
					})
					.where(eq(table.affiliateCreditItem.id, item.id));
			}
		}
		await lockAffiliateAccount(tx, hold.affiliateId);
		const debtMinor = hold.amountMinor - appliedMinor;
		await tx
			.insert(table.payoutTransfer)
			.values({
				id: crypto.randomUUID(),
				kind: 'affiliate',
				batchId: hold.batchId,
				stripeAccountId: hold.destination,
				amountMinor: hold.amountMinor,
				currency: hold.currency,
				status: 'succeeded',
				failureReason: `counted_as_paid;debt=${debtMinor};by=${input.actorId}`,
				idempotencyKey: `affiliate-unrecorded:${hold.stripeTransferId}`,
				stripeTransferId: hold.stripeTransferId,
				approvedBy: input.actorId,
				approvedAt: now,
				createdAt: now,
				updatedAt: now
			})
			.onConflictDoNothing();
		await tx
			.update(table.affiliateUnrecordedTransfer)
			.set({
				status: 'counted_paid',
				debtMinor,
				resolvedBy: input.actorId,
				resolvedReason: 'counted_as_paid',
				resolvedAt: now
			})
			.where(eq(table.affiliateUnrecordedTransfer.id, hold.id));
		return { ok: true as const, appliedMinor, debtMinor };
	});
}

/** "Reversed at Stripe": the admin reversed the transfer in the dashboard; nothing is counted. Needs a reason. */
export async function markUnrecordedTransferReversed(input: {
	holdId: string;
	expectedAmountMinor: number;
	reason: string;
	actorId: string;
	now?: Date;
}): Promise<HoldResult> {
	const reason = input.reason.trim().replace(/\s+/g, ' ').slice(0, 200);
	if (reason.length < 3) return refuse('Say how the transfer was reversed in Stripe.');
	const now = input.now ?? new Date();
	return await db.transaction(async (tx) => {
		const locked = await lockOpenTransferHold(tx, input.holdId, input.expectedAmountMinor);
		if (!locked.ok) return locked;
		await tx
			.update(table.affiliateUnrecordedTransfer)
			.set({
				status: 'reversed',
				resolvedBy: input.actorId,
				resolvedReason: reason,
				resolvedAt: now
			})
			.where(eq(table.affiliateUnrecordedTransfer.id, locked.hold.id));
		if (locked.hold.creditId) {
			await tx
				.update(table.affiliateCreditItem)
				.set({ holdNote: null })
				.where(eq(table.affiliateCreditItem.id, locked.hold.creditId));
		}
		return { ok: true as const };
	});
}

/**
 * "Check for unrecorded transfers" (admin action only, never a timer): at every destination of an affiliate that has
 * credit items or batches, transfers carrying `credit_id` or `batch_id` that no payout_transfer row records become
 * review holds. Transfers still being resolved by their own path (an attempt in flight, a batch still `sending`) are
 * left to it. Idempotent: one hold per Stripe transfer.
 */
export async function findUnrecordedTransfers(
	client: AffiliateTransferClient
): Promise<HoldResult<{ raised: number; checked: number }>> {
	const items: { id: string; affiliateId: number; currency: string }[] = await db
		.select({
			id: table.affiliateCreditItem.id,
			affiliateId: table.affiliateCreditItem.affiliateId,
			currency: table.affiliateCreditItem.currency
		})
		.from(table.affiliateCreditItem);
	const batches: {
		id: string;
		status: string;
		currency: string;
		affiliateId: number;
		sentTo: string | null;
	}[] = await db
		.select({
			id: table.affiliatePayoutBatch.id,
			status: table.affiliatePayoutBatch.status,
			currency: table.affiliatePayoutBatch.currency,
			affiliateId: table.affiliatePayout.affiliateId,
			sentTo: table.affiliatePayoutBatch.sendStripeAccountId
		})
		.from(table.affiliatePayoutBatch)
		.innerJoin(
			table.affiliatePayout,
			sql`${table.affiliatePayout.payoutReference} = 'batch:' || ${table.affiliatePayoutBatch.id}`
		);
	const attempts: { creditId: string; attempt: number; status: string; destination: string }[] =
		await db
			.select({
				creditId: table.affiliateCreditPayment.creditId,
				attempt: table.affiliateCreditPayment.attempt,
				status: table.affiliateCreditPayment.status,
				destination: table.affiliateCreditPayment.destination
			})
			.from(table.affiliateCreditPayment);
	const affiliateIds = new Set([
		...items.map((item) => item.affiliateId),
		...batches.map((batch) => batch.affiliateId)
	]);
	const owners = new Map<string, number>();
	if (affiliateIds.size > 0) {
		const accounts: { affiliateId: number | null; stripeAccountId: string | null }[] = await db
			.select({
				affiliateId: table.payoutAccount.affiliateId,
				stripeAccountId: table.payoutAccount.stripeAccountId
			})
			.from(table.payoutAccount)
			.where(inArray(table.payoutAccount.affiliateId, [...affiliateIds]));
		for (const account of accounts) {
			if (account.stripeAccountId && account.affiliateId !== null) {
				owners.set(account.stripeAccountId, account.affiliateId);
			}
		}
	}
	for (const batch of batches) if (batch.sentTo) owners.set(batch.sentTo, batch.affiliateId);
	const itemById = new Map(items.map((item) => [item.id, item]));
	for (const attempt of attempts) {
		const item = itemById.get(attempt.creditId);
		if (item) owners.set(attempt.destination, item.affiliateId);
	}
	const recorded = new Set(
		(
			await db
				.select({ id: table.payoutTransfer.stripeTransferId })
				.from(table.payoutTransfer)
				.where(sql`${table.payoutTransfer.stripeTransferId} IS NOT NULL`)
		).map((row: { id: string | null }) => row.id)
	);
	const batchById = new Map(batches.map((batch) => [batch.id, batch]));
	let raised = 0;
	let checked = 0;
	try {
		for (const [destination, affiliateId] of owners) {
			let startingAfter: string | undefined;
			for (;;) {
				const page = await client.transfers.list({
					destination,
					limit: 100,
					...(startingAfter ? { starting_after: startingAfter } : {})
				});
				for (const transfer of page.data) {
					const creditId = transfer.metadata?.credit_id;
					const batchId = transfer.metadata?.batch_id;
					if (!creditId && !batchId) continue;
					checked += 1;
					if (recorded.has(transfer.id)) continue;
					// Still in flight on its own path: that path adopts it.
					if (creditId) {
						const attempt = attempts.find(
							(row) =>
								row.creditId === creditId &&
								String(row.attempt) === transfer.metadata?.credit_attempt
						);
						if (attempt?.status === 'sending') continue;
					} else if (batchId && batchById.get(batchId)?.status === 'sending') {
						continue;
					}
					const currency =
						(creditId ? itemById.get(creditId)?.currency : undefined) ??
						(batchId ? batchById.get(batchId)?.currency : undefined);
					if (!currency) continue;
					const rows = await db
						.insert(table.affiliateUnrecordedTransfer)
						.values({
							id: crypto.randomUUID(),
							stripeTransferId: transfer.id,
							affiliateId,
							currency,
							amountMinor: transfer.amount,
							destination,
							creditId: creditId && itemById.has(creditId) ? creditId : null,
							batchId: creditId ? null : (batchId ?? null),
							reason: UNRECORDED_TRANSFER_HOLD
						})
						.onConflictDoNothing()
						.returning({ id: table.affiliateUnrecordedTransfer.id });
					raised += rows.length;
				}
				if (!page.has_more || page.data.length === 0) break;
				startingAfter = page.data[page.data.length - 1].id;
			}
		}
	} catch (error) {
		console.error(
			'[Affiliate credit] Unrecorded-transfer check failed',
			redactSecrets(String((error as Error)?.message ?? error))
		);
		return refuse(
			`Stripe could not be read, so the check stopped. ${raised} transfer${raised === 1 ? '' : 's'} raised before it stopped; run it again.`
		);
	}
	return { ok: true as const, raised, checked };
}

/** For the console: every open unrecorded-transfer hold. */
export async function openUnrecordedTransfers(): Promise<UnrecordedTransfer[]> {
	return await db
		.select()
		.from(table.affiliateUnrecordedTransfer)
		.where(eq(table.affiliateUnrecordedTransfer.status, 'open'));
}
