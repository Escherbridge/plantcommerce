import { encodeBase64url } from '@oslojs/encoding';
import type { RequestEvent } from '@sveltejs/kit';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { env as publicEnv } from '$env/dynamic/public';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { CheckoutUnavailableError } from '$lib/server/commerce/checkoutAvailability';
import { getOrCreateGuestCartSessionId } from '$lib/server/guestCart';
import { GuestOrderAccessService } from '$lib/server/guestOrderAccess';
import { CheckoutDraftService, type CheckoutBuyer } from '$lib/server/services/checkoutDraft';
import { CheckoutPaymentService } from '$lib/server/services/checkoutPayment';
import { logEvent } from '$lib/server/logger';
import { sendOperatorAlert } from '$lib/server/services/alerts';
import {
	AzoaApiError,
	AzoaCommerceClient,
	type AzoaOrderLineInput,
	type CreateOrderCheckoutResult
} from './client';
import { readAzoaCommerceConfig } from './config';

function newAttemptId(): string {
	return `att_${encodeBase64url(crypto.getRandomValues(new Uint8Array(18)))}`;
}

function resolvePublicOrigin(event: RequestEvent): string {
	const configured = publicEnv.PUBLIC_BASE_URL?.trim();
	if (configured) {
		try {
			return new URL(configured).origin;
		} catch {
			// Fall back to request origin when PUBLIC_BASE_URL is malformed.
		}
	}
	return event.url.origin;
}

function resolveBuyer(event: RequestEvent): CheckoutBuyer {
	if (event.locals.user) {
		return { kind: 'user', userId: event.locals.user.id };
	}
	return { kind: 'guest', guestCartSessionId: getOrCreateGuestCartSessionId(event.cookies) };
}

async function loadBuyerCart(buyer: CheckoutBuyer) {
	const condition =
		buyer.kind === 'user'
			? eq(table.cart.userId, buyer.userId)
			: and(isNull(table.cart.userId), eq(table.cart.sessionId, buyer.guestCartSessionId));
	const [cart] = await db
		.select({ id: table.cart.id, updatedAt: table.cart.updatedAt })
		.from(table.cart)
		.where(condition)
		.limit(1);
	return cart ?? null;
}

async function resolveSellerSubjects(sellerIds: number[]): Promise<Map<number, string>> {
	const uniqueIds = [...new Set(sellerIds)];
	if (uniqueIds.length === 0) return new Map();
	const rows = await db
		.select({ id: table.seller.id, userId: table.seller.userId })
		.from(table.seller)
		.where(inArray(table.seller.id, uniqueIds));
	return new Map(rows.map((row) => [row.id, row.userId]));
}

async function resolveAffiliatePayeeSubject(
	draft: typeof table.checkoutDraft.$inferSelect
): Promise<string | null> {
	if (draft.affiliateCommissionMinor <= 0) return null;
	if (draft.affiliateId !== null) {
		const [affiliateRow] = await db
			.select({ userId: table.affiliate.userId })
			.from(table.affiliate)
			.where(eq(table.affiliate.id, draft.affiliateId))
			.limit(1);
		return affiliateRow?.userId ?? null;
	}
	if (draft.affiliateLinkId !== null) {
		const [joined] = await db
			.select({ userId: table.affiliate.userId })
			.from(table.affiliateLink)
			.innerJoin(table.affiliate, eq(table.affiliateLink.affiliateId, table.affiliate.id))
			.where(eq(table.affiliateLink.id, draft.affiliateLinkId))
			.limit(1);
		return joined?.userId ?? null;
	}
	return null;
}

