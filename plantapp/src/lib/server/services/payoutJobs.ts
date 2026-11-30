import { encodeTransferFailure, redactSecrets } from '$lib/server/logRedaction';
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { createTransfer, orderRef } from '$lib/server/stripeBrand';
import { isDefinitiveStripeRefusal } from './refundCore';
import { apportionMinor } from './sellerEarnings';
import { AffiliateCommissionService } from './affiliateCommission';
import {
	earningBalance,
	loadEarningEvents,
	sellerNettableDebtMinor,
	type StoredLedgerEvent
} from './sellerLedgerBalance';
import {
	affiliateBatchGate,
	payableBalance,
	readOptionalMinor,
	planSellerTransfer,
	sellerTransferGate
} from './payoutExecution';

export type TransferClient = {
	transfers: {
		create: (
			params: {
				amount: number;
				currency: string;
				destination: string;
				source_transaction?: string;
				transfer_group?: string;
				metadata?: Record<string, string>;
			},
			options?: { idempotencyKey?: string }
		) => Promise<{ id: string }>;
		list: (params: {
			transfer_group?: string;
			destination?: string;
			limit?: number;
			starting_after?: string;
		}) => Promise<{
			data: { id: string; amount: number; metadata?: Record<string, string> | null }[];
			has_more: boolean;
		}>;
	};
};

/** Affiliate batches also read the platform's AVAILABLE balance (per currency) for the float check. */
export type AffiliateTransferClient = TransferClient & {
	balance: {
		retrieve: () => Promise<{ available: { amount: number; currency: string }[] }>;
	};
};

/**
 * A claim younger than two minutes belongs to a live worker; older means it crashed and may be resumed.
 * Always judged and stamped with the database clock (`now()`), never a caller's run-wide timestamp.
 */
const STALE_CLAIM_SQL = sql`now() - interval '2 minutes'`;
/**
 * Affiliate batch lease: a claim or takeover less than ten minutes old belongs to a live sender. Longer than the seller
 * lease because one batch sends its legs one after another, each bounded at about 61 s (AGENTS.md "Held money").
 */
const BATCH_LEASE_SQL = sql`now() - interval '10 minutes'`;
/** A sender that found its batch taken over or closed after it created a leg: the leg is held for an admin. */
export const BATCH_UNRECORDABLE_HOLD = 'batch_transfer_unrecordable_manual_review';

/**
 * The affiliate's SIGNED running balance (no clamp): positive is what they still owe back, negative is a credit owed
 * to them (a reversal that was netted from a batch and then undone by a won dispute). A batch nets the debt or pays
 * the credit; both are recorded on the batch row, which is what keeps this idempotent.
 * Debt, as measured: for each commission already sent, what was sent minus what remains of it
 * after reversals, minus the debt earlier batches already netted. Measured against the amount recorded when the
 * batch was sent (affiliate_payout_batch_line), never against event timestamps. Recovery is by netting from later
 * batches only; there is no Stripe reversal for affiliates and no forfeiture policy (owner decision, AGENTS.md).
 */
export async function affiliateBalanceMinor(
	executor: any,
	affiliateId: number,
	currency: string
): Promise<number> {
	const lines: { commissionId: string; sentMinor: number; net: string }[] = await executor
		.select({
			commissionId: table.affiliatePayoutBatchLine.commissionId,
			sentMinor: table.affiliatePayoutBatchLine.sentMinor,
			net: sql<string>`COALESCE((SELECT SUM(e.amount_delta_minor) FROM affiliate_commission_ledger_event e WHERE e.commission_id = ${table.affiliatePayoutBatchLine.commissionId}), 0)`
		})
		.from(table.affiliatePayoutBatchLine)
		.innerJoin(
			table.affiliatePayoutBatch,
			eq(table.affiliatePayoutBatchLine.batchId, table.affiliatePayoutBatch.id)
		)
		.innerJoin(
			table.affiliatePayout,
			sql`${table.affiliatePayout.payoutReference} = 'batch:' || ${table.affiliatePayoutBatch.id}`
		)
		.where(
			and(
				eq(table.affiliatePayout.affiliateId, affiliateId),
				eq(table.affiliatePayoutBatch.currency, currency),
				inArray(table.affiliatePayoutBatch.status, ['sending', 'paid'])
			)
		);
	let owedMinor = 0;
	for (const line of lines) {
		owedMinor += Math.max(line.sentMinor - Math.max(Number(line.net), 0), 0);
	}
	const [applied] = await executor
		.select({
			total: sql<string>`COALESCE(SUM(${table.affiliatePayoutBatch.debtAppliedMinor} - ${table.affiliatePayoutBatch.creditAppliedMinor}), 0)`
		})
		.from(table.affiliatePayoutBatch)
		.innerJoin(
			table.affiliatePayout,
			sql`${table.affiliatePayout.payoutReference} = 'batch:' || ${table.affiliatePayoutBatch.id}`
		)
		.where(
			and(
				eq(table.affiliatePayout.affiliateId, affiliateId),
				eq(table.affiliatePayoutBatch.currency, currency),
				inArray(table.affiliatePayoutBatch.status, ['sending', 'paid'])
			)
		);
	// Credit an item paid (settled_minor, money sent) or waived (written_off_minor) is no longer owed either way.
	const [settled] = await executor
		.select({
			total: sql<string>`COALESCE(SUM(${table.affiliateCreditItem.settledMinor} + ${table.affiliateCreditItem.writtenOffMinor}), 0)`
		})
		.from(table.affiliateCreditItem)
		.where(
			and(
				eq(table.affiliateCreditItem.affiliateId, affiliateId),
				eq(table.affiliateCreditItem.currency, currency)
			)
		);
	// An unrecorded transfer counted as paid beyond what was owed is owed back, netted like any affiliate debt.
	const [overpaid] = await executor
		.select({
			total: sql<string>`COALESCE(SUM(${table.affiliateUnrecordedTransfer.debtMinor}), 0)`
		})
		.from(table.affiliateUnrecordedTransfer)
		.where(
			and(
				eq(table.affiliateUnrecordedTransfer.affiliateId, affiliateId),
				eq(table.affiliateUnrecordedTransfer.currency, currency),
				eq(table.affiliateUnrecordedTransfer.status, 'counted_paid')
			)
		);
	return (
		owedMinor -
		Number(applied?.total ?? 0) +
		Number(settled?.total ?? 0) +
		Number(overpaid?.total ?? 0)
	);
}

/**
 * Affiliate float check. Sends only when the Stripe AVAILABLE balance in the batch currency, minus this send, still
 * covers the configured float. Fails closed: a balance that cannot be read, or has no entry in the currency, blocks.
 */
export async function affiliateFloatAllows(
	client: AffiliateTransferClient,
	input: { currency: string; sendMinor: number; floatMinor: number }
): Promise<boolean> {
	try {
		const balance = await client.balance.retrieve();
		const availableMinor = balance.available
			.filter((entry) => entry.currency.toLowerCase() === input.currency.toLowerCase())
			.reduce((sum, entry) => sum + entry.amount, 0);
		return availableMinor - input.sendMinor >= input.floatMinor;
	} catch (error) {
		console.error('[Affiliate batch] Stripe balance unavailable; batch not sent', error);
		return false;
	}
}

/** Credit already planned by batches still waiting to be sent (not yet applied, so not in the balance), plus held items. */
export async function openPlannedCreditMinor(
	executor: any,
	affiliateId: number,
	currency: string,
	exceptBatchId?: string,
	options: { includeItems?: boolean } = {}
): Promise<number> {
	const [row] = await executor
		.select({
			total: sql<string>`COALESCE(SUM(${table.affiliatePayoutBatch.creditPlannedMinor}), 0)`
		})
		.from(table.affiliatePayoutBatch)
		.innerJoin(
			table.affiliatePayout,
			sql`${table.affiliatePayout.payoutReference} = 'batch:' || ${table.affiliatePayoutBatch.id}`
		)
		.where(
			and(
				eq(table.affiliatePayout.affiliateId, affiliateId),
				eq(table.affiliatePayoutBatch.currency, currency),
				inArray(table.affiliatePayoutBatch.status, ['pending_approval', 'approved']),
				exceptBatchId ? ne(table.affiliatePayoutBatch.id, exceptBatchId) : undefined
			)
		);
	if (options.includeItems === false) return Number(row?.total ?? 0);
	// Credit set aside as an item is still owed, but no batch may plan it again.
	const [held] = await executor
		.select({
			total: sql<string>`COALESCE(SUM(${table.affiliateCreditItem.amountMinor} - ${table.affiliateCreditItem.settledMinor} - ${table.affiliateCreditItem.writtenOffMinor}), 0)`
		})
		.from(table.affiliateCreditItem)
		.where(
			and(
				eq(table.affiliateCreditItem.affiliateId, affiliateId),
				eq(table.affiliateCreditItem.currency, currency),
				eq(table.affiliateCreditItem.status, 'held')
			)
		);
	return Number(row?.total ?? 0) + Number(held?.total ?? 0);
}

/** Record why a ready batch was not sent, so it reads differently from one not yet run. */
async function markBatchBlocked(batchId: string, reason: 'float'): Promise<void> {
	await db
		.update(table.affiliatePayoutBatch)
		.set({ blockedReason: reason, blockedAt: sql`now()` })
		.where(eq(table.affiliatePayoutBatch.id, batchId));
}

