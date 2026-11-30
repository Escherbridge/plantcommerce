// Decides whether a Stripe money event on the shared Escherbridge account is Aevani's. Rules: src/lib/server/AGENTS.md.
import { env } from '$env/dynamic/private';
import { eq, or } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { redactSecrets } from '$lib/server/logRedaction';
import { configuredStripeMode, getStripeClient } from '$lib/server/stripe';
import { BRAND } from '$lib/server/stripeBrand';

/** `error` means ownership could not be established, so the caller must answer non-2xx and let Stripe retry. */
export type Ownership = 'ours' | 'foreign' | 'error';

/**
 * Why an event is ours. `legacy_unrecorded` is the only guess: no stamp, no local row, and the PaymentIntent
 * pre-dates stamping, so the caller falls back to "is a checkout in flight".
 */
export type OwnershipBasis =
	| 'stamp'
	| 'local_record'
	| 'payment_intent_stamp'
	| 'legacy_unrecorded'
	| 'none';

/** Objects created before this instant were never stamped. STRIPE_BRAND_STAMPING_STARTED_AT (ISO) overrides it at deploy. */
const DEFAULT_STAMPING_STARTED_AT = Date.parse('2026-11-29T00:00:00Z');

function stampingStartedAtSeconds(): number {
	const configured = Date.parse(env.STRIPE_BRAND_STAMPING_STARTED_AT ?? '');
	return Math.floor((Number.isNaN(configured) ? DEFAULT_STAMPING_STARTED_AT : configured) / 1000);
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function idOf(value: unknown): string | null {
	if (typeof value === 'string' && value.length > 0) return value;
	const id = asRecord(value)?.id;
	return typeof id === 'string' && id.length > 0 ? id : null;
}

/** The brand an object declares in its own metadata: `ours`, `foreign` (another brand), or null when absent. */
export function brandVerdict(metadata: unknown): 'ours' | 'foreign' | null {
	const brand = asRecord(metadata)?.eb_brand;
	if (typeof brand !== 'string' || brand.length === 0) return null;
	return brand === BRAND ? 'ours' : 'foreign';
}

/** True when the event's `livemode` names a different mode than the configured secret key. */
export function eventModeMismatch(event: { livemode?: unknown }): boolean {
	const keyMode = configuredStripeMode();
	if (!keyMode || typeof event.livemode !== 'boolean') return false;
	return (event.livemode ? 'live' : 'test') !== keyMode;
}

async function hasLocalRecord(input: {
	chargeId: string | null;
	paymentIntentId: string | null;
	transferGroup: string | null;
}): Promise<boolean> {
	const orderMatches = [
		input.chargeId ? eq(table.order.stripeChargeId, input.chargeId) : null,
		input.paymentIntentId ? eq(table.order.stripePaymentIntentId, input.paymentIntentId) : null,
		input.transferGroup ? eq(table.order.transferGroup, input.transferGroup) : null
	].filter((condition) => condition !== null);
	if (orderMatches.length > 0) {
		const [order] = await db
			.select({ id: table.order.id })
			.from(table.order)
			.where(or(...orderMatches))
			.limit(1);
		if (order) return true;
	}
	if (input.paymentIntentId) {
		const [attempt] = await db
			.select({ id: table.checkoutPaymentAttempt.id })
			.from(table.checkoutPaymentAttempt)
			.where(eq(table.checkoutPaymentAttempt.stripePaymentIntentId, input.paymentIntentId))
			.limit(1);
		if (attempt) return true;
	}
	if (input.transferGroup) {
		const [draft] = await db
			.select({ id: table.checkoutDraft.id })
			.from(table.checkoutDraft)
			.where(eq(table.checkoutDraft.reference, input.transferGroup))
			.limit(1);
		if (draft) return true;
	}
	return false;
}

/**
 * Whose charge/refund/dispute is this. In order, never by amount or time:
 *   1. brand metadata on the event object;
 *   2. our own tables (orders by charge, PaymentIntent or transfer group; attempts by PaymentIntent; drafts by transfer group);
 *   3. brand metadata on the PaymentIntent, read from Stripe (a dashboard refund or a dispute carries no stamp of its own);
 *   4. an unstamped PaymentIntent that pre-dates stamping is a legacy guess; anything newer is foreign.
 */
export async function classifyMoneyEvent(
	object: unknown
): Promise<{ ownership: Ownership; basis: OwnershipBasis }> {
	const body = asRecord(object);
	const declared = brandVerdict(body?.metadata);
	if (declared) return { ownership: declared, basis: 'stamp' };

	const objectId = idOf(body?.id) ?? 'unknown';
	const chargeId = objectId.startsWith('ch_') ? objectId : idOf(body?.charge);
	const paymentIntentId = idOf(body?.payment_intent);
	const transferGroup =
		typeof body?.transfer_group === 'string' && body.transfer_group ? body.transfer_group : null;
	try {
		if (await hasLocalRecord({ chargeId, paymentIntentId, transferGroup })) {
			return { ownership: 'ours', basis: 'local_record' };
		}
		const objectCreated = typeof body?.created === 'number' ? body.created : null;
		if (!paymentIntentId) {
			return objectCreated !== null && objectCreated < stampingStartedAtSeconds()
				? { ownership: 'ours', basis: 'legacy_unrecorded' }
				: { ownership: 'foreign', basis: 'none' };
		}
		const intent = await getStripeClient().paymentIntents.retrieve(paymentIntentId);
		const intentVerdict = brandVerdict(intent.metadata);
		if (intentVerdict) return { ownership: intentVerdict, basis: 'payment_intent_stamp' };
		return intent.created < stampingStartedAtSeconds()
			? { ownership: 'ours', basis: 'legacy_unrecorded' }
			: { ownership: 'foreign', basis: 'none' };
	} catch (error) {
		// A PaymentIntent Stripe has never heard of is not ours; anything else (permissions, outage, database) is retried.
		if ((error as { code?: string } | null)?.code === 'resource_missing') {
			return { ownership: 'foreign', basis: 'none' };
		}
		console.error(
			`[Stripe Webhook] Ownership of ${objectId} could not be established`,
			redactSecrets(String((error as Error)?.message ?? error))
		);
		return { ownership: 'error', basis: 'none' };
	}
}