async function ensurePendingPaymentAttempt(input: {
	draft: typeof table.checkoutDraft.$inferSelect;
	providerIdempotencyKey: string;
	now: Date;
}): Promise<typeof table.checkoutPaymentAttempt.$inferSelect> {
	return await db.transaction(async (tx) => {
		const existingAttempts = await tx
			.select()
			.from(table.checkoutPaymentAttempt)
			.where(eq(table.checkoutPaymentAttempt.draftId, input.draft.id))
			.orderBy(desc(table.checkoutPaymentAttempt.attemptNumber))
			.for('update');

		const matchingKey = existingAttempts.find(
			(attempt) => attempt.providerIdempotencyKey === input.providerIdempotencyKey
		);
		if (matchingKey) {
			return matchingKey;
		}

		const activeAttempt = existingAttempts.find((attempt) =>
			['pending_session', 'checkout_created', 'quarantined', 'paid'].includes(attempt.status)
		);
		if (activeAttempt) {
			return activeAttempt;
		}

		const nextAttemptNumber = (existingAttempts[0]?.attemptNumber ?? 0) + 1;
		const [created] = await tx
			.insert(table.checkoutPaymentAttempt)
			.values({
				id: newAttemptId(),
				draftId: input.draft.id,
				attemptNumber: nextAttemptNumber,
				provider: 'stripe',
				providerIdempotencyKey: input.providerIdempotencyKey,
				status: 'pending_session',
				amountMinor: input.draft.totalMinor,
				currency: input.draft.currency,
				createdAt: input.now,
				updatedAt: input.now
			})
			.returning();
		return created;
	});
}

function sanitizeErrorMessage(err: unknown, apiKey: string): string {
	const raw = err instanceof Error ? err.message : 'AZOA checkout failed';
	return raw.includes(apiKey) ? 'AZOA checkout failed' : raw.slice(0, 240);
}

/**
 * Freeze cart items into a checkout draft, record a pending payment attempt,
 * create an AZOA order checkout session, and return its redirect URL.
 */