/** Hold a transfer for a person: a prior send cannot be proven absent, so nothing is created. */
async function flagForManualReview(input: {
	key: string;
	kind: 'seller' | 'affiliate';
	reason: string;
	earningId?: string;
	batchId?: string;
	amountMinor: number;
	currency: string;
}): Promise<void> {
	await db
		.insert(table.payoutTransfer)
		.values({
			id: crypto.randomUUID(),
			kind: input.kind,
			earningId: input.earningId ?? null,
			batchId: input.batchId ?? null,
			amountMinor: input.amountMinor,
			currency: input.currency,
			status: 'failed',
			failureReason: input.reason,
			idempotencyKey: `${input.key}:review`
		})
		.onConflictDoUpdate({
			target: table.payoutTransfer.idempotencyKey,
			set: { status: 'failed', failureReason: input.reason, updatedAt: sql`now()` }
		});
}

/** Any open review hold on a batch blocks every send until an admin releases it (a later hold cannot unlock an earlier one). */
export async function hasOpenReviewHold(batchId: string): Promise<boolean> {
	const [hold] = await db
		.select({ id: table.payoutTransfer.id })
		.from(table.payoutTransfer)
		.where(
			and(
				eq(table.payoutTransfer.idempotencyKey, `affiliate-batch:${batchId}:review`),
				eq(table.payoutTransfer.status, 'failed')
			)
		)
		.limit(1);
	return Boolean(hold);
}

export type FoundTransfer = {
	id: string;
	amount: number;
	metadata?: Record<string, string> | null;
};

/**
 * Walk every page of a destination's transfers. Bound transfers send no transfer_group, so metadata is the only key.
 * Throws if Stripe cannot be read, so callers leave the row pending.
 */
async function findTransferByMetadata(
	client: TransferClient,
	input: { destination: string; key: string; value: string }
): Promise<FoundTransfer | null> {
	let startingAfter: string | undefined;
	for (;;) {
		const page = await client.transfers.list({
			destination: input.destination,
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {})
		});
		const hit = page.data.find((transfer) => transfer.metadata?.[input.key] === input.value);
		if (hit) return { id: hit.id, amount: hit.amount };
		if (!page.has_more || page.data.length === 0) return null;
		startingAfter = page.data[page.data.length - 1].id;
	}
}

/**
 * Every transfer to a destination whose metadata carries `key = value` and none of `excludeKeys` (all pages; throws
 * if Stripe cannot be read). Batch lookups exclude `credit_id`, credit lookups exclude `batch_id`, so neither kind of
 * transfer is ever adopted as the other.
 */
export async function listTransfersByMetadata(
	client: TransferClient,
	input: { destination: string; key: string; value: string; excludeKeys?: string[] }
): Promise<FoundTransfer[]> {
	const hits: FoundTransfer[] = [];
	let startingAfter: string | undefined;
	for (;;) {
		const page = await client.transfers.list({
			destination: input.destination,
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {})
		});
		hits.push(
			...page.data.filter(
				(transfer) =>
					transfer.metadata?.[input.key] === input.value &&
					!(input.excludeKeys ?? []).some((key) => transfer.metadata?.[key] !== undefined)
			)
		);
		if (!page.has_more || page.data.length === 0) return hits;
		startingAfter = page.data[page.data.length - 1].id;
	}
}

/** What a resumed pending row may still send: net minus reversals recorded since, minus the debt reserved at claim. */
async function resumablePayMinor(
	earning: { earningId: string; netMinor: number },
	executor: any = db
): Promise<{ maxPayMinor: number; debtSettledMinor: number }> {
	const balance = earningBalance(await loadEarningEvents(executor, earning.earningId));
	const reversedMinor = balance.preTransferReversalMinor;
	const debtSettledMinor = balance.debtSettledMinor;
	return { maxPayMinor: earning.netMinor - reversedMinor - debtSettledMinor, debtSettledMinor };
}

/** `earningIds` (always set on the admin path) limits a run to the earnings the admin was shown. */
export type SellerTransferApproval = { approvedBy: string; earningIds?: Set<string> };

