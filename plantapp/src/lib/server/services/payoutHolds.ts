// Admin decisions on held affiliate money that need no payment provider. Direct Stripe removed 2026-11-30; see src/lib/server/AGENTS.md.
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';

export type HoldResult<T = Record<never, never>> =
	| ({ ok: true } & T)
	| { ok: false; message: string };
const refuse = (message: string) => ({ ok: false as const, message });

/** Hold reasons stored on existing rows; the console describes them. */
export const CREDIT_DESTINATION_HOLD = 'credit_destination_changed_manual_review';
export const CREDIT_AMOUNT_HOLD = 'credit_amount_mismatch_manual_review';
export const CREDIT_AFTER_CLOSE_HOLD = 'credit_transfer_after_close_manual_review';
export const RESUME_CHECK_FAILED = 'resume_check_failed';

type CreditItem = typeof table.affiliateCreditItem.$inferSelect;
type CreditPayment = typeof table.affiliateCreditPayment.$inferSelect;
type UnrecordedTransfer = typeof table.affiliateUnrecordedTransfer.$inferSelect;
const owedOn = (item: CreditItem) => item.amountMinor - item.settledMinor - item.writtenOffMinor;
const lastFour = (accountId: string) => accountId.slice(-4);

/** The same lock the batch builder and claimer take, so balance and credit are read from one state. */
async function lockAffiliateAccount(tx: any, affiliateId: number) {
	await tx
		.select({ id: table.payoutAccount.id })
		.from(table.payoutAccount)
		.where(eq(table.payoutAccount.affiliateId, affiliateId))
		.for('update');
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

/** For the console: every open unrecorded-transfer hold. */
export async function openUnrecordedTransfers(): Promise<UnrecordedTransfer[]> {
	return await db
		.select()
		.from(table.affiliateUnrecordedTransfer)
		.where(eq(table.affiliateUnrecordedTransfer.status, 'open'));
}
