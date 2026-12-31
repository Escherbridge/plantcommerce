import { json, type RequestHandler } from '@sveltejs/kit';
import { isAzoaCommerceEnabled, readAzoaWebhookSecret } from '$lib/server/azoa/config';
import {
	processAzoaWebhookEvent,
	verifyAzoaSignature,
	type AzoaWebhookEvent
} from '$lib/server/azoa/webhook';
import { logEvent } from '$lib/server/logger';
import { sendOperatorAlert } from '$lib/server/services/alerts';

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

async function readRawBodyBytesCapped(
	request: Request,
	maxBytes: number
): Promise<Uint8Array | null> {
	const contentLength = request.headers.get('content-length');
	if (contentLength) {
		const parsedLength = Number(contentLength);
		if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
			return null;
		}
	}

	const bytes = new Uint8Array(await request.arrayBuffer());
	if (bytes.byteLength > maxBytes) {
		return null;
	}
	return bytes;
}

function isAzoaWebhookEvent(value: unknown): value is AzoaWebhookEvent {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.id === 'string' &&
		candidate.id.trim().length > 0 &&
		typeof candidate.type === 'string' &&
		candidate.type.trim().length > 0
	);
}

function hasNonEmptyRequestKey(event: AzoaWebhookEvent): boolean {
	const value = event.data?.requestKey;
	return typeof value === 'string' && value.trim().length > 0;
}

export const POST: RequestHandler = async ({ request }) => {
	const secret = readAzoaWebhookSecret();
	if (!isAzoaCommerceEnabled() || !secret) {
		logEvent('warn', 'azoa_webhook_unconfigured', {
			enabled: isAzoaCommerceEnabled(),
			hasSecret: Boolean(secret)
		});
		return json({ error: 'Webhook verification is not configured.' }, { status: 503 });
	}

	const rawBodyBytes = await readRawBodyBytesCapped(request, MAX_WEBHOOK_BODY_BYTES);
	if (rawBodyBytes === null) {
		logEvent('warn', 'azoa_webhook_payload_too_large', {
			maxBytes: MAX_WEBHOOK_BODY_BYTES
		});
		return json({ error: 'Webhook payload exceeds maximum allowed size.' }, { status: 413 });
	}

	const signatureHeader = request.headers.get('x-azoa-signature');
	const timestampHeader = request.headers.get('x-azoa-timestamp');
	if (!verifyAzoaSignature(rawBodyBytes, signatureHeader, timestampHeader, secret)) {
		logEvent('warn', 'azoa_webhook_signature_rejected', {
			hasSignature: Boolean(signatureHeader),
			hasTimestamp: Boolean(timestampHeader)
		});
		await sendOperatorAlert({
			key: 'azoa-webhook:signature-rejected',
			severity: 'warn',
			title: 'AZOA webhook signature rejected',
			details: {
				hasSignature: Boolean(signatureHeader),
				hasTimestamp: Boolean(timestampHeader)
			}
		});
		return json({ error: 'Invalid webhook signature.' }, { status: 400 });
	}

	const rawBody = new TextDecoder('utf-8').decode(rawBodyBytes);
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		logEvent('warn', 'azoa_webhook_invalid_json');
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}

	if (!isAzoaWebhookEvent(parsed)) {
		logEvent('warn', 'azoa_webhook_malformed_event');
		await sendOperatorAlert({
			key: 'azoa-webhook:malformed-event',
			severity: 'warn',
			title: 'AZOA webhook malformed payload'
		});
		return json({ error: 'Malformed webhook event payload.' }, { status: 400 });
	}

	if (parsed.type === 'commerce.order.paid' && !hasNonEmptyRequestKey(parsed)) {
		logEvent('warn', 'azoa_webhook_missing_request_key', {
			eventId: parsed.id,
			eventType: parsed.type
		});
		await sendOperatorAlert({
			key: 'azoa-webhook:missing-request-key',
			severity: 'error',
			title: 'AZOA paid webhook missing requestKey',
			details: { eventId: parsed.id, eventType: parsed.type }
		});
		return json(
			{ error: 'commerce.order.paid event is missing data.requestKey.' },
			{ status: 400 }
		);
	}

	try {
		const result = await processAzoaWebhookEvent(parsed);
		return json({ received: true, outcome: result.outcome }, { status: 200 });
	} catch (error) {
		logEvent('error', 'azoa_webhook_handler_failed', {
			eventId: parsed.id,
			eventType: parsed.type,
			error: error instanceof Error ? error.message : String(error)
		});
		await sendOperatorAlert({
			key: `azoa-webhook:handler-failed:${parsed.type}`,
			severity: 'critical',
			title: 'AZOA webhook handler failed',
			details: {
				eventId: parsed.id,
				eventType: parsed.type,
				error: error instanceof Error ? error.message : String(error)
			}
		});
		return json({ error: 'Webhook processing failed.' }, { status: 500 });
	}
};
