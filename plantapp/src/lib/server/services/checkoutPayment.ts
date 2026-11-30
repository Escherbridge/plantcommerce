import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { CheckoutDraftService } from './checkoutDraft';

// Draft/attempt bookkeeping only. Direct Stripe removed 2026-11-30; see src/lib/server/services/AGENTS.md.

const ACTIVE_ATTEMPT_STATUSES = [
	'pending_session',
	'checkout_created',
	'quarantined',
	'paid'
] as const;
/** A pending attempt older than this never got a session and is abandoned. */
const PENDING_ATTEMPT_TIMEOUT_MS = 3 * 60 * 1000;

export class CheckoutPaymentService {
	/**
	 * A cart changed after a draft was frozen from it: release that draft once it is past its expiry, so the next
	 * checkout is built from the current cart. `blocked` means a stale draft is still open and cannot be confirmed
	 * expired (no payment provider is connected), so it must not be reused.
	 */
	static async supersedeStaleCheckout(cartId: number): Promise<{ blocked: boolean }> {
		const [cart] = await db
			.select({ updatedAt: table.cart.updatedAt })
			.from(table.cart)
			.where(eq(table.cart.id, cartId))
			.limit(1);
		if (!cart) return { blocked: false };
		const drafts = await db
			.select()
			.from(table.checkoutDraft)
			.where(
				and(
					eq(table.checkoutDraft.sourceCartId, cartId),
					inArray(table.checkoutDraft.status, ['pending_session', 'checkout_created'])
				)
			);
		let blocked = false;
		for (const draft of drafts) {
			if (
				!draft.sourceCartUpdatedAt ||
				draft.sourceCartUpdatedAt.getTime() === cart.updatedAt.getTime()
			) {
				continue;
			}
			const [attempt] = await db
				.select()
				.from(table.checkoutPaymentAttempt)
				.where(
					and(
						eq(table.checkoutPaymentAttempt.draftId, draft.id),
						inArray(table.checkoutPaymentAttempt.status, [...ACTIVE_ATTEMPT_STATUSES])
					)
				)
				.orderBy(desc(table.checkoutPaymentAttempt.attemptNumber))
				.limit(1);
			const pastExpiry = draft.expiresAt.getTime() <= Date.now();
			if (!attempt) {
				await CheckoutDraftService.releaseReservations(draft.id, 'expired');
			} else if (attempt.status === 'checkout_created' && attempt.stripeSessionId) {
				// A session is never payable past the draft's expiry; before that there is no provider to confirm with.
				if (pastExpiry) {
					await this.releaseConfirmedExpiredAttempt(attempt.id);
				} else {
					blocked = true;
				}
			} else if (attempt.status === 'pending_session') {
				// No session id is recorded, so there is nothing to pay or expire here. In flight (under the timeout) blocks;
				// past the draft's expiry or the timeout the attempt failed ambiguously and is released.
				if (pastExpiry || Date.now() - attempt.updatedAt.getTime() > PENDING_ATTEMPT_TIMEOUT_MS) {
					await this.failPendingAttempt(attempt.id, 'stale_pending_attempt');
				} else {
					blocked = true;
				}
			}
			// A paid or quarantined attempt is already owned by the webhook / reconciliation; it never blocks a new cart.
		}
		return { blocked };
	}

	private static async releaseConfirmedExpiredAttempt(attemptId: string): Promise<boolean> {
		const [unlockedAttempt] = await db
			.select({ draftId: table.checkoutPaymentAttempt.draftId })
			.from(table.checkoutPaymentAttempt)
			.where(eq(table.checkoutPaymentAttempt.id, attemptId))
			.limit(1);
		if (!unlockedAttempt) {
			return false;
		}

		return await db.transaction(async (tx) => {
			const [draft] = await tx
				.select()
				.from(table.checkoutDraft)
				.where(eq(table.checkoutDraft.id, unlockedAttempt.draftId))
				.for('update');
			const [attempt] = await tx
				.select()
				.from(table.checkoutPaymentAttempt)
				.where(
					and(
						eq(table.checkoutPaymentAttempt.id, attemptId),
						eq(table.checkoutPaymentAttempt.draftId, unlockedAttempt.draftId)
					)
				)
				.for('update');
			const attemptIsExpirable =
				attempt?.status === 'checkout_created' || attempt?.status === 'quarantined';
			if (!draft || !attempt || !attemptIsExpirable || attempt.status !== draft.status) {
				return false;
			}

			const now = new Date();
			await tx
				.update(table.checkoutPaymentAttempt)
				.set({ status: 'expired', updatedAt: now })
				.where(eq(table.checkoutPaymentAttempt.id, attempt.id));
			return await CheckoutDraftService.releaseLockedDraftReservations(
				tx,
				draft,
				'expired',
				now,
				draft.status === 'quarantined'
			);
		});
	}

	private static async failPendingAttempt(attemptId: string, errorCode: string): Promise<boolean> {
		const [unlockedAttempt] = await db
			.select({ draftId: table.checkoutPaymentAttempt.draftId })
			.from(table.checkoutPaymentAttempt)
			.where(eq(table.checkoutPaymentAttempt.id, attemptId))
			.limit(1);
		if (!unlockedAttempt) {
			return false;
		}

		return await db.transaction(async (tx) => {
			const [draft] = await tx
				.select()
				.from(table.checkoutDraft)
				.where(eq(table.checkoutDraft.id, unlockedAttempt.draftId))
				.for('update');
			const [attempt] = await tx
				.select()
				.from(table.checkoutPaymentAttempt)
				.where(
					and(
						eq(table.checkoutPaymentAttempt.id, attemptId),
						eq(table.checkoutPaymentAttempt.draftId, unlockedAttempt.draftId)
					)
				)
				.for('update');

			if (
				!draft ||
				!attempt ||
				attempt.status !== 'pending_session' ||
				draft.status !== 'pending_session'
			) {
				return false;
			}

			const now = new Date();
			await tx
				.update(table.checkoutPaymentAttempt)
				.set({
					status: 'failed',
					lastErrorCode: errorCode,
					lastErrorMessage: 'Checkout session was never created',
					updatedAt: now
				})
				.where(eq(table.checkoutPaymentAttempt.id, attempt.id));
			return await CheckoutDraftService.releaseLockedDraftReservations(tx, draft, 'failed', now);
		});
	}
}

export default CheckoutPaymentService;
