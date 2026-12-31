import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { logEvent } from '$lib/server/logger';
import { sendOperatorAlert } from '$lib/server/services/alerts';
import { AffiliateCommissionService } from '$lib/server/services/affiliateCommission';
import { decimalToMinorUnits, minorUnitsToDecimal } from '$lib/server/services/checkoutDraft';
import { clawbackEarning } from '$lib/server/services/refundCore';
import { recordSellerEarnings } from '$lib/server/services/sellerEarningLedger';

export interface AzoaWebhookEvent {
	id: string;
	type: string;
	data?: Record<string, unknown>;
}

export interface AzoaWebhookOutcome {
	handled: boolean;
	outcome:
		| 'fulfilled'
		| 'already_fulfilled'
		| 'draft_not_found'
		| 'refunded'
		| 'already_refunded'
		| 'dispute_opened'
		| 'dispute_closed'
		| 'dispute_lost'
		| 'order_not_found'
		| 'payee_acknowledged'
		| 'ignored';
	orderId?: number;
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_MAX_SKEW_MS = 5 * 60 * 1000;

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Verify X-Azoa-Signature and X-Azoa-Timestamp matching AZOA Core/Webhooks/WebhookHmacSigner.cs:
 * preimage = be32(tsBytes.length) || tsBytes || rawBodyBytes
 * signature = lowercase hex HMAC-SHA256 (optional "sha256=" prefix stripped)
 * Fails closed when secret, signature, or timestamp is missing/invalid/stale.
 */
export function verifyAzoaSignature(
	rawBodyBytes: Uint8Array,
	signatureHeader: string | null | undefined,
	timestampHeader: string | null | undefined,
	secret: string | null | undefined,
	nowMs = Date.now(),
	maxSkewMs = DEFAULT_MAX_SKEW_MS
): boolean {
	if (!secret || !secret.trim()) return false;
	if (!signatureHeader || !signatureHeader.trim()) return false;
	if (!timestampHeader || !timestampHeader.trim()) return false;

	const normalizedTimestamp = timestampHeader.trim();
	const ts = Date.parse(normalizedTimestamp);
	if (Number.isNaN(ts) || Math.abs(nowMs - ts) > maxSkewMs) {
		return false;
	}

	const normalizedSignature = signatureHeader.trim();
	const hex = normalizedSignature.startsWith('sha256=')
		? normalizedSignature.slice(7)
		: normalizedSignature;
	if (!HEX_SHA256_RE.test(hex)) return false;

	const tsBytes = Buffer.from(normalizedTimestamp, 'utf8');
	const lenPrefix = Buffer.alloc(4);
	lenPrefix.writeUInt32BE(tsBytes.length, 0);

	const expected = createHmac('sha256', secret)
		.update(lenPrefix)
		.update(tsBytes)
		.update(rawBodyBytes)
		.digest();
	const provided = Buffer.from(hex, 'hex');
	if (expected.length !== provided.length) return false;
	return timingSafeEqual(expected, provided);
}

function readStringField(data: Record<string, unknown> | undefined, key: string): string | null {
	const value = data?.[key];
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function orderNumberFromReference(reference: string): string {
	const clean = reference
		.replace(/^cd_/, '')
		.replace(/[^a-zA-Z0-9]/g, '')
		.toUpperCase();
	return `AEV-${clean.slice(0, 16) || crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

async function consumeDraftReservations(
	tx: DbTransaction,
	draftId: string,
	now: Date
): Promise<void> {
	const reservations = await tx
		.select()
		.from(table.checkoutInventoryReservation)
		.where(
			and(
				eq(table.checkoutInventoryReservation.draftId, draftId),
				eq(table.checkoutInventoryReservation.status, 'active')
			)
		)
		.for('update');

	if (reservations.length === 0) return;

	const productIds = reservations
		.map((r: typeof table.checkoutInventoryReservation.$inferSelect) => r.productId)
		.sort((a: number, b: number) => a - b);
	const products = await tx
		.select()
		.from(table.product)
		.where(inArray(table.product.id, productIds))
		.orderBy(asc(table.product.id))
		.for('update');

	for (const reservation of reservations) {
		const product = products.find(
			(p: typeof table.product.$inferSelect) => p.id === reservation.productId
		);
		if (product) {
			await tx
				.update(table.product)
				.set({
					stockQuantity: Math.max(0, product.stockQuantity - reservation.quantity),
					reservedQuantity: Math.max(0, product.reservedQuantity - reservation.quantity),
					updatedAt: now
				})
				.where(eq(table.product.id, product.id));
		}
		await tx
			.update(table.checkoutInventoryReservation)
			.set({ status: 'consumed', consumedAt: now, updatedAt: now })
			.where(eq(table.checkoutInventoryReservation.id, reservation.id));
	}
}

async function handleOrderPaid(event: AzoaWebhookEvent, now: Date): Promise<AzoaWebhookOutcome> {
	const requestKey = readStringField(event.data, 'requestKey');
	if (!requestKey) {
		throw new Error('commerce.order.paid event is missing data.requestKey');
	}
	const checkoutSessionId = readStringField(event.data, 'checkoutSessionId');
	const eventCustomerEmail = readStringField(event.data, 'customerEmail');

	return await db.transaction(async (tx) => {
		const [draft] = await tx
			.select()
			.from(table.checkoutDraft)
			.where(eq(table.checkoutDraft.reference, requestKey))
			.limit(1)
			.for('update');

		if (!draft) {
			return { handled: false, outcome: 'draft_not_found' };
		}

		if (draft.status === 'fulfilled') {
			return { handled: true, outcome: 'already_fulfilled' };
		}

		const [existingOrder] = await tx
			.select({ id: table.order.id })
			.from(table.order)
			.where(eq(table.order.checkoutDraftId, draft.id))
			.limit(1);

		if (existingOrder) {
			await tx
				.update(table.checkoutDraft)
				.set({ status: 'fulfilled', updatedAt: now })
				.where(eq(table.checkoutDraft.id, draft.id));
			return { handled: true, outcome: 'already_fulfilled', orderId: existingOrder.id };
		}

		const draftItems = await tx
			.select()
			.from(table.checkoutDraftItem)
			.where(eq(table.checkoutDraftItem.draftId, draft.id))
			.orderBy(asc(table.checkoutDraftItem.productId));

		let customerEmail = eventCustomerEmail ?? draft.customerEmail;
		if (!customerEmail && draft.userId) {
			const [buyerUser] = await tx
				.select({ email: table.user.email })
				.from(table.user)
				.where(eq(table.user.id, draft.userId))
				.limit(1);
			customerEmail = buyerUser?.email ?? null;
		}
		customerEmail = customerEmail ?? 'noreply@aevani.local';

		const [createdOrder] = await tx
			.insert(table.order)
			.values({
				orderNumber: orderNumberFromReference(draft.reference),
				checkoutDraftId: draft.id,
				userId: draft.userId,
				affiliateLinkId: draft.affiliateLinkId,
				status: 'confirmed',
				totalAmount: minorUnitsToDecimal(draft.totalMinor),
				subtotalAmount: minorUnitsToDecimal(draft.subtotalMinor),
				taxAmount: minorUnitsToDecimal(draft.taxMinor),
				shippingAmount: minorUnitsToDecimal(draft.shippingMinor),
				discountAmount: minorUnitsToDecimal(draft.discountMinor),
				affiliateCommission: minorUnitsToDecimal(draft.affiliateCommissionMinor),
				shippingAddress: draft.shippingAddress,
				billingAddress: draft.billingAddress,
				customerEmail,
				customerPhone: draft.customerPhone,
				stripeSessionId: checkoutSessionId,
				transferGroup: draft.reference,
				createdAt: now,
				updatedAt: now
			})
			.returning();

		if (draftItems.length > 0) {
			await tx.insert(table.orderItem).values(
				draftItems.map((item) => ({
					orderId: createdOrder.id,
					productId: item.productId,
					productName: item.productName,
					productSku: item.productSku,
					quantity: item.quantity,
					unitPrice: minorUnitsToDecimal(item.unitPriceMinor),
					totalPrice: minorUnitsToDecimal(item.totalPriceMinor),
					sellerId: item.sellerId,
					createdAt: now
				}))
			);
		}

		await recordSellerEarnings(tx, {
			orderId: createdOrder.id,
			currency: draft.currency,
			lines: draftItems.map((item) => ({
				sellerId: item.sellerId,
				totalPriceMinor: item.totalPriceMinor
			})),
			shippingMinor: draft.shippingMinor,
			now
		});

		if (
			AffiliateCommissionService.isEnabled() &&
			draft.affiliateLinkId &&
			draft.affiliateCommissionMinor > 0
		) {
			const webhookEventId = `azoa:${event.id}`;
			const payloadDigest = createHash('sha256').update(event.id).digest('hex');
			await tx
				.insert(table.stripeWebhookEvent)
				.values({
					id: webhookEventId,
					eventType: event.type,
					status: 'processing',
					attemptCount: 1,
					payloadDigest,
					receivedAt: now,
					processingAt: now
				})
				.onConflictDoNothing();

			await AffiliateCommissionService.recordPaidCommission(tx, {
				draft,
				order: createdOrder,
				stripeWebhookEventId: webhookEventId,
				now
			});

			await tx
				.update(table.stripeWebhookEvent)
				.set({ status: 'processed', processedAt: now })
				.where(eq(table.stripeWebhookEvent.id, webhookEventId));
		}

		await consumeDraftReservations(tx, draft.id, now);

		await tx
			.update(table.checkoutPaymentAttempt)
			.set({ status: 'paid', updatedAt: now })
			.where(
				and(
					eq(table.checkoutPaymentAttempt.draftId, draft.id),
					inArray(table.checkoutPaymentAttempt.status, [
						'pending_session',
						'checkout_created',
						'quarantined'
					])
				)
			);

		await tx
			.update(table.checkoutDraft)
			.set({ status: 'fulfilled', updatedAt: now })
			.where(eq(table.checkoutDraft.id, draft.id));

		if (draft.sourceCartId !== null && draft.sourceCartUpdatedAt !== null) {
			const [cartRow] = await tx
				.select({ id: table.cart.id, updatedAt: table.cart.updatedAt })
				.from(table.cart)
				.where(eq(table.cart.id, draft.sourceCartId))
				.limit(1)
				.for('update');
			if (cartRow && cartRow.updatedAt.getTime() === draft.sourceCartUpdatedAt.getTime()) {
				await tx.delete(table.cartItem).where(eq(table.cartItem.cartId, cartRow.id));
			}
		}

		return { handled: true, outcome: 'fulfilled', orderId: createdOrder.id };
	});
}

async function handleOrderRefunded(
	event: AzoaWebhookEvent,
	now: Date
): Promise<AzoaWebhookOutcome> {
	const requestKey =
		readStringField(event.data, 'orderRequestKey') ?? readStringField(event.data, 'requestKey');
	const checkoutSessionId = readStringField(event.data, 'checkoutSessionId');
	if (!requestKey && !checkoutSessionId) {
		return { handled: false, outcome: 'order_not_found' };
	}

	const lookupCondition = requestKey
		? eq(table.order.transferGroup, requestKey)
		: checkoutSessionId
			? eq(table.order.stripeSessionId, checkoutSessionId)
			: null;
	if (!lookupCondition) {
		return { handled: false, outcome: 'order_not_found' };
	}

	const sourceKey = `azoa:${event.id}`;

	return await db.transaction(async (tx) => {
		const [found] = await tx
			.select({
				id: table.order.id,
				status: table.order.status,
				totalAmount: table.order.totalAmount
			})
			.from(table.order)
			.where(lookupCondition)
			.limit(1)
			.for('update');

		if (!found) {
			return { handled: false, outcome: 'order_not_found' };
		}
		if (found.status === 'refunded') {
			return { handled: true, outcome: 'already_refunded', orderId: found.id };
		}

		await tx
			.update(table.order)
			.set({ status: 'refunded', updatedAt: now })
			.where(eq(table.order.id, found.id));

		const orderTotalMinor = found.totalAmount ? decimalToMinorUnits(found.totalAmount) : 0;
		const earnings = await tx
			.select()
			.from(table.sellerEarning)
			.where(eq(table.sellerEarning.orderId, found.id));

		for (const earning of earnings) {
			await clawbackEarning(tx, earning, {
				refundedMinor: earning.netMinor,
				totalMinor: earning.netMinor,
				orderTotalMinor,
				sourceKey,
				objectId: event.id,
				cumulative: true,
				reasonCode: 'refund',
				feeMinor: 0,
				sellerPaysFee: false,
				now
			});
		}

		if (AffiliateCommissionService.isEnabled()) {
			await AffiliateCommissionService.reverseCommissionsForOrder(
				tx,
				found.id,
				'refund',
				sourceKey,
				now
			);
		}

		return { handled: true, outcome: 'refunded', orderId: found.id };
	});
}

type NormalizedDisputeStatus = 'open' | 'closed' | 'lost';

function normalizeDisputeStatus(
	eventType: string,
	rawStatus: string | null
): NormalizedDisputeStatus | null {
	const normalized = rawStatus?.toLowerCase() ?? '';
	if (
		normalized === 'warning_needs_response' ||
		normalized === 'warning_under_review' ||
		normalized === 'needs_response' ||
		normalized === 'under_review' ||
		normalized === 'open'
	) {
		return 'open';
	}
	if (normalized === 'won' || normalized === 'warning_closed' || normalized === 'released') {
		return 'closed';
	}
	if (normalized === 'lost') {
		return 'lost';
	}
	if (eventType === 'commerce.dispute.created' && !normalized) {
		return 'open';
	}
	return null;
}

async function handleDispute(event: AzoaWebhookEvent, now: Date): Promise<AzoaWebhookOutcome> {
	const rawStatus = readStringField(event.data, 'status');
	const disputeStatus = normalizeDisputeStatus(event.type, rawStatus);
	if (!disputeStatus) {
		logEvent('warn', 'azoa_dispute_unknown_status', {
			eventId: event.id,
			eventType: event.type,
			status: rawStatus
		});
		return { handled: false, outcome: 'ignored' };
	}

	const disputeId =
		readStringField(event.data, 'disputeId') ??
		readStringField(event.data, 'stripeDisputeId') ??
		readStringField(event.data, 'id') ??
		event.id;
	const transferGroupKey =
		readStringField(event.data, 'orderRequestKey') ?? readStringField(event.data, 'requestKey');
	const checkoutSessionId = readStringField(event.data, 'checkoutSessionId');
	const paymentIntentId = readStringField(event.data, 'paymentIntentId');

	const lookupConditions: SQL[] = [];
	if (transferGroupKey) {
		lookupConditions.push(eq(table.order.transferGroup, transferGroupKey));
	}
	if (checkoutSessionId) {
		lookupConditions.push(eq(table.order.stripeSessionId, checkoutSessionId));
	}
	if (paymentIntentId) {
		lookupConditions.push(eq(table.order.stripePaymentIntentId, paymentIntentId));
	}

	if (lookupConditions.length === 0) {
		logEvent('warn', 'azoa_dispute_order_not_found', {
			eventId: event.id,
			eventType: event.type,
			disputeId,
			status: rawStatus ?? disputeStatus
		});
		return { handled: false, outcome: 'order_not_found' };
	}

	const result: AzoaWebhookOutcome = await db.transaction(async (tx) => {
		let found:
			| { id: number; status: typeof table.order.$inferSelect.status; totalAmount: string }
			| undefined;
		for (const condition of lookupConditions) {
			const [row] = await tx
				.select({
					id: table.order.id,
					status: table.order.status,
					totalAmount: table.order.totalAmount
				})
				.from(table.order)
				.where(condition)
				.limit(1)
				.for('update');
			if (row) {
				found = row;
				break;
			}
		}

		if (!found) {
			return { handled: false, outcome: 'order_not_found' };
		}

		if (disputeStatus === 'open') {
			await tx
				.insert(table.orderBalanceHold)
				.values({
					id: `dispute:${disputeId}`,
					orderId: found.id,
					kind: 'dispute',
					status: 'open',
					stripeObjectId: disputeId,
					createdAt: now,
					closedAt: null
				})
				.onConflictDoNothing();
			await tx
				.update(table.orderBalanceHold)
				.set({ status: 'open', closedAt: null })
				.where(
					and(
						eq(table.orderBalanceHold.stripeObjectId, disputeId),
						eq(table.orderBalanceHold.orderId, found.id)
					)
				);
			return { handled: true, outcome: 'dispute_opened', orderId: found.id };
		}

		await tx
			.update(table.orderBalanceHold)
			.set({ status: 'closed', closedAt: now })
			.where(
				and(
					eq(table.orderBalanceHold.stripeObjectId, disputeId),
					eq(table.orderBalanceHold.orderId, found.id)
				)
			);

		if (disputeStatus === 'closed') {
			return { handled: true, outcome: 'dispute_closed', orderId: found.id };
		}

		const sourceKey = `azoa:dispute:${disputeId}`;
		const orderTotalMinor = found.totalAmount ? decimalToMinorUnits(found.totalAmount) : 0;
		const earnings = await tx
			.select()
			.from(table.sellerEarning)
			.where(eq(table.sellerEarning.orderId, found.id));

		for (const earning of earnings) {
			await clawbackEarning(tx, earning, {
				refundedMinor: earning.netMinor,
				totalMinor: earning.netMinor,
				orderTotalMinor,
				sourceKey,
				objectId: disputeId,
				cumulative: true,
				reasonCode: 'chargeback',
				feeMinor: 0,
				sellerPaysFee: false,
				now
			});
		}

		if (AffiliateCommissionService.isEnabled()) {
			await AffiliateCommissionService.reverseCommissionsForOrder(
				tx,
				found.id,
				'chargeback',
				sourceKey,
				now
			);
		}

		if (found.status !== 'refunded') {
			await tx
				.update(table.order)
				.set({ status: 'refunded', updatedAt: now })
				.where(eq(table.order.id, found.id));
		}

		return { handled: true, outcome: 'dispute_lost', orderId: found.id };
	});

	if (result.outcome === 'dispute_opened') {
		logEvent('warn', 'azoa_dispute_opened', {
			eventId: event.id,
			eventType: event.type,
			disputeId,
			orderId: result.orderId,
			status: rawStatus ?? 'open'
		});
		await sendOperatorAlert({
			key: `azoa-dispute:open:${disputeId}`,
			severity: 'warn',
			title: 'AZOA dispute opened',
			details: {
				eventId: event.id,
				disputeId,
				orderId: result.orderId,
				status: rawStatus ?? 'open'
			}
		});
	} else if (result.outcome === 'dispute_closed') {
		logEvent('info', 'azoa_dispute_closed', {
			eventId: event.id,
			eventType: event.type,
			disputeId,
			orderId: result.orderId,
			status: rawStatus
		});
	} else if (result.outcome === 'dispute_lost') {
		logEvent('error', 'azoa_dispute_lost', {
			eventId: event.id,
			eventType: event.type,
			disputeId,
			orderId: result.orderId,
			status: rawStatus
		});
		await sendOperatorAlert({
			key: `azoa-dispute:lost:${disputeId}`,
			severity: 'critical',
			title: 'AZOA dispute lost',
			details: {
				eventId: event.id,
				disputeId,
				orderId: result.orderId,
				status: rawStatus
			}
		});
	} else if (result.outcome === 'order_not_found') {
		logEvent('warn', 'azoa_dispute_order_not_found', {
			eventId: event.id,
			eventType: event.type,
			disputeId,
			status: rawStatus ?? disputeStatus
		});
	}

	return result;
}

export async function processAzoaWebhookEvent(
	event: AzoaWebhookEvent,
	options: { now?: Date } = {}
): Promise<AzoaWebhookOutcome> {
	const now = options.now ?? new Date();
	switch (event.type) {
		case 'commerce.order.paid':
			return await handleOrderPaid(event, now);
		case 'commerce.order.refunded':
			return await handleOrderRefunded(event, now);
		case 'commerce.dispute.created':
		case 'commerce.dispute.updated':
		case 'commerce.dispute.closed':
			return await handleDispute(event, now);
		case 'commerce.payee.updated': {
			console.info('AZOA payee status updated', {
				eventId: event.id,
				payeeId: readStringField(event.data, 'payeeId'),
				status: readStringField(event.data, 'status'),
				readyToReceive: Boolean(event.data?.readyToReceive),
				readinessReason: readStringField(event.data, 'readinessReason')
			});
			return { handled: true, outcome: 'payee_acknowledged' };
		}
		default:
			return { handled: false, outcome: 'ignored' };
	}
}