/** Pay released seller earnings. Claim-then-send: a pending row under the idempotency key exists before Stripe is called. */
export async function runSellerTransfers(
	source: Record<string, string | undefined>,
	client: TransferClient | null,
	approval: SellerTransferApproval | null = null
): Promise<{ skipped: boolean; reason: string; transferred: number }> {
	const gate = sellerTransferGate(source);
	if (gate !== 'ready') return { skipped: true, reason: gate, transferred: 0 };
	if (!client) return { skipped: true, reason: 'no_client', transferred: 0 };

	const released = await db
		.select({
			earningId: table.sellerEarning.id,
			sellerId: table.sellerEarning.sellerId,
			netMinor: table.sellerEarning.netMinor,
			currency: table.sellerEarning.currency,
			orderId: table.sellerEarning.orderId
		})
		.from(table.sellerEarningEvent)
		.innerJoin(table.sellerEarning, eq(table.sellerEarningEvent.earningId, table.sellerEarning.id))
		.where(eq(table.sellerEarningEvent.eventType, 'released'));

	let transferred = 0;
	for (const earning of released) {
		if (approval?.earningIds && !approval.earningIds.has(earning.earningId)) continue;
		const idempotencyKey = `seller-transfer:${earning.earningId}`;
		const now = new Date();

		// A dispute or refund opened after release pauses the transfer until it closes.
		const [openHold] = await db
			.select({ id: table.orderBalanceHold.id })
			.from(table.orderBalanceHold)
			.where(
				and(
					eq(table.orderBalanceHold.orderId, earning.orderId),
					eq(table.orderBalanceHold.status, 'open')
				)
			)
			.limit(1);
		if (openHold) continue;

		const [order] = await db
			.select({
				stripeChargeId: table.order.stripeChargeId
			})
			.from(table.order)
			.where(eq(table.order.id, earning.orderId))
			.limit(1);
		const [account] = await db
			.select({
				stripeAccountId: table.payoutAccount.stripeAccountId,
				transfersActive: table.payoutAccount.transfersActive
			})
			.from(table.payoutAccount)
			.where(eq(table.payoutAccount.sellerId, earning.sellerId))
			.limit(1);

		// Retryable skip: the seller can finish onboarding later, so this never blocks a future transfer.
		if (!account?.stripeAccountId || !account.transfersActive || !order?.stripeChargeId) {
			const [settled] = await db
				.select({ id: table.payoutTransfer.id })
				.from(table.payoutTransfer)
				.where(eq(table.payoutTransfer.idempotencyKey, idempotencyKey))
				.limit(1);
			if (settled) continue;
			const failureReason = !account?.transfersActive ? 'transfers_inactive' : 'charge_missing';
			await db
				.insert(table.payoutTransfer)
				.values({
					id: crypto.randomUUID(),
					kind: 'seller',
					earningId: earning.earningId,
					amountMinor: earning.netMinor,
					currency: earning.currency,
					status: 'skipped',
					failureReason,
					idempotencyKey: `${idempotencyKey}:skipped`,
					sourceTransaction: order?.stripeChargeId ?? null,
					createdAt: now,
					updatedAt: sql`now()`
				})
				.onConflictDoUpdate({
					target: table.payoutTransfer.idempotencyKey,
					set: { failureReason, updatedAt: sql`now()` }
				});
			continue;
		}
		const stripeAccountId = account.stripeAccountId;
		const stripeChargeId = order.stripeChargeId;

		// Claim: one transaction under a row lock on the seller payout account. Debt is reserved here, so two
		// earnings of one seller never spend the same debt, and the pending row exists before Stripe is called.
		const claim = await db.transaction(async (tx) => {
			await tx
				.select({ id: table.payoutAccount.id })
				.from(table.payoutAccount)
				.where(eq(table.payoutAccount.sellerId, earning.sellerId))
				.for('update');
			const [existing] = await tx
				.select()
				.from(table.payoutTransfer)
				.where(eq(table.payoutTransfer.idempotencyKey, idempotencyKey))
				.limit(1);
			if (existing?.status === 'pending') {
				// Take over only a claim stale by the database clock, atomically under the account lock.
				const takenOver = await tx
					.update(table.payoutTransfer)
					.set({ updatedAt: sql`now()` })
					.where(
						and(
							eq(table.payoutTransfer.idempotencyKey, idempotencyKey),
							eq(table.payoutTransfer.status, 'pending'),
							sql`${table.payoutTransfer.updatedAt} < ${STALE_CLAIM_SQL}`
						)
					)
					.returning({ id: table.payoutTransfer.id });
				if (takenOver.length === 0) return { kind: 'done' as const };
				return {
					kind: 'resume' as const,
					amountMinor: existing.amountMinor,
					destination: existing.stripeAccountId
				};
			}
			if (existing) return { kind: 'done' as const };

			const ownBalance = earningBalance(await loadEarningEvents(tx, earning.earningId));
			// Debt nets only within this earning currency; reserved refund debt is not nettable until its outcome.
			const sellerDebtMinor = await sellerNettableDebtMinor(tx, earning.sellerId, earning.currency);
			const plan = planSellerTransfer({
				netMinor: earning.netMinor,
				ownReversalsMinor: ownBalance.preTransferReversalMinor,
				sellerDebtMinor
			});
			if (plan.debtAppliedMinor > 0) {
				await tx
					.insert(table.sellerEarningEvent)
					.values({
						id: crypto.randomUUID(),
						earningId: earning.earningId,
						eventType: 'debt',
						amountDeltaMinor: -plan.debtAppliedMinor,
						currency: earning.currency,
						eventReference: `seller-earning:${earning.earningId}:debt-settled`,
						reasonCode: 'debt_settled',
						createdAt: now
					})
					.onConflictDoNothing();
			}
			// Permanent (fully reversed or absorbed by debt) is stored under the main key so it is never retried.
			await tx.insert(table.payoutTransfer).values({
				id: crypto.randomUUID(),
				kind: 'seller',
				earningId: earning.earningId,
				stripeAccountId,
				amountMinor: plan.permanent ? 0 : plan.payMinor,
				currency: earning.currency,
				status: plan.permanent ? 'skipped' : 'pending',
				failureReason: plan.permanent ? 'not_payable' : null,
				idempotencyKey,
				sourceTransaction: stripeChargeId,
				approvedBy: approval?.approvedBy ?? null,
				approvedAt: approval ? sql`now()` : null,
				createdAt: sql`now()`,
				updatedAt: sql`now()`
			});
			return plan.permanent
				? { kind: 'done' as const }
				: { kind: 'send' as const, amountMinor: plan.payMinor };
		});
		if (claim.kind === 'done') continue;

		let amountMinor = claim.amountMinor;
		let sentMinor = claim.amountMinor;
		let stripeTransferId: string | null = null;
		// The destination fixed at claim time, not the seller's current account, is what a prior send used.
		const sentTo =
			claim.kind === 'resume' ? (claim.destination ?? stripeAccountId) : stripeAccountId;
		if (claim.kind === 'resume') {
			// A crash may have left Stripe holding a transfer that was never recorded. Read every page first.
			// If Stripe cannot be read, the row stays pending: never create what might already exist.
			let found: FoundTransfer | null;
			try {
				found = await findTransferByMetadata(client, {
					destination: sentTo,
					key: 'earning_id',
					value: earning.earningId
				});
			} catch {
				continue;
			}
			const limits = await resumablePayMinor(earning);
			if (found) {
				stripeTransferId = found.id;
				sentMinor = found.amount;
			} else if (sentTo !== stripeAccountId) {
				// The account changed since the claim and the earlier send cannot be proven absent: never re-send.
				await flagForManualReview({
					key: idempotencyKey,
					kind: 'seller',
					reason: 'destination_changed_manual_review',
					earningId: earning.earningId,
					amountMinor: claim.amountMinor,
					currency: earning.currency
				});
				continue;
			} else {
				amountMinor = Math.min(claim.amountMinor, limits.maxPayMinor);
				if (amountMinor <= 0) {
					await db.transaction(async (tx) => {
						if (limits.debtSettledMinor > 0) {
							await tx
								.insert(table.sellerEarningEvent)
								.values({
									id: crypto.randomUUID(),
									earningId: earning.earningId,
									eventType: 'debt',
									amountDeltaMinor: limits.debtSettledMinor,
									currency: earning.currency,
									eventReference: `seller-earning:${earning.earningId}:debt-restored`,
									reasonCode: 'debt_restored',
									createdAt: now
								})
								.onConflictDoNothing();
						}
						await tx
							.update(table.payoutTransfer)
							.set({
								status: 'skipped',
								amountMinor: 0,
								failureReason: 'not_payable',
								updatedAt: sql`now()`
							})
							.where(eq(table.payoutTransfer.idempotencyKey, idempotencyKey));
					});
					continue;
				}
				sentMinor = amountMinor;
				if (amountMinor !== claim.amountMinor) {
					await db
						.update(table.payoutTransfer)
						.set({ amountMinor, updatedAt: sql`now()` })
						.where(eq(table.payoutTransfer.idempotencyKey, idempotencyKey));
				}
			}
		}
		if (!stripeTransferId) {
			try {
				// Bound to the order's own charge; no transfer_group is sent with a source_transaction.
				const transfer = await createTransfer(
					client,
					{
						amount: amountMinor,
						currency: earning.currency.toLowerCase(),
						destination: stripeAccountId,
						source_transaction: stripeChargeId,
						metadata: {
							earning_id: earning.earningId,
							order_id: String(earning.orderId)
						}
					},
					{ ref: orderRef(earning.orderId), kind: 'seller_transfer' },
					{ idempotencyKey }
				);
				stripeTransferId = transfer.id;
			} catch (error) {
				console.error(
					'[Seller transfer] Stripe transfer failed',
					earning.earningId,
					redactSecrets(String((error as Error)?.message ?? error))
				);
				// The row stays pending: the next run reconciles it against Stripe before creating anything.
				await db
					.update(table.payoutTransfer)
					.set({ failureReason: encodeTransferFailure(error), updatedAt: sql`now()` })
					.where(eq(table.payoutTransfer.idempotencyKey, idempotencyKey));
				continue;
			}
		}

		await db.transaction(async (tx) => {
			// Lock order is order -> earning -> payout account. Refund handling takes the same earning lock before it
			// decides whether this transfer is pending or paid, so a refund cannot slip between the read and the update.
			await tx
				.select({ id: table.sellerEarning.id })
				.from(table.sellerEarning)
				.where(eq(table.sellerEarning.id, earning.earningId))
				.for('update');
			// Re-check after the send: a refund that landed while Stripe was working shrank what was owed, and the
			// excess already sent becomes debt against the seller (netted from a later transfer).
			const limits = await resumablePayMinor(earning, tx);
			if (sentMinor > Math.max(limits.maxPayMinor, 0)) {
				await tx
					.insert(table.sellerEarningEvent)
					.values({
						id: crypto.randomUUID(),
						earningId: earning.earningId,
						eventType: 'debt',
						amountDeltaMinor: sentMinor - Math.max(limits.maxPayMinor, 0),
						currency: earning.currency,
						eventReference: `seller-earning:${earning.earningId}:debt:send-overpay`,
						reasonCode: 'overpay',
						createdAt: sql`now()`
					})
					.onConflictDoNothing();
			}
			await tx
				.update(table.payoutTransfer)
				.set({ status: 'succeeded', stripeTransferId, failureReason: null, updatedAt: sql`now()` })
				.where(eq(table.payoutTransfer.idempotencyKey, idempotencyKey));
			await tx
				.insert(table.sellerEarningEvent)
				.values({
					id: crypto.randomUUID(),
					earningId: earning.earningId,
					eventType: 'transferred',
					amountDeltaMinor: 0,
					currency: earning.currency,
					eventReference: `seller-earning:${earning.earningId}:transferred`,
					reasonCode: 'payout',
					stripeTransferId,
					createdAt: now
				})
				.onConflictDoNothing();
		});
		transferred += 1;
	}
	return { skipped: false, reason: 'ready', transferred };
}

/**
 * Group approved, unbatched commission into one batch per affiliate and currency.
 * Claim-then-pay: each commission gets its `payable` event (unique reference, row-locked) in the same
 * transaction as the batch row, so a commission sits in at most one batch however often this runs.
 */
