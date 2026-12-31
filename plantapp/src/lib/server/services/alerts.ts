import { env } from '$env/dynamic/private';
import { logEvent, redactFields } from '$lib/server/logger';
import { EmailConfigurationError, EmailService } from '$lib/server/services/email';

export type AlertSeverity = 'info' | 'warn' | 'error' | 'critical';

export interface OperatorAlertInput {
	key: string;
	severity: AlertSeverity;
	title: string;
	details?: Record<string, unknown>;
}

export const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
export const MAX_ALERT_KEYS = 200;

const lastSentAtByKey = new Map<string, number>();

function resolveRecipient(): string | null {
	const raw = env.ALERT_EMAIL?.trim() || env.ADMIN_EMAIL?.trim() || '';
	if (!raw || raw.includes('replace')) return null;
	return raw;
}

function formatDetails(details: Record<string, unknown> | undefined): string {
	if (!details || Object.keys(details).length === 0) return '(none)';
	try {
		return JSON.stringify(redactFields(details), null, 2);
	} catch {
		return '[unserializable details]';
	}
}

function recordKeyTimestamp(key: string, nowMs: number): void {
	if (lastSentAtByKey.has(key)) {
		lastSentAtByKey.delete(key);
	}
	while (lastSentAtByKey.size >= MAX_ALERT_KEYS) {
		const oldestKey = lastSentAtByKey.keys().next().value;
		if (oldestKey === undefined) break;
		lastSentAtByKey.delete(oldestKey);
	}
	lastSentAtByKey.set(key, nowMs);
}

/** Reset in-memory alert cooldown tracking (intended for tests). */
export function resetAlertCooldowns(): void {
	lastSentAtByKey.clear();
}

/**
 * Emit a structured log and send a throttled operator alert email.
 * Enforces a 15-minute per-key cooldown, keeps at most 200 keys in memory,
 * no-ops cleanly when unconfigured, and never throws.
 */
export async function sendOperatorAlert(input: OperatorAlertInput): Promise<boolean> {
	try {
		const logLevel = input.severity === 'critical' || input.severity === 'error' ? 'error' : 'warn';
		const nowMs = Date.now();
		const lastSentAt = lastSentAtByKey.get(input.key);
		if (lastSentAt !== undefined && nowMs - lastSentAt < ALERT_COOLDOWN_MS) {
			logEvent(logLevel, 'operator_alert_suppressed', {
				alertKey: input.key,
				severity: input.severity,
				title: input.title
			});
			return false;
		}

		const recipient = resolveRecipient();
		if (!recipient) {
			logEvent(logLevel, 'operator_alert_skipped_unconfigured', {
				alertKey: input.key,
				severity: input.severity,
				title: input.title,
				details: input.details
			});
			return false;
		}

		logEvent(logLevel, 'operator_alert', {
			alertKey: input.key,
			severity: input.severity,
			title: input.title,
			details: input.details
		});

		recordKeyTimestamp(input.key, nowMs);
		const subject = `[Aevani ${input.severity.toUpperCase()}] ${input.title}`;
		const text = [
			`Severity: ${input.severity.toUpperCase()}`,
			`Title: ${input.title}`,
			`Alert ID: ${input.key}`,
			`Time: ${new Date(nowMs).toISOString()}`,
			'',
			'Details:',
			formatDetails(input.details)
		].join('\n');
		const idempotencyKey = `aevani:alert:${input.key}:${Math.floor(nowMs / ALERT_COOLDOWN_MS)}`;

		await EmailService.sendOperatorAlertEmail(recipient, subject, text, idempotencyKey);
		return true;
	} catch (error) {
		if (error instanceof EmailConfigurationError) {
			logEvent('warn', 'operator_alert_skipped_unconfigured', {
				alertKey: input.key,
				reason: error.message
			});
			return false;
		}
		logEvent('warn', 'operator_alert_delivery_failed', {
			alertKey: input.key,
			error: error instanceof Error ? error.message : String(error)
		});
		return false;
	}
}
