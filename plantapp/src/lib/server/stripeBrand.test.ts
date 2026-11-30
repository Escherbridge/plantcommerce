import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));

import {
	BRAND,
	createRefund,
	createTransfer,
	createTransferReversal,
	statementDescriptorSuffix
} from './stripeBrand';

beforeEach(() => {
	for (const key of Object.keys(mockEnv)) delete mockEnv[key];
});

describe('stamp', () => {
	it('is written last, so a caller cannot claim another brand, and every create names its kind and reference', async () => {
		const transfers = { create: vi.fn(async () => ({ id: 'tr_1' })) };
		await createTransfer(
			{ transfers },
			{
				amount: 100,
				currency: 'usd',
				destination: 'acct_1',
				source_transaction: 'ch_1',
				metadata: { eb_brand: 'glitxz', eb_kind: 'checkout', earning_id: 'e1' }
			},
			{ ref: 'order:7', kind: 'seller_transfer' },
			{ idempotencyKey: 'seller-transfer:e1' }
		);
		const [params, options] = transfers.create.mock.calls[0] as unknown as [
			Record<string, unknown>,
			{ idempotencyKey: string }
		];
		expect(params.metadata).toEqual({
			earning_id: 'e1',
			eb_brand: BRAND,
			eb_ref: 'order:7',
			eb_kind: 'seller_transfer'
		});
		expect(params).not.toHaveProperty('transfer_group');
		// A changed request shape must never reuse an old key (Stripe rejects the same key with new parameters).
		expect(options.idempotencyKey).toBe('seller-transfer:e1:v2');
		// Bounded: a create can take at most about 61 s, well inside the credit-payment lease and cancel window.
		expect(options).toMatchObject({ timeout: 30_000, maxNetworkRetries: 1 });
	});

	it('refuses a transfer that names no funding charge', () => {
		expect(() =>
			createTransfer(
				{ transfers: { create: vi.fn() } },
				{ amount: 1, currency: 'usd', destination: 'acct_1', source_transaction: '' },
				{ ref: 'order:1', kind: 'seller_transfer' }
			)
		).toThrow(/source_transaction/);
	});

	it('also lands on refunds and transfer reversals', async () => {
		const refunds = { create: vi.fn(async () => ({ id: 're_1' })) };
		await createRefund(
			{ refunds } as never,
			{ charge: 'ch_1', metadata: { eb_brand: 'azoa' } },
			{ ref: 'order:3', kind: 'refund' }
		);
		expect((refunds.create.mock.calls[0] as unknown[])[0]).toMatchObject({
			metadata: { eb_brand: BRAND, eb_ref: 'order:3', eb_kind: 'refund' }
		});
		const transfers = { createReversal: vi.fn(async () => ({ id: 'trr_1' })) };
		await createTransferReversal(
			{ transfers },
			'tr_1',
			{ amount: 5 },
			{ ref: 'earning:e1', kind: 'transfer_reversal' }
		);
		expect((transfers.createReversal.mock.calls[0] as unknown[])[1]).toMatchObject({
			metadata: { eb_brand: BRAND, eb_ref: 'earning:e1', eb_kind: 'transfer_reversal' }
		});
	});
});

describe('card statement suffix', () => {
	it('defaults to AEVANI and fits the 22-character descriptor after "ESCHERBRID* "', () => {
		expect(statementDescriptorSuffix()).toBe('AEVANI');
		expect('ESCHERBRID* '.length + statementDescriptorSuffix().length).toBeLessThanOrEqual(22);
	});

	it.each([
		['GARDEN', 'GARDEN'],
		['TOO LONG FOR IT', 'AEVANI'],
		['A*B', 'AEVANI'],
		['1234', 'AEVANI']
	])('override %j gives %j', (configured, expected) => {
		mockEnv.STRIPE_STATEMENT_DESCRIPTOR_SUFFIX = configured;
		expect(statementDescriptorSuffix()).toBe(expected);
	});
});

describe('the only door', () => {
	const sourceRoot = join(import.meta.dirname, '..', '..');
	const allowed = new Set(['lib/server/stripeBrand.ts']);
	// Money objects, connected accounts and their links. Guards against accidents, not deliberate bypass.
	const names =
		'checkout|sessions|paymentIntents|setupIntents|refunds|transfers|charges|payouts|paymentLinks|invoices|accounts|accountLinks';
	const patterns = [
		// stripe.transfers.create( / client?.checkout.sessions.create( / .createReversal(
		/\.\s*(?:transfers|paymentIntents|setupIntents|refunds|charges|payouts|paymentLinks|invoices|accounts|accountLinks)\s*\??\.\s*(?:create|createReversal)\s*\(/,
		/\.\s*checkout\s*\??\.\s*sessions\s*\??\.\s*(?:create|expire)\s*\(/,
		// stripe['transfers'], stripe["checkout"]
		new RegExp(String.raw`\[\s*['"](?:${names})['"]\s*\]`),
		// const { transfers } = stripe;  const { checkout: c } = getStripeClient();
		new RegExp(String.raw`\{[^}]*\b(?:${names})\b[^}]*\}\s*=\s*[\w.]*(?:stripe|client)`, 'i')
	];
	const isDirect = (source: string) => patterns.some((pattern) => pattern.test(source));

	it('recognises the direct, destructured and bracket forms', () => {
		for (const bypass of [
			'await stripe.transfers.create(x)',
			'await client.transfers.createReversal(id, p)',
			'await stripe.checkout.sessions.create(x)',
			'await stripe.invoices.create(x)',
			'await stripe.paymentLinks\n\t.create(x)',
			'const { transfers } = stripe;',
			'const { checkout: c, refunds } = getStripeClient();',
			"stripe['transfers'].create(x)",
			'stripe["payouts"]'
		]) {
			expect(isDirect(bypass), bypass).toBe(true);
		}
		expect(isDirect('const { id } = stripeClient; account.payoutsEnabled')).toBe(false);
	});

	function sourceFiles(directory: string): string[] {
		return readdirSync(directory).flatMap((name) => {
			const path = join(directory, name);
			if (statSync(path).isDirectory()) return sourceFiles(path);
			return /\.(?:ts|svelte|js)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
		});
	}

	it('no Stripe money object is created anywhere except stripeBrand.ts', () => {
		const offenders = sourceFiles(sourceRoot)
			.map((path) => relative(sourceRoot, path).split(sep).join('/'))
			.filter((path) => !allowed.has(path))
			.filter((path) => isDirect(readFileSync(join(sourceRoot, path), 'utf8')));
		expect(offenders).toEqual([]);
	});
});