export async function runAffiliateBatch(
	source: Record<string, string | undefined>,
	client: AffiliateTransferClient | null,
	now = new Date()
): Promise<{ skipped: boolean; reason: string; batches: number }> {
	const gate = affiliateBatchGate(source);
	if (gate.action === 'skip') return { skipped: true, reason: gate.reason, batches: 0 };

	const rows = await db
		.select({
			commissionId: table.affiliateCommissionLedger.id,
			affiliateId: table.affiliateCommissionLedger.affiliateId,
			currency: table.affiliateCommissionLedger.currency,
			eventType: table.affiliateCommissionLedgerEvent.eventType,
			amountDeltaMinor: table.affiliateCommissionLedgerEvent.amountDeltaMinor
		})
		.from(table.affiliateCommissionLedgerEvent)
		.innerJoin(
			table.affiliateCommissionLedger,
			eq(table.affiliateCommissionLedgerEvent.commissionId, table.affiliateCommissionLedger.id)
		);

	const grouped = new Map<string, typeof rows>();
	for (const row of rows) {
		const list = grouped.get(row.commissionId) ?? [];
		list.push(row);
		grouped.set(row.commissionId, list);
	}
	const totals = new Map<
		string,
		{ affiliateId: number; currency: string; total: number; ids: string[] }
	>();
	// An affiliate with nothing due can still be owed a credit, so every affiliate with a commission is a candidate.
	for (const row of rows) {
		const key = `${row.affiliateId}:${row.currency}`;
		if (!totals.has(key)) {
			totals.set(key, { affiliateId: row.affiliateId, currency: row.currency, total: 0, ids: [] });
		}
	}
	for (const [commissionId, events] of grouped) {
		const net = payableBalance(
			events.map((event) => ({
				eventType: event.eventType,
				amountDeltaMinor: event.amountDeltaMinor
			}))
		);
		if (net === null) continue;
		const first = events[0];
		const key = `${first.affiliateId}:${first.currency}`;
		const current = totals.get(key) ?? {
			affiliateId: first.affiliateId,
			currency: first.currency,
			total: 0,
			ids: []
		};
		current.total += net;
		current.ids.push(commissionId);
		totals.set(key, current);
	}

	let batches = 0;
	for (const total of totals.values()) {
		const batchId = crypto.randomUUID();
		try {
			const built = await db.transaction(async (tx) => {
				// One builder per affiliate and currency at a time, so a credit is planned on one batch only.
				await tx.execute(
					sql`SELECT pg_advisory_xact_lock(hashtext(${`affiliate-batch:${total.affiliateId}:${total.currency}`}))`
				);
				// The same payout-account row lock the claimer takes, held before BOTH reads: a claim that is committing
				// finishes first, so the balance and the credit planned elsewhere are read from one consistent state.
				await tx
					.select({ id: table.payoutAccount.id })
					.from(table.payoutAccount)
					.where(eq(table.payoutAccount.affiliateId, total.affiliateId))
					.for('update');
				// Credit owed to the affiliate (a netted reversal a won dispute undid), less what an open batch already plans.
				const balanceMinor = await affiliateBalanceMinor(tx, total.affiliateId, total.currency);
				const plannedElsewhere = await openPlannedCreditMinor(
					tx,
					total.affiliateId,
					total.currency
				);
				const creditMinor = Math.max(-balanceMinor - plannedElsewhere, 0);
				// Every gate sees the number that will actually be sent: due commission plus that credit.
				const grossMinor = total.total + creditMinor;
				if (grossMinor <= 0 || grossMinor < gate.minimumMinor) return false;
				const needsApproval = gate.needsApproval(grossMinor);
				await tx.insert(table.affiliatePayoutBatch).values({
					id: batchId,
					currency: total.currency,
					totalMinor: grossMinor,
					creditPlannedMinor: creditMinor,
					status: needsApproval ? 'pending_approval' : 'approved',
					createdAt: now,
					approvedAt: needsApproval ? null : now
				});
				const payout = await AffiliateCommissionService.createPayoutInstruction(tx, {
					affiliateId: total.affiliateId,
					payoutReference: `batch:${batchId}`,
					currency: total.currency,
					amountMinor: grossMinor,
					now
				});
				for (const commissionId of total.ids) {
					await AffiliateCommissionService.recordLifecycleEvent(tx, {
						commissionId,
						eventType: 'payable',
						eventReference: `commission:${commissionId}:payable`,
						payoutId: payout.id,
						causationReference: `batch:${batchId}`,
						now
					});
				}
				return true;
			});
			if (!built) continue;
		} catch (error) {
			// Another run claimed one of these commissions first. Nothing was written; the next run re-reads.
			console.error('[Affiliate batch] Claim rolled back', error);
			continue;
		}
		batches += 1;
	}

	if (client) {
		const approved = await db
			.select({ id: table.affiliatePayoutBatch.id })
			.from(table.affiliatePayoutBatch)
			.where(inArray(table.affiliatePayoutBatch.status, ['approved', 'sending']));
		for (const batch of approved) await payApprovedAffiliateBatch(client, batch.id, now, source);
	}
	return { skipped: false, reason: 'ready', batches };
}

/**
 * Send one approved batch. Claim-then-send: `approved -> sending` is one conditional UPDATE and only the worker
 * whose update changed a row proceeds; the amount is fixed on the batch at claim time. A batch already in
 * `sending` is a crashed or failed attempt: it reuses the stored amount and looks for the Stripe transfer
 * (transfer_group = batch) before creating one under the same stable key.
 */
export async function payApprovedAffiliateBatch(
	client: AffiliateTransferClient,
	batchId: string,
	now = new Date(),
	source: Record<string, string | undefined> = {}
): Promise<
	| 'paid'
	| 'not_approved'
	| 'no_account'
	| 'nothing_due'
	| 'manual_review'
	| 'float_blocked'
	| 'needs_approval'
