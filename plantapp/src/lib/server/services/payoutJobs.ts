import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { earningBalance, type StoredLedgerEvent } from './sellerLedgerBalance';

// Ledger reads and the seller-debt write-off only. Transfer sending removed 2026-11-30; see AGENTS.md "Direct Stripe removed".

/** An affiliate batch leg that was created but could not be recorded: held for an admin. */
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