export async function startAzoaCheckout(
	event: RequestEvent,
	idempotencyKey: string
): Promise<{ kind: 'redirect'; url: string }> {
	const config = readAzoaCommerceConfig();
	if (!config) {
		throw new CheckoutUnavailableError();
	}

	const now = new Date();
	const buyer = resolveBuyer(event);
	const cartBefore = await loadBuyerCart(buyer);
	if (cartBefore) {
		try {
			await CheckoutPaymentService.supersedeStaleCheckout(cartBefore.id);
		} catch (error) {
			logEvent('warn', 'azoa_checkout_supersede_failed', {
				cartId: cartBefore.id,
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}

	const draftSnapshot = await CheckoutDraftService.createFromCart({ buyer, now });
	const hydrated = await CheckoutDraftService.getWithItems(draftSnapshot.id);
	if (!hydrated) {
		throw new Error('Checkout draft could not be loaded');
	}

	const { draft, items } = hydrated;
	if (draft.status === 'quarantined' || draft.status === 'paid') {
		throw new Error(
			'Your previous checkout attempt is still being confirmed. Please wait or contact support.'
		);
	}

	const cartAfter = await loadBuyerCart(buyer);
	if (
		cartAfter &&
		draft.sourceCartUpdatedAt &&
		draft.sourceCartUpdatedAt.getTime() !== cartAfter.updatedAt.getTime()
	) {
		throw new Error(
			'Your cart changed since the previous checkout attempt. Please wait for it to expire or contact support.'
		);
	}

	const sellerIds = items.map((item) => item.sellerId).filter((id): id is number => id !== null);
	const [sellerSubjects, affiliatePayeeSubject] = await Promise.all([
		resolveSellerSubjects(sellerIds),
		resolveAffiliatePayeeSubject(draft)
	]);

	const lines: AzoaOrderLineInput[] = items.map((item) => ({
		productRef: item.productSku,
		name: item.productName,
		payeeSubject: item.sellerId === null ? null : (sellerSubjects.get(item.sellerId) ?? null),
		quantity: item.quantity,
		unitMinor: item.unitPriceMinor,
		amountMinor: item.totalPriceMinor,
		itemClass: 'goods'
	}));

	const providerIdempotencyKey = `${draft.id}:${idempotencyKey}`;
	const attempt = await ensurePendingPaymentAttempt({ draft, providerIdempotencyKey, now });
	if (attempt.status === 'quarantined' || attempt.status === 'paid') {
		throw new Error(
			'Your previous checkout attempt is still being confirmed. Please wait or contact support.'
		);
	}

	const origin = resolvePublicOrigin(event);
	const successUrl = new URL(
		`/checkout/success?draft=${encodeURIComponent(draft.reference)}`,
		origin
	).toString();
	const cancelUrl = new URL('/checkout', origin).toString();

	const client = new AzoaCommerceClient(config);
	let result: CreateOrderCheckoutResult;
	try {
		result = await client.createOrderCheckout({
			requestKey: draft.reference,
			environment: config.environment,
			buyerUserId: draft.userId,
			customerEmail: event.locals.user?.email ?? null,
			currency: draft.currency.toUpperCase(),
			lines,
			...(affiliatePayeeSubject && draft.affiliateCommissionMinor > 0
				? { affiliatePayeeSubject }
				: {}),
			affiliateCommissionMinor: draft.affiliateCommissionMinor,
			shippingMinor: draft.shippingMinor,
			taxMinor: draft.taxMinor,
			successUrl,
			cancelUrl
		});
	} catch (err) {
		const updatedAt = new Date();
		const code = err instanceof AzoaApiError ? err.code : 'azoa_checkout_error';
		const message = sanitizeErrorMessage(err, config.apiKey);
		const isTransientStatus =
			err instanceof AzoaApiError &&
			(err.status === 408 || err.status === 409 || err.status === 429);
		const hasExistingSession =
			attempt.status === 'checkout_created' || Boolean(attempt.stripeSessionId);
		const isDefinitiveClientError =
			err instanceof AzoaApiError &&
			err.status >= 400 &&
			err.status < 500 &&
			!isTransientStatus &&
			!hasExistingSession;
		const status = err instanceof AzoaApiError ? err.status : null;
		const quarantined = !isDefinitiveClientError && !hasExistingSession;

		logEvent('error', 'azoa_checkout_transport_error', {
			draftId: draft.id,
			draftReference: draft.reference,
			attemptId: attempt.id,
			code,
			status,
			message,
			quarantined
		});
		await sendOperatorAlert({
			key: `azoa-checkout:transport:${code}`,
			severity: isDefinitiveClientError ? 'warn' : 'critical',
			title: 'AZOA checkout transport failure',
			details: {
				draftId: draft.id,
				attemptId: attempt.id,
				code,
				status,
				quarantined
			}
		});

		if (isDefinitiveClientError) {
			await db
				.update(table.checkoutPaymentAttempt)
				.set({
					status: 'failed',
					lastErrorCode: code,
					lastErrorMessage: message,
					updatedAt
				})
				.where(eq(table.checkoutPaymentAttempt.id, attempt.id));
			await CheckoutDraftService.releaseReservations(draft.id, 'failed');
		} else if (!hasExistingSession) {
			await db.transaction(async (tx) => {
				await tx
					.update(table.checkoutPaymentAttempt)
					.set({
						status: 'quarantined',
						lastErrorCode: code,
						lastErrorMessage: message,
						updatedAt
					})
					.where(eq(table.checkoutPaymentAttempt.id, attempt.id));
				await tx
					.update(table.checkoutDraft)
					.set({ status: 'quarantined', updatedAt })
					.where(eq(table.checkoutDraft.id, draft.id));
			});
		}

		throw err;
	}

	const updatedAt = new Date();
	await db.transaction(async (tx) => {
		await tx
			.update(table.checkoutPaymentAttempt)
			.set({
				status: 'checkout_created',
				stripeSessionId: result.checkoutSessionId,
				lastErrorCode: null,
				lastErrorMessage: null,
				updatedAt
			})
			.where(eq(table.checkoutPaymentAttempt.id, attempt.id));
		await tx
			.update(table.checkoutDraft)
			.set({ status: 'checkout_created', updatedAt })
			.where(eq(table.checkoutDraft.id, draft.id));
	});

	if (!event.locals.user) {
		const grant = await GuestOrderAccessService.issueForDraft(draft.id, updatedAt);
		GuestOrderAccessService.setCookie(event.cookies, grant);
	}

	if (!result.checkoutUrl) {
		throw new Error(
			'Your checkout session was already created without a redirect URL. Please review your order status or contact support.'
		);
	}

	return { kind: 'redirect', url: result.checkoutUrl };
}