> {
	// Unset float means no money moves (same rule as the batch gate), so a caller without a source never sends.
	const floatMinor = readOptionalMinor(source, 'AFFILIATE_PAYOUT_FLOAT_MINOR');
	if (floatMinor === null) return 'float_blocked';
	const [batch] = await db
		.select()
		.from(table.affiliatePayoutBatch)
		.where(eq(table.affiliatePayoutBatch.id, batchId))
		.limit(1);
	if (!batch || (batch.status !== 'approved' && batch.status !== 'sending')) return 'not_approved';
	if (await hasOpenReviewHold(batchId)) return 'manual_review';
	const [payout] = await db
		.select()
		.from(table.affiliatePayout)
		.where(eq(table.affiliatePayout.payoutReference, `batch:${batchId}`))
		.limit(1);
	if (!payout) return 'not_approved';

	// Read through `executor` so the claim can re-read under the payout-account lock (a refund may land in between).
	const loadDue = async (executor: any) => {
		const events: {
			commissionId: string;
			eventType: string;
			amountDeltaMinor: number;
			payoutId: string | null;
		}[] = await executor
			.select({
				commissionId: table.affiliateCommissionLedgerEvent.commissionId,
				eventType: table.affiliateCommissionLedgerEvent.eventType,
				amountDeltaMinor: table.affiliateCommissionLedgerEvent.amountDeltaMinor,
				payoutId: table.affiliateCommissionLedgerEvent.payoutId
			})
			.from(table.affiliateCommissionLedgerEvent)
			.innerJoin(
				table.affiliateCommissionLedger,
				eq(table.affiliateCommissionLedgerEvent.commissionId, table.affiliateCommissionLedger.id)
			)
			.where(eq(table.affiliateCommissionLedger.affiliateId, payout.affiliateId));
		const claimedIds = new Set(
			events
				.filter((event) => event.eventType === 'payable' && event.payoutId === payout.id)
				.map((event) => event.commissionId)
		);
		const dueIds: string[] = [];
		// Every claimed commission gets a line, including ones whose net fell to zero or below after the claim.
		const batchLines: { commissionId: string; sentMinor: number }[] = [];
		let dueMinor = 0;
		for (const commissionId of claimedIds) {
			const own = events.filter((event) => event.commissionId === commissionId);
			if (own.some((event) => event.eventType === 'paid')) continue;
			const net = own.reduce((sum, event) => sum + event.amountDeltaMinor, 0);
			batchLines.push({ commissionId, sentMinor: Math.max(net, 0) });
			if (net <= 0) continue;
			dueIds.push(commissionId);
			dueMinor += net;
		}
		return { dueIds, batchLines, dueMinor };
	};
	const initial = await loadDue(db);
	let dueIds = initial.dueIds;
	const dueMinor = initial.dueMinor;

	const [account] = await db
		.select({
			stripeAccountId: table.payoutAccount.stripeAccountId,
			transfersActive: table.payoutAccount.transfersActive
		})
		.from(table.payoutAccount)
		.where(
			and(
				eq(table.payoutAccount.affiliateId, payout.affiliateId),
				eq(table.payoutAccount.transfersActive, true)
			)
		)
		.limit(1);

	let amountMinor: number;
	/** This sender's lease token on the batch (fencing token): written at claim or takeover, checked before each leg. */
	let leaseToken = '';
	// The destination fixed at claim time, not the affiliate's current account, is what a prior send used.
	let sentTo: string | null = account?.stripeAccountId ?? null;
	if (batch.status === 'approved') {
		// The commission part of the batch; the planned credit rides on top of it and was part of what was approved.
		const dueCappedMinor = Math.min(dueMinor, batch.totalMinor - batch.creditPlannedMinor);
		if (dueCappedMinor <= 0 && batch.creditPlannedMinor <= 0) {
			// Only a batch with nothing applied may be abandoned: an applied debt or credit is already counted in the
			// affiliate's balance, so such a batch must resolve to paid (see AGENTS.md, "Abandoned batches").
			await db
				.update(table.affiliatePayoutBatch)
				.set({ status: 'skipped', blockedReason: null, blockedAt: null })
				.where(
					and(
						eq(table.affiliatePayoutBatch.id, batchId),
						eq(table.affiliatePayoutBatch.status, 'approved'),
						eq(table.affiliatePayoutBatch.debtAppliedMinor, 0),
						eq(table.affiliatePayoutBatch.creditAppliedMinor, 0)
					)
				);
			return 'nothing_due';
		}
		if (!account?.stripeAccountId) return 'no_account';
		// Credit is not funded by any charge of this batch, so it is never sent automatically.
		if (batch.creditPlannedMinor > 0) {
			return await flagCreditUnbound(batchId, batch.totalMinor, batch.currency);
		}
		// Before anything is claimed: nothing to release if the platform balance would drop below the reserve.
		// The send can be at most the due commission plus any credit owed to the affiliate (debt only lowers it).
		const creditEstimateMinor = Math.max(
			-(await affiliateBalanceMinor(db, payout.affiliateId, batch.currency)),
			batch.creditPlannedMinor
		);
		if (
			!(await affiliateFloatAllows(client, {
				currency: batch.currency,
				sendMinor: dueCappedMinor + creditEstimateMinor,
				floatMinor
			}))
		) {
			await markBatchBlocked(batchId, 'float');
			return 'float_blocked';
		}
		const stripeAccountId = account.stripeAccountId;
		// Claim under the affiliate's payout-account lock so two batches cannot net the same debt twice.
		const claimed = await db.transaction(async (tx) => {
			leaseToken = crypto.randomUUID();
			await tx
				.select({ id: table.payoutAccount.id })
				.from(table.payoutAccount)
				.where(eq(table.payoutAccount.affiliateId, payout.affiliateId))
				.for('update');
			// The lines and the due total are re-read under the lock: what is sent is what is owed now.
			const fresh = await loadDue(tx);
			const lockedDueCappedMinor = Math.min(
				fresh.dueMinor,
				batch.totalMinor - batch.creditPlannedMinor
			);
			const balanceMinor = await affiliateBalanceMinor(tx, payout.affiliateId, batch.currency);
			const debtAppliedMinor = Math.min(Math.max(balanceMinor, 0), lockedDueCappedMinor);
			// A negative balance is owed to the affiliate. The batch carries exactly the credit that was approved with it;
			// if what is available to it changed since, it goes back to approval instead of sending a different number.
			const availableCreditMinor = Math.max(
				-balanceMinor -
					(await openPlannedCreditMinor(tx, payout.affiliateId, batch.currency, batchId)),
				0
			);
			if (availableCreditMinor !== batch.creditPlannedMinor) {
				await tx
					.update(table.affiliatePayoutBatch)
					.set({
						status: 'pending_approval',
						totalMinor: lockedDueCappedMinor + availableCreditMinor,
						creditPlannedMinor: availableCreditMinor,
						approvedAt: null,
						blockedReason: 'credit_changed',
						blockedAt: sql`now()`
					})
					.where(
						and(
							eq(table.affiliatePayoutBatch.id, batchId),
							eq(table.affiliatePayoutBatch.status, 'approved')
						)
					);
				return 'reapprove' as const;
			}
			const creditAppliedMinor = batch.creditPlannedMinor;
			// Fix what each commission contributes before any money moves; debt is measured against these rows.
			const lineRows =
				fresh.batchLines.length === 0
					? []
					: await tx
							.insert(table.affiliatePayoutBatchLine)
							.values(fresh.batchLines.map((line) => ({ batchId, ...line })))
							.onConflictDoNothing()
							.returning({ commissionId: table.affiliatePayoutBatchLine.commissionId });
			if (fresh.batchLines.length > 0 && lineRows.length === 0) return null;
			const rows = await tx
				.update(table.affiliatePayoutBatch)
				.set({
					status: 'sending',
					sendAmountMinor: lockedDueCappedMinor - debtAppliedMinor + creditAppliedMinor,
					debtAppliedMinor,
					creditAppliedMinor,
					blockedReason: null,
					blockedAt: null,
					sendStartedAt: sql`now()`,
					sendStripeAccountId: stripeAccountId,
					sendLeaseToken: leaseToken
				})
				.where(
					and(
						eq(table.affiliatePayoutBatch.id, batchId),
						eq(table.affiliatePayoutBatch.status, 'approved')
					)
				)
				.returning({ id: table.affiliatePayoutBatch.id });
			return rows.length === 0
				? null
				: {
						amountMinor: lockedDueCappedMinor - debtAppliedMinor + creditAppliedMinor,
						dueIds: fresh.dueIds
					};
		});
		if (claimed === 'reapprove') return 'needs_approval';
		if (!claimed) return 'not_approved';
		amountMinor = claimed.amountMinor;
		dueIds = claimed.dueIds;
		if (amountMinor <= 0) {
			// The affiliate's debt absorbed this whole batch: close the commissions, send nothing.
			await db.transaction(async (tx) => {
				for (const commissionId of dueIds) {
					await AffiliateCommissionService.recordLifecycleEvent(tx, {
						commissionId,
						eventType: 'paid',
						eventReference: `commission:${commissionId}:paid`,
						payoutId: payout.id,
						causationReference: `batch:${batchId}`,
						now
					});
				}
				await tx
					.update(table.affiliatePayoutBatch)
					.set({ status: 'paid', blockedReason: null, blockedAt: null })
					.where(
						and(
							eq(table.affiliatePayoutBatch.id, batchId),
							eq(table.affiliatePayoutBatch.status, 'sending'),
							eq(table.affiliatePayoutBatch.sendLeaseToken, leaseToken)
						)
					);
			});
			return 'paid';
		}
	} else {
		if (batch.sendAmountMinor === null || !account?.stripeAccountId) return 'no_account';
		// Take over only a stale claim; the conditional UPDATE lets exactly one resumer through.
		leaseToken = crypto.randomUUID();
		const takenOver = await db
			.update(table.affiliatePayoutBatch)
			.set({ sendStartedAt: sql`now()`, sendLeaseToken: leaseToken })
			.where(
				and(
					eq(table.affiliatePayoutBatch.id, batchId),
					eq(table.affiliatePayoutBatch.status, 'sending'),
					or(
						isNull(table.affiliatePayoutBatch.sendStartedAt),
						sql`${table.affiliatePayoutBatch.sendStartedAt} < ${BATCH_LEASE_SQL}`
					)
				)
			)
			.returning({ id: table.affiliatePayoutBatch.id });
		if (takenOver.length === 0) return 'not_approved';
		amountMinor = batch.sendAmountMinor;
		sentTo = batch.sendStripeAccountId;
	}

	// One transfer per funding charge, each bound to it (source_transaction), so no leg can draw on another brand.
	// Legs come only from the lines fixed at claim time, never from a fresh query, so a resume sees the same legs.
	const legs = await fundingLegs(db, await loadBatchLines(db, batchId));
	if (!legs) return await flagUnbound(batchId, amountMinor, batch.currency);

	let existing: FoundTransfer[] = [];
	if (batch.status === 'sending') {
		try {
			existing = await listTransfersByMetadata(client, {
				destination: sentTo ?? account.stripeAccountId,
				key: 'batch_id',
				value: batchId,
				excludeKeys: ['credit_id']
			});
		} catch {
			return 'no_account';
		}
	}
	// A transfer sent before bound transfers existed carries no source_charge and covers the whole batch.
	const wholeBatch = existing.find((transfer) => !transfer.metadata?.source_charge);
	// No commission lines (credit only): any transfer carrying this batch id already covers it.
	const coveringTransfer = wholeBatch ?? (legs.length === 0 ? existing[0] : undefined);
	let sendLegs: (FundingLeg & { amountMinor: number; key: string })[];
	const transferIds = new Map<string, string>();
	if (coveringTransfer && legs.length === 0) {
		sendLegs = [
			{
				chargeId: coveringTransfer.metadata?.source_charge ?? '',
				orderId: 0,
				weightMinor: 0,
				amountMinor,
				key: `affiliate-batch:${batchId}`
			}
		];
		transferIds.set(sendLegs[0].chargeId, coveringTransfer.id);
	} else {
		// Credit (money no charge of this batch funded) is never bound to an unrelated charge: hold it for a person.
		if ((batch.status === 'sending' ? batch.creditAppliedMinor : 0) > 0 || legs.length === 0) {
			if (!coveringTransfer) return await flagCreditUnbound(batchId, amountMinor, batch.currency);
		}
		// Each leg is at most its own commissions: the bound amount is the send amount, which carries no credit here.
		const legAmounts = apportionMinor(
			amountMinor,
			legs.map((leg) => leg.weightMinor)
		);
		sendLegs = legs
			.map((leg, index) => ({
				...leg,
				amountMinor: legAmounts[index],
				key: `affiliate-batch:${batchId}:${leg.chargeId}`
			}))
			.filter((leg) => leg.amountMinor > 0);
		for (const leg of sendLegs) {
			const found =
				wholeBatch ??
				existing.find((transfer) => transfer.metadata?.source_charge === leg.chargeId);
			if (found) transferIds.set(leg.chargeId, found.id);
		}
	}
	const missing = sendLegs.filter((leg) => !transferIds.has(leg.chargeId));
	if (missing.length > 0 && batch.status === 'sending' && sentTo !== account.stripeAccountId) {
		// The account changed since the claim (or was never recorded) and the earlier send cannot be proven absent.
		await flagForManualReview({
			key: `affiliate-batch:${batchId}`,
			kind: 'affiliate',
			reason: 'destination_changed_manual_review',
			batchId,
			amountMinor,
			currency: batch.currency
		});
		return 'manual_review';
	}
	if (missing.length > 0) {
		// A resumed claim that Stripe does not hold yet is about to create its transfers: same float rule applies.
		if (
			!(await affiliateFloatAllows(client, {
				currency: batch.currency,
				sendMinor: missing.reduce((sum, leg) => sum + leg.amountMinor, 0),
				floatMinor
			}))
		) {
			await markBatchBlocked(batchId, 'float');
			return 'float_blocked';
		}
		// Legs this sender created in this run: recorded, or held for an admin, but never dropped.
		const created: CreatedLeg[] = [];
		const park = () =>
			recordLegsOrHold({
				batchId,
				leaseToken,
				payoutId: payout.id,
				affiliateId: payout.affiliateId,
				currency: batch.currency,
				destination: account.stripeAccountId as string,
				legs: created,
				now
			});
		for (const leg of missing) {
			// Per-leg gate: still `sending`, still this sender's token, no open hold. Otherwise create nothing more.
			if (!(await batchLegGate(batchId, leaseToken))) {
				await park();
				return 'manual_review';
			}
			try {
				const transfer = await createTransfer(
					client,
					{
						amount: leg.amountMinor,
						currency: batch.currency.toLowerCase(),
						destination: account.stripeAccountId,
						source_transaction: leg.chargeId,
						metadata: {
							batch_id: batchId,
							affiliate_id: String(payout.affiliateId),
							source_charge: leg.chargeId
						}
					},
					{ ref: orderRef(leg.orderId), kind: 'affiliate_transfer' },
					// "Retry after fix" bumps the attempt: a refused request's key would replay the refusal.
					{ idempotencyKey: batch.sendAttempt ? `${leg.key}:r${batch.sendAttempt}` : leg.key }
				);
				transferIds.set(leg.chargeId, transfer.id);
				const actualMinor = (transfer as { amount?: unknown }).amount;
				created.push({
					chargeId: leg.chargeId,
					key: leg.key,
					transferId: transfer.id,
					amountMinor: typeof actualMinor === 'number' ? actualMinor : leg.amountMinor
				});
			} catch (error) {
				// A leg Stripe definitively refuses (not a low balance) will never succeed: hold the batch for a person.
				if (isUnrecoverableLegRefusal(error)) {
					console.error(
						'[Affiliate batch] Transfer refused',
						batchId,
						redactSecrets(String((error as Error)?.message ?? error))
					);
					await park();
					return await flagLegRefused(batchId, amountMinor, batch.currency);
				}
				// Transient: the batch stays `sending`; the next run finds the legs Stripe already holds before creating any.
				console.error(
					'[Affiliate batch] Transfer failed; batch left in sending',
					batchId,
					redactSecrets(String((error as Error)?.message ?? error))
				);
				// Keep the reason where the console reads it. The same leg row is turned into the succeeded
				// transfer if a later run sends it.
				await db
					.insert(table.payoutTransfer)
					.values({
						id: crypto.randomUUID(),
						kind: 'affiliate',
						batchId,
						payoutId: payout.id,
						stripeAccountId: sentTo ?? account.stripeAccountId,
						amountMinor: leg.amountMinor,
						currency: batch.currency,
						// `pending` + a `transfer_failed;...` reason is the transient state; `failed` is reserved for manual review.
						status: 'pending',
						failureReason: encodeTransferFailure(error),
						idempotencyKey: leg.key,
						sourceTransaction: leg.chargeId,
						createdAt: now,
						updatedAt: sql`now()`
					})
					.onConflictDoUpdate({
						target: table.payoutTransfer.idempotencyKey,
						set: { failureReason: encodeTransferFailure(error), updatedAt: sql`now()` }
					});
				await park();
				return 'no_account';
			}
		}
	}
	// Conditional close: only while this sender still holds the batch (row count checked); everything else rolls back.
	const closed = await db.transaction(async (tx) => {
		const rows = await tx
			.update(table.affiliatePayoutBatch)
			.set({ status: 'paid', blockedReason: null, blockedAt: null })
			.where(
				and(
					eq(table.affiliatePayoutBatch.id, batchId),
					eq(table.affiliatePayoutBatch.status, 'sending'),
					eq(table.affiliatePayoutBatch.sendLeaseToken, leaseToken)
				)
			)
			.returning({ id: table.affiliatePayoutBatch.id });
		if (rows.length === 0) return false;
		for (const commissionId of dueIds) {
			await AffiliateCommissionService.recordLifecycleEvent(tx, {
				commissionId,
				eventType: 'paid',
				eventReference: `commission:${commissionId}:paid`,
				payoutId: payout.id,
				causationReference: `batch:${batchId}`,
				now
			});
		}
		for (const leg of sendLegs) {
			const stripeTransferId = transferIds.get(leg.chargeId) ?? null;
			await tx
				.insert(table.payoutTransfer)
				.values({
					id: crypto.randomUUID(),
					kind: 'affiliate',
					batchId,
					payoutId: payout.id,
					stripeAccountId: sentTo ?? account.stripeAccountId,
					amountMinor: leg.amountMinor,
					currency: batch.currency,
					status: 'succeeded',
					idempotencyKey: leg.key,
					stripeTransferId,
					sourceTransaction: leg.chargeId || null,
					createdAt: now,
					updatedAt: sql`now()`
				})
				.onConflictDoUpdate({
					target: table.payoutTransfer.idempotencyKey,
					set: { status: 'succeeded', stripeTransferId, failureReason: null, updatedAt: sql`now()` }
				});
		}
		// A `pending` row under the pre-leg key (written before per-leg keys) is superseded by the legs just written.
		await tx
			.update(table.payoutTransfer)
			.set({ status: 'skipped', failureReason: 'superseded_by_legs', updatedAt: sql`now()` })
			.where(
				and(
					eq(table.payoutTransfer.idempotencyKey, `affiliate-batch:${batchId}`),
					eq(table.payoutTransfer.status, 'pending')
				)
			);
		return true;
	});
	if (!closed) {
		// Lost the batch (taken over, or closed by an admin) after creating legs: hold them, never drop them.
		await recordLegsOrHold({
			batchId,
			leaseToken,
			payoutId: payout.id,
			affiliateId: payout.affiliateId,
			currency: batch.currency,
			destination: account.stripeAccountId,
			legs: missing.flatMap((leg) => {
				const transferId = transferIds.get(leg.chargeId);
				return transferId
					? [{ chargeId: leg.chargeId, key: leg.key, transferId, amountMinor: leg.amountMinor }]
					: [];
			}),
			now
		});
		return 'manual_review';
	}
	return 'paid';
}

