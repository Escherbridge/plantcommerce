import { describe, expect, it } from 'vitest';
import { describeStoredFailure, encodeTransferFailure, redactSecrets } from './logRedaction';

// Keys are built at runtime so no secret-shaped literal sits in the repository.
const liveKey = ['sk', 'live', 'A1b2C3d4E5f6G7h8I9j0'].join('_');
const testKey = ['rk', 'test', 'Zy9Xw8Vu7Ts6Rq5Po4Nm'].join('_');
const ephemeral = ['ek', 'live', 'Mn8Bv7Cx6Zl5Kj4Hg3Fd'].join('_');
const webhook = ['whsec', 'AbCdEfGhIjKlMnOp1234+/=='].join('_');

describe('redactSecrets', () => {
	it.each([
		['at the string start', liveKey + ' was rejected'],
		['after an underscore', `key_${liveKey}`],
		['glued to a word', `token${testKey}x`],
		['after %3D', `api_key%3D${liveKey}`],
		['inside JSON', JSON.stringify({ error: { message: `bad ${liveKey}` } })],
		['an ephemeral key', `x${ephemeral}`],
		['a webhook secret', `secret ${webhook}`],
		['a bearer token', 'Authorization: Bearer abc.DEF-123_xyz']
	])('removes a secret %s', (_label, text) => {
		const out = redactSecrets(text);
		expect(out).toContain('[redacted]');
		for (const secret of [liveKey, testKey, ephemeral, webhook, 'abc.DEF-123_xyz']) {
			expect(out).not.toContain(secret);
		}
	});

	it('leaves ordinary strings alone', () => {
		for (const text of ['task_test_retry', 'sk_test_short', 'risk_live_mode is on', 'whsec_ok']) {
			expect(redactSecrets(text)).toBe(text);
		}
	});
});

describe('stored transfer failures', () => {
	it('keeps only structured fields, never the message', () => {
		const error = Object.assign(new Error(`Insufficient funds ${liveKey}`), {
			type: 'StripeInvalidRequestError',
			code: 'balance_insufficient',
			statusCode: 400,
			requestId: 'req_abc123'
		});
		const stored = encodeTransferFailure(error);
		expect(stored).toBe(
			'transfer_failed;type=StripeInvalidRequestError;code=balance_insufficient;status=400;request_id=req_abc123'
		);
		expect(describeStoredFailure(stored)).toMatch(/balance was too low/);
		expect(describeStoredFailure('transfer_failed;code=weird')).toMatch(/\(weird\)/);
	});
});
