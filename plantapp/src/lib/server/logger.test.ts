import { afterEach, describe, expect, it, vi } from 'vitest';
import { logEvent } from './logger';

describe('logEvent', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('emits structured JSON with service, level, timestamp, and event', () => {
		const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
		logEvent('info', 'checkout_started', { orderId: 42, count: 2n });

		expect(infoSpy).toHaveBeenCalledTimes(1);
		const parsed = JSON.parse(infoSpy.mock.calls[0][0] as string);
		expect(parsed).toMatchObject({
			level: 'info',
			service: 'aevani-web',
			event: 'checkout_started',
			orderId: 42,
			count: '2'
		});
		expect(typeof parsed.timestamp).toBe('string');
	});

	it('redacts sensitive keys recursively matching token/secret/password/authorization/key/cookie/email', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		logEvent('warn', 'auth_event', {
			apiKey: 'secret-1',
			token: 'tok-1',
			passwordHash: 'pw',
			authorization: 'Bearer abc',
			cookie: 'sid=123',
			customerEmail: 'person@example.net',
			webhookSecret: 'whsec_123',
			nested: {
				safeField: 'visible',
				accessToken: 'nested-tok',
				items: [{ userEmail: 'a@b.c', id: 1 }]
			}
		});

		const parsed = JSON.parse(warnSpy.mock.calls[0][0] as string);
		expect(parsed.apiKey).toBe('[REDACTED]');
		expect(parsed.token).toBe('[REDACTED]');
		expect(parsed.passwordHash).toBe('[REDACTED]');
		expect(parsed.authorization).toBe('[REDACTED]');
		expect(parsed.cookie).toBe('[REDACTED]');
		expect(parsed.customerEmail).toBe('[REDACTED]');
		expect(parsed.webhookSecret).toBe('[REDACTED]');
		expect(parsed.nested.safeField).toBe('visible');
		expect(parsed.nested.accessToken).toBe('[REDACTED]');
		expect(parsed.nested.items[0]).toEqual({ userEmail: '[REDACTED]', id: 1 });
	});

	it('handles circular references and Error instances safely without throwing', () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const circular: Record<string, unknown> = { label: 'root' };
		circular.self = circular;

		expect(() =>
			logEvent('error', 'boom', {
				payload: circular,
				err: new Error('something failed')
			})
		).not.toThrow();

		const parsed = JSON.parse(errorSpy.mock.calls[0][0] as string);
		expect(parsed.payload).toEqual({ label: 'root', self: '[CIRCULAR]' });
		expect(parsed.err).toEqual({ name: 'Error', message: 'something failed' });
	});

	it('swallows exceptions thrown by console sinks', () => {
		vi.spyOn(console, 'error').mockImplementation(() => {
			throw new Error('stdout broken');
		});
		expect(() => logEvent('error', 'test_event')).not.toThrow();
	});
});