type CreatedLeg = { chargeId: string; key: string; transferId: string; amountMinor: number };

/**
 * The batch per-leg send gate (fencing token), one committed transaction right before each leg's Stripe create: the
 * batch row is locked and the sender proceeds only if the batch is still `sending`, still carries its token and has no
 * open review hold. Stamps `send_last_sent_at`, which nothing clears.
 */
async function batchLegGate(batchId: string, leaseToken: string): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const [batch] = await tx
			.select({
				status: table.affiliatePayoutBatch.status,
				token: table.affiliatePayoutBatch.sendLeaseToken
			})
			.from(table.affiliatePayoutBatch)
			.where(eq(table.affiliatePayoutBatch.id, batchId))
			.for('update');
		if (!batch || batch.status !== 'sending' || !leaseToken || batch.token !== leaseToken) {
			return false;
		}
		const [hold] = await tx
			.select({ id: table.payoutTransfer.id })
			.from(table.payoutTransfer)
			.where(
				and(
					eq(table.payoutTransfer.idempotencyKey, `affiliate-batch:${batchId}:review`),
					eq(table.payoutTransfer.status, 'failed')
				)
			)
			.limit(1);
		if (hold) return false;
		await tx
			.update(table.affiliatePayoutBatch)
			.set({ sendLastSentAt: sql`now()` })
			.where(eq(table.affiliatePayoutBatch.id, batchId));
		return true;
	});
}

/**
 * Legs a sender created but has not recorded. While it still holds the batch (same token, still `sending`) they are
 * recorded as succeeded legs. If another sender now holds it, that sender adopts them by listing. If the batch was
 * closed meanwhile (paid, settled outside Stripe), each becomes an unrecorded-transfer hold for an admin (count as paid,
 * or reversed at Stripe). A transfer some payout_transfer row already records is left alone.
 */
async function recordLegsOrHold(input: {
	batchId: string;
	leaseToken: string;
	payoutId: string;
	affiliateId: number;
	currency: string;
	destination: string;
	legs: CreatedLeg[];
	now: Date;
}): Promise<void> {
	if (input.legs.length === 0) return;
	await db.transaction(async (tx) => {
		const [batch] = await tx
			.select({
				status: table.affiliatePayoutBatch.status,
				token: table.affiliatePayoutBatch.sendLeaseToken
			})
			.from(table.affiliatePayoutBatch)
			.where(eq(table.affiliatePayoutBatch.id, input.batchId))
			.for('update');
		const holdsBatch = batch?.status === 'sending' && batch.token === input.leaseToken;
		for (const leg of input.legs) {
			if (holdsBatch) {
				await tx
					.insert(table.payoutTransfer)
					.values({
						id: crypto.randomUUID(),
						kind: 'affiliate',
						batchId: input.batchId,
						payoutId: input.payoutId,
						stripeAccountId: input.destination,
						amountMinor: leg.amountMinor,
						currency: input.currency,
						status: 'succeeded',
						idempotencyKey: leg.key,
						stripeTransferId: leg.transferId,
						sourceTransaction: leg.chargeId,
						createdAt: input.now,
						updatedAt: sql`now()`
					})
					.onConflictDoUpdate({
						target: table.payoutTransfer.idempotencyKey,
						set: {
							status: 'succeeded',
							stripeTransferId: leg.transferId,
							failureReason: null,
							updatedAt: sql`now()`
						}
					});
				continue;
			}
			// Still sending under another sender: it finds this leg by listing and records it (a hold would count it twice).
			if (batch?.status === 'sending') continue;
			const [recorded] = await tx
				.select({ id: table.payoutTransfer.id })
				.from(table.payoutTransfer)
				.where(eq(table.payoutTransfer.stripeTransferId, leg.transferId))
				.limit(1);
			if (recorded) continue;
			await tx
				.insert(table.affiliateUnrecordedTransfer)
				.values({
					id: crypto.randomUUID(),
					stripeTransferId: leg.transferId,
					affiliateId: input.affiliateId,
					currency: input.currency,
					amountMinor: leg.amountMinor,
					destination: input.destination,
					batchId: input.batchId,
					reason: BATCH_UNRECORDABLE_HOLD
				})
				.onConflictDoNothing();
		}
	});
}

