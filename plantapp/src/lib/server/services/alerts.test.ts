import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({}) as Record<string, string | undefined>);
const mockSendOperatorAlertEmail = vi.hoisted(() =>
	vi.fn<(to: string, subject: string, text: string, idempotencyKey: string) => Promise<void>>(
		async () => {}
	)
);

vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));
vi.mock('$lib/server/services/email', async () => {
	const actual = await vi.importActual<typeof import('$lib/server/services/email')>(
		'$lib/server/services/email'
	);
	return {
		EmailConfigurationError: actual.EmailConfigurationError,
		EmailService: {
			sendOperatorAlertEmail: mockSendOperatorAlertEmail
		}
	};
});

import {
	ALERT_COOLDOWN_MS,
	MAX_ALERT_KEYS,
	resetAlertCooldowns,
	sendOperatorAlert
} from './alerts';

function setEnv(next: Record<string, string | undefined>) {
	for (const key of Object.keys(mockEnv)) {
		delete mockEnv[key];
	}
	Object.assign(mockEnv, next);
}

describe('sendOperatorAlert', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		vi.clearAllMocks();
		resetAlertCooldowns();
		setEnv({ ALERT_EMAIL: 'ops@aevani.test' });
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('no-ops cleanly when neither ALERT_EMAIL nor ADMIN_EMAIL is configured', async () => {
		setEnv({});
		const sent = await sendOperatorAlert({
			key: 'test:unconfigured',
			severity: 'warn',
			title: 'Unconfigured alert'
		});
		expect(sent).toBe(false);
		expect(mockSendOperatorAlertEmail).not.toHaveBeenCalled();
	});

	it('falls back to ADMIN_EMAIL when ALERT_EMAIL is unset', async () => {
		setEnv({ ADMIN_EMAIL: 'admin@aevani.test' });
		const sent = await sendOperatorAlert({
			key: 'test:admin-fallback',
			severity: 'error',
			title: 'Fallback alert'
		});
		expect(sent).toBe(true);
		expect(mockSendOperatorAlertEmail).toHaveBeenCalledWith(
			'admin@aevani.test',
			'[Aevani ERROR] Fallback alert',
			expect.stringContaining('Fallback alert'),
			expect.stringContaining('aevani:alert:test:admin-fallback:')
		);
	});

	it('enforces a 15-minute cooldown per alert key', async () => {
		const first = await sendOperatorAlert({
			key: 'azoa:webhook:sig',
			severity: 'warn',
			title: 'Invalid signature'
		});
		const second = await sendOperatorAlert({
			key: 'azoa:webhook:sig',
			severity: 'warn',
			title: 'Invalid signature'
		});
		expect(first).toBe(true);
		expect(second).toBe(false);
		expect(mockSendOperatorAlertEmail).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(ALERT_COOLDOWN_MS + 1);
		const third = await sendOperatorAlert({
			key: 'azoa:webhook:sig',
			severity: 'warn',
			title: 'Invalid signature'
		});
		expect(third).toBe(true);
		expect(mockSendOperatorAlertEmail).toHaveBeenCalledTimes(2);
	});

	it('redacts sensitive fields when logging alert events', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		await sendOperatorAlert({
			key: 'test:redact',
			severity: 'critical',
			title: 'Redaction check',
			details: {
				apiKey: 'should-not-leak',
				customerEmail: 'secret@example.net',
				status: 502
			}
		});
		const emitted = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
		expect(emitted).not.toContain('should-not-leak');
		expect(emitted).not.toContain('secret@example.net');
		expect(emitted).toContain('[REDACTED]');
		const sentBody = String(mockSendOperatorAlertEmail.mock.calls[0][2]);
		expect(sentBody).not.toContain('should-not-leak');
		expect(sentBody).not.toContain('secret@example.net');
		expect(sentBody).toContain('[REDACTED]');
	});

	it('never throws when email delivery rejects', async () => {
		mockSendOperatorAlertEmail.mockRejectedValueOnce(new Error('Resend timeout'));
		await expect(
			sendOperatorAlert({
				key: 'test:failure',
				severity: 'critical',
				title: 'Provider down'
			})
		).resolves.toBe(false);
	});

	it('evicts the oldest alert key once MAX_ALERT_KEYS (200) is exceeded', async () => {
		for (let i = 0; i < MAX_ALERT_KEYS; i++) {
			await sendOperatorAlert({
				key: `key-${i}`,
				severity: 'warn',
				title: `Alert ${i}`
			});
		}
		expect(mockSendOperatorAlertEmail).toHaveBeenCalledTimes(MAX_ALERT_KEYS);

		// Inserting one more key evicts key-0.
		await sendOperatorAlert({
			key: 'key-overflow',
			severity: 'warn',
			title: 'Overflow'
		});
		expect(mockSendOperatorAlertEmail).toHaveBeenCalledTimes(MAX_ALERT_KEYS + 1);

		// key-0 was evicted so it fires again immediately; key-199 is still suppressed.
		const evictedResult = await sendOperatorAlert({
			key: 'key-0',
			severity: 'warn',
			title: 'Alert 0 again'
		});
		const retainedResult = await sendOperatorAlert({
			key: `key-${MAX_ALERT_KEYS - 1}`,
			severity: 'warn',
			title: 'Alert last'
		});
		expect(evictedResult).toBe(true);
		expect(retainedResult).toBe(false);
	});
});