type BatchLine = { commissionId: string; sentMinor: number };
type FundingLeg = { chargeId: string; orderId: number; weightMinor: number };

/** The lines fixed on a batch at claim time. */
async function loadBatchLines(executor: any, batchId: string): Promise<BatchLine[]> {
	return await executor
		.select({
			commissionId: table.affiliatePayoutBatchLine.commissionId,
			sentMinor: table.affiliatePayoutBatchLine.sentMinor
		})
		.from(table.affiliatePayoutBatchLine)
		.where(eq(table.affiliatePayoutBatchLine.batchId, batchId));
}

/**
 * The charges that fund a batch, weighted by what each contributed (sorted, so a resume sees the same legs).
 * Empty when the batch has no commission (credit only). Null when any contributing order has no charge: that
 * batch cannot be bound, so nothing is sent.
 */
async function fundingLegs(executor: any, lines: BatchLine[]): Promise<FundingLeg[] | null> {
	const weighted = lines.filter((line) => line.sentMinor > 0);
	if (weighted.length === 0) return [];
	const rows: { commissionId: string; orderId: number; chargeId: string | null }[] = await executor
		.select({
			commissionId: table.affiliateCommissionLedger.id,
			orderId: table.order.id,
			chargeId: table.order.stripeChargeId
		})
		.from(table.affiliateCommissionLedger)
		.innerJoin(table.order, eq(table.order.id, table.affiliateCommissionLedger.sourceOrderId))
		.where(
			inArray(
				table.affiliateCommissionLedger.id,
				weighted.map((line) => line.commissionId)
			)
		);
	const byCommission = new Map(rows.map((row) => [row.commissionId, row]));
	const byCharge = new Map<string, FundingLeg>();
	for (const line of weighted) {
		const row = byCommission.get(line.commissionId);
		if (!row?.chargeId) return null;
		const leg = byCharge.get(row.chargeId) ?? {
			chargeId: row.chargeId,
			orderId: row.orderId,
			weightMinor: 0
		};
		leg.weightMinor += line.sentMinor;
		byCharge.set(row.chargeId, leg);
	}
	return [...byCharge.values()].sort((a, b) => (a.chargeId < b.chargeId ? -1 : 1));
}

/** Stripe refused a leg for a reason retrying cannot fix (a low platform balance is not one). */
function isUnrecoverableLegRefusal(error: unknown): boolean {
	return (
		isDefinitiveStripeRefusal(error) &&
		(error as { code?: unknown }).code !== 'balance_insufficient'
	);
}

async function flagCreditUnbound(batchId: string, amountMinor: number, currency: string) {
	await flagForManualReview({
		key: `affiliate-batch:${batchId}`,
		kind: 'affiliate',
		reason: 'credit_unbound_manual_review',
		batchId,
		amountMinor,
		currency
	});
	return 'manual_review' as const;
}

async function flagLegRefused(batchId: string, amountMinor: number, currency: string) {
	await flagForManualReview({
		key: `affiliate-batch:${batchId}`,
		kind: 'affiliate',
		reason: 'transfer_refused_manual_review',
		batchId,
		amountMinor,
		currency
	});
	return 'manual_review' as const;
}

/** A batch whose funding charge is unknown is held for a person: sending it unbound could spend another brand's money. */
async function flagUnbound(batchId: string, amountMinor: number, currency: string) {
	await flagForManualReview({
		key: `affiliate-batch:${batchId}`,
		kind: 'affiliate',
		reason: 'funding_charge_missing_manual_review',
		batchId,
		amountMinor,
		currency
	});
	return 'manual_review' as const;
}

export { payableBalance };

/** Approve a waiting batch (one conditional UPDATE, so a double click approves once) and send it when the gate is open. */
export async function approveAffiliateBatch(
	batchId: string,
	source: Record<string, string | undefined>,
	client: AffiliateTransferClient | null,
	now = new Date(),
	approvedBy: string | null = null
): Promise<{ paid: boolean; reason: string }> {
	const approved = await db
		.update(table.affiliatePayoutBatch)
		.set({
			status: 'approved',
			approvedAt: sql`now()`,
			approvedBy,
			blockedReason: null,
			blockedAt: null
		})
		.where(
			and(
				eq(table.affiliatePayoutBatch.id, batchId),
				eq(table.affiliatePayoutBatch.status, 'pending_approval')
			)
		)
		.returning({ id: table.affiliatePayoutBatch.id });
	if (approved.length === 0) return { paid: false, reason: 'not_pending' };
	if (affiliateBatchGate(source).action !== 'pay' || !client) {
		return { paid: false, reason: 'not_ready' };
	}
	const outcome = await payApprovedAffiliateBatch(client, batchId, now, source);
	return { paid: outcome === 'paid', reason: outcome };
}

type SellerTransferPreview = {
	count: number;
	totalMinor: number;
	byCurrency: { currency: string; totalMinor: number }[];
	/** The earnings the approval covers; a run for an approval sends nothing outside this set. */
	earningIds: string[];
};

/**
 * What a seller-transfer run would try to pay: released earnings with no transfer row yet, an active destination, a
 * charge to draw from and no open refund or dispute hold. The total is each earning's net (before debt netting), so it
 * is an upper bound of what is sent; the admin approves exactly this number.
 */
export async function previewSellerTransfers(): Promise<SellerTransferPreview> {
	const released: {
		earningId: string;
		sellerId: number;
		netMinor: number;
		currency: string;
		orderId: number;
	}[] = await db
		.select({
			earningId: table.sellerEarning.id,
			sellerId: table.sellerEarning.sellerId,
			netMinor: table.sellerEarning.netMinor,
			currency: table.sellerEarning.currency,
			orderId: table.sellerEarning.orderId
		})
		.from(table.sellerEarningEvent)
		.innerJoin(table.sellerEarning, eq(table.sellerEarningEvent.earningId, table.sellerEarning.id))
		.where(eq(table.sellerEarningEvent.eventType, 'released'));
	const preview: SellerTransferPreview = {
		count: 0,
		totalMinor: 0,
		byCurrency: [],
		earningIds: []
	};
	if (released.length === 0) return preview;
	const sent = new Set(
		(
			await db
				.select({
					key: table.payoutTransfer.idempotencyKey,
					status: table.payoutTransfer.status
				})
				.from(table.payoutTransfer)
				.where(
					inArray(
						table.payoutTransfer.idempotencyKey,
						released.map((row) => `seller-transfer:${row.earningId}`)
					)
				)
		)
			// A `pending` row is a claim a run may resume, so it stays in the approved set; any other row is settled.
			.filter((row) => row.status !== 'pending')
			.map((row) => row.key)
	);
	const accounts = await db
		.select({
			sellerId: table.payoutAccount.sellerId,
			stripeAccountId: table.payoutAccount.stripeAccountId,
			transfersActive: table.payoutAccount.transfersActive
		})
		.from(table.payoutAccount)
		.where(
			inArray(
				table.payoutAccount.sellerId,
				released.map((row) => row.sellerId)
			)
		);
	const payable = new Set(
		accounts.filter((row) => row.stripeAccountId && row.transfersActive).map((row) => row.sellerId)
	);
	const orderIds = [...new Set(released.map((row) => row.orderId))];
	const charged = new Set(
		(
			await db
				.select({ id: table.order.id, chargeId: table.order.stripeChargeId })
				.from(table.order)
				.where(inArray(table.order.id, orderIds))
		)
			.filter((row) => row.chargeId)
			.map((row) => row.id)
	);
	const held = new Set(
		(
			await db
				.select({ orderId: table.orderBalanceHold.orderId })
				.from(table.orderBalanceHold)
				.where(
					and(
						inArray(table.orderBalanceHold.orderId, orderIds),
						eq(table.orderBalanceHold.status, 'open')
					)
				)
		).map((row) => row.orderId)
	);
	const totals = new Map<string, number>();
	for (const row of released) {
		if (sent.has(`seller-transfer:${row.earningId}`) || held.has(row.orderId)) continue;
		if (!payable.has(row.sellerId) || !charged.has(row.orderId)) continue;
		preview.count += 1;
		preview.earningIds.push(row.earningId);
		preview.totalMinor += row.netMinor;
		totals.set(row.currency, (totals.get(row.currency) ?? 0) + row.netMinor);
	}
	preview.byCurrency = [...totals].map(([currency, totalMinor]) => ({ currency, totalMinor }));
	return preview;
}

/**
 * Seller transfers go through the same gates as an affiliate batch: an admin approves the exact total they were shown
 * (a changed total voids the approval, nothing is sent), and the Stripe AVAILABLE balance must cover it above the float
 * (`affiliateFloatAllows`, `AFFILIATE_PAYOUT_FLOAT_MINOR`). The approver is stored on every transfer row it creates.
 */
export async function approveSellerTransfers(
	source: Record<string, string | undefined>,
	client: AffiliateTransferClient | null,
	input: { approvedBy: string; expectedByCurrency: Record<string, number> }
): Promise<{ skipped: boolean; reason: string; transferred: number }> {
	const gate = sellerTransferGate(source);
	if (gate !== 'ready') return { skipped: true, reason: gate, transferred: 0 };
	if (!client) return { skipped: true, reason: 'no_client', transferred: 0 };
	const preview = await previewSellerTransfers();
	// Per currency, both ways: a new currency or a missing one voids the approval too.
	const shown = Object.entries(input.expectedByCurrency).filter(([, minor]) => minor > 0);
	const matches =
		shown.length === preview.byCurrency.length &&
		preview.byCurrency.every((part) => input.expectedByCurrency[part.currency] === part.totalMinor);
	if (!matches) {
		return { skipped: true, reason: 'needs_approval', transferred: 0 };
	}
	if (preview.count === 0) return { skipped: false, reason: 'nothing_due', transferred: 0 };
	const floatMinor = readOptionalMinor(source, 'AFFILIATE_PAYOUT_FLOAT_MINOR');
	if (floatMinor === null) return { skipped: true, reason: 'float_blocked', transferred: 0 };
	for (const part of preview.byCurrency) {
		const allowed = await affiliateFloatAllows(client, {
			currency: part.currency,
			sendMinor: part.totalMinor,
			floatMinor
		});
		if (!allowed) return { skipped: true, reason: 'float_blocked', transferred: 0 };
	}
	return runSellerTransfers(source, client, {
		approvedBy: input.approvedBy,
		earningIds: new Set(preview.earningIds)
	});
}

/** Days after which seller debt is absorbed by the store; unset or invalid means the owner's 180. */
export function sellerDebtAbsorbDays(source: Record<string, string | undefined>): number {
	const days = Number(source.PAYOUT_SELLER_DEBT_ABSORB_DAYS);
	return Number.isInteger(days) && days > 0 ? days : 180;
}

type DatedEvent = StoredLedgerEvent & { createdAt: Date };

const REPAYMENT_REASONS = new Set(['debt_settled', 'debt_absorbed', 'debt_restored']);
const CREDIT_TYPES = new Set(['reversal_credited', 'debt_credited', 'fee_credited']);

/**
 * How much of one seller's debt (all earnings, one currency) the store may write off. FIFO: repayments (settled
 * against transfers, earlier write-offs, less restorations) are applied to the OLDEST debt first, so the old side is
 * gross debt older than the cutoff minus every repayment to date. Released earnings not yet paid will net the debt
 * first (oldest first), so only the part they cannot cover is written off.
 */
export function absorbableDebtMinor(input: {
	lists: DatedEvent[][];
	unpaidReleasedMinor: number;
	cutoff: Date;
}): number {
	const { lists, cutoff } = input;
	const owedMinor = lists.reduce((sum, list) => sum + earningBalance(list).nettableDebtMinor, 0);
	const grossOldMinor = lists.reduce(
		(sum, list) =>
			sum +
			earningBalance(
				list.filter(
					(event) =>
						CREDIT_TYPES.has(event.eventType) ||
						(event.createdAt < cutoff && !REPAYMENT_REASONS.has(event.reasonCode ?? ''))
				)
			).nettableDebtMinor,
		0
	);
	let repaidMinor = 0;
	for (const event of lists.flat()) {
		if (event.eventType === 'debt' && REPAYMENT_REASONS.has(event.reasonCode ?? '')) {
			repaidMinor += -event.amountDeltaMinor;
		}
	}
	const oldRemainingMinor = Math.max(grossOldMinor - repaidMinor, 0);
	return Math.max(
		Math.min(owedMinor, oldRemainingMinor - Math.max(input.unpaidReleasedMinor, 0)),
		0
	);
}

type AbsorbMode = { write: false } | { write: true; approvedBy: string };

async function runAbsorption(
	source: Record<string, string | undefined>,
	now: Date,
	mode: AbsorbMode
): Promise<{ absorbedMinor: number; sellers: number }> {
	const cutoff = new Date(now.getTime() - sellerDebtAbsorbDays(source) * 24 * 60 * 60 * 1000);
	const groups: { sellerId: number; currency: string }[] = await db
		.selectDistinct({
			sellerId: table.sellerEarning.sellerId,
			currency: table.sellerEarningEvent.currency
		})
		.from(table.sellerEarningEvent)
		.innerJoin(table.sellerEarning, eq(table.sellerEarningEvent.earningId, table.sellerEarning.id))
		.where(
			and(
				eq(table.sellerEarningEvent.eventType, 'debt'),
				sql`${table.sellerEarningEvent.createdAt} < ${cutoff.toISOString()}::timestamptz`
			)
		);
	let absorbedMinor = 0;
	let sellers = 0;
	for (const group of groups) {
		const absorbed = await db.transaction(async (tx) => {
			const earnings = await tx
				.select({ id: table.sellerEarning.id })
				.from(table.sellerEarning)
				.where(
					and(
						eq(table.sellerEarning.sellerId, group.sellerId),
						eq(table.sellerEarning.currency, group.currency)
					)
				)
				.orderBy(table.sellerEarning.id)
				.for('update');
			const byEarning = new Map<string, DatedEvent[]>();
			const released: string[] = [];
			for (const earning of earnings) {
				const rows: DatedEvent[] = await tx
					.select({
						earningId: table.sellerEarningEvent.earningId,
						eventType: table.sellerEarningEvent.eventType,
						amountDeltaMinor: table.sellerEarningEvent.amountDeltaMinor,
						reasonCode: table.sellerEarningEvent.reasonCode,
						eventReference: table.sellerEarningEvent.eventReference,
						creditsReference: table.sellerEarningEvent.creditsReference,
						stripeReversalId: table.sellerEarningEvent.stripeReversalId,
						createdAt: table.sellerEarningEvent.createdAt
					})
					.from(table.sellerEarningEvent)
					.where(eq(table.sellerEarningEvent.earningId, earning.id));
				byEarning.set(earning.id, rows);
				if (rows.some((row) => row.eventType === 'released')) released.push(earning.id);
			}
			// Released earnings with no transfer row will be paid later, whatever the account state is today.
			let unpaidReleasedMinor = 0;
			if (released.length > 0) {
				const sent = new Set(
					(
						await tx
							.select({ key: table.payoutTransfer.idempotencyKey })
							.from(table.payoutTransfer)
							.where(
								inArray(
									table.payoutTransfer.idempotencyKey,
									released.map((id) => `seller-transfer:${id}`)
								)
							)
					).map((row: { key: string }) => row.key)
				);
				for (const id of released) {
					if (sent.has(`seller-transfer:${id}`)) continue;
					const balance = earningBalance(byEarning.get(id) ?? []);
					unpaidReleasedMinor += Math.max(balance.netMinor - balance.preTransferReversalMinor, 0);
				}
			}
			let remaining = absorbableDebtMinor({
				lists: [...byEarning.values()],
				unpaidReleasedMinor,
				cutoff
			});
			if (remaining <= 0) return 0;
			const total = remaining;
			if (!mode.write) return total;
			for (const earning of earnings) {
				if (remaining <= 0) break;
				const list = byEarning.get(earning.id) ?? [];
				const take = Math.min(remaining, Math.max(earningBalance(list).nettableDebtMinor, 0));
				if (take <= 0) continue;
				const earlier = list.filter((event) => event.reasonCode === 'debt_absorbed').length;
				await tx.insert(table.sellerEarningEvent).values({
					id: crypto.randomUUID(),
					earningId: earning.id,
					eventType: 'debt',
					amountDeltaMinor: -take,
					currency: group.currency,
					eventReference: `seller-earning:${earning.id}:debt-absorbed:${earlier + 1}`,
					causationReference: `admin:${mode.approvedBy}`,
					reasonCode: 'debt_absorbed',
					createdAt: now
				});
				remaining -= take;
			}
			return total - remaining;
		});
		if (absorbed > 0) {
			absorbedMinor += absorbed;
			sellers += 1;
		}
	}
	return { absorbedMinor, sellers };
}

/** What "write off old debt" would write off right now (shown to the admin, who confirms this exact total). */
export function previewSellerDebtAbsorption(
	source: Record<string, string | undefined>,
	now = new Date()
): Promise<{ absorbedMinor: number; sellers: number }> {
	return runAbsorption(source, now, { write: false });
}

/**
 * Write off seller debt older than the absorb window, FIFO (see `absorbableDebtMinor`), as negative `debt` events with
 * reason `debt_absorbed` under the earning row locks; the admin id is stored as the event causation. The admin
 * confirms the exact total they were shown; a different total writes nothing. Idempotent.
 */
export async function absorbOldSellerDebt(
	source: Record<string, string | undefined>,
	input: { approvedBy: string; expectedTotalMinor: number },
	now = new Date()
): Promise<{ absorbedMinor: number; sellers: number; reason: 'done' | 'needs_approval' }> {
	const preview = await runAbsorption(source, now, { write: false });
	if (preview.absorbedMinor !== input.expectedTotalMinor) {
		return { absorbedMinor: 0, sellers: 0, reason: 'needs_approval' };
	}
	const done = await runAbsorption(source, now, { write: true, approvedBy: input.approvedBy });
	return { ...done, reason: 'done' };
}
