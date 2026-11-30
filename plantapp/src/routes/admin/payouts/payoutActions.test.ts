import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The payouts console as a browser uses it: every <form> on +page.svelte is submitted to the real `actions`
// export with the fields that form declares. SvelteKit rejects a page that mixes a `default` action with
// named ones (every request then answers 500), and a form that posts to an action that does not exist 404s.
// Only the services behind the actions are replaced.
const services = vi.hoisted(() => ({
	runHoldRelease: vi.fn(async () => ({ skipped: false, delivered: 2, released: 3 })),
	approveSellerTransfers: vi.fn(async () => ({ skipped: false, reason: 'ready', transferred: 1 })),
	absorbOldSellerDebt: vi.fn(async () => ({ absorbedMinor: 4200, sellers: 1, reason: 'done' })),
	runAffiliateBatch: vi.fn(async () => ({ skipped: false, batches: 1 })),
	sweepReservedDebt: vi.fn(async () => ({ settled: 1, stillReserved: 0 })),
	allocateRefund: vi.fn(async () => ({ ok: true as const })),
	approveAffiliateBatch: vi.fn(async () => ({ paid: true, reason: null })),
	splitCreditFromBatch: vi.fn(async () => ({
		ok: true as const,
		creditItemId: 'c',
		batchStatus: 'approved'
	})),
	retryBatchAfterFix: vi.fn(async () => ({ ok: true as const })),
	settleBatchOutsideStripe: vi.fn(async () => ({ ok: true as const })),
	payCreditItem: vi.fn(async () => ({
		ok: true as const,
		transferId: 't',
		paidMinor: 1250,
		remainingMinor: 0
	})),
	writeOffCredit: vi.fn(async () => ({ ok: true as const })),
	previewCreditPayment: vi.fn(async () => ({
		ok: true as const,
		amountMinor: 1250,
		currency: 'usd',
		orderId: 7,
		orderNumber: 'A-7',
		destinationLast4: 'ct_2',
		expectedRemainingMinor: 4200
	})),
	cancelCreditAttempt: vi.fn(async () => ({ ok: true as const })),
	findUnrecordedTransfers: vi.fn(async () => ({ ok: true as const, raised: 1, checked: 3 })),
	countUnrecordedTransferAsPaid: vi.fn(async () => ({
		ok: true as const,
		appliedMinor: 1000,
		debtMinor: 0
	})),
	markUnrecordedTransferReversed: vi.fn(async () => ({ ok: true as const }))
}));
vi.mock('$lib/server/services/payoutHolds', () => ({
	splitCreditFromBatch: services.splitCreditFromBatch,
	retryBatchAfterFix: services.retryBatchAfterFix,
	settleBatchOutsideStripe: services.settleBatchOutsideStripe,
	payCreditItem: services.payCreditItem,
	writeOffCredit: services.writeOffCredit,
	previewCreditPayment: services.previewCreditPayment,
	cancelCreditAttempt: services.cancelCreditAttempt,
	findUnrecordedTransfers: services.findUnrecordedTransfers,
	countUnrecordedTransferAsPaid: services.countUnrecordedTransferAsPaid,
	markUnrecordedTransferReversed: services.markUnrecordedTransferReversed
}));

vi.mock('$lib/server/db', () => ({ db: {}, sqlClient: null }));
vi.mock('$env/dynamic/private', () => ({
	env: {
		SELLER_TRANSFERS_ENABLED: 'true',
		PAYOUT_HOLD_DAYS_AFTER_DELIVERY: '7',
		AFFILIATE_PAYOUTS_ENABLED: 'true',
		AFFILIATE_COMMISSION_BPS: '500',
		AFFILIATE_ATTRIBUTION_WINDOW_DAYS: '30',
		AFFILIATE_PAYOUT_MINIMUM_MINOR: '100',
		AFFILIATE_PAYOUT_FLOAT_MINOR: '0'
	}
}));
vi.mock('$lib/server/stripe', () => ({ getStripeClient: () => ({ fake: 'stripe' }) }));
vi.mock('$lib/server/services/sellerEarningLedger', () => ({
	runHoldRelease: services.runHoldRelease
}));
vi.mock('$lib/server/services/payoutJobs', () => ({
	approveAffiliateBatch: services.approveAffiliateBatch,
	runAffiliateBatch: services.runAffiliateBatch,
	approveSellerTransfers: services.approveSellerTransfers,
	absorbOldSellerDebt: services.absorbOldSellerDebt,
	previewSellerTransfers: async () => ({ count: 0, totalMinor: 0, byCurrency: [], earningIds: [] }),
	previewSellerDebtAbsorption: async () => ({ absorbedMinor: 0, sellers: 0 }),
	sellerDebtAbsorbDays: () => 180
}));
vi.mock('$lib/server/services/refundAllocation', () => ({
	allocateRefund: services.allocateRefund
}));
vi.mock('$lib/server/services/refundCore', () => ({
	sweepReservedDebt: services.sweepReservedDebt
}));
vi.mock('$lib/server/services/payoutConsole', () => ({
	describeBatchReason: () => null,
	loadPayoutConsole: async () => ({})
}));

type PageForm = { action: string | null; fields: Record<string, string> };

/** The forms on the page, with the field names each one declares (item ids filled in as 1). */
function pageForms(): PageForm[] {
	const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const sampleValue = (name: string) =>
		name === 'allocationId'
			? 'alloc-1'
			: name === 'creditId'
				? 'credit-1'
				: name === 'orderId'
					? '7'
					: name === 'reason'
						? 'paid by cheque'
						: name === 'expectedCredit' || name === 'expectedAmount' || name === 'expectedRemaining'
							? '4200'
							: name === 'amountMinor'
								? '1250'
								: name === 'destinationLast4'
									? 'ct_2'
									: name === 'attempt'
										? '1'
										: name.startsWith('expected_')
											? '4200'
											: name === 'confirmTotal'
												? '42.00'
												: name === 'batchId'
													? 'batch-1'
													: name === 'tax'
														? '5.84'
														: name === 'shipping'
															? '5.00'
															: '12.50';
	return [...source.matchAll(/<form([^>]*)>([\s\S]*?)<\/form>/g)].map(([, attributes, body]) => {
		const fields: Record<string, string> = {};
		for (const [, literal, template] of body.matchAll(/\bname=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
			const name = (literal ?? template).replace(/\$\{[^}]+\}/g, '1');
			fields[name] = sampleValue(name);
		}
		return { action: /action="\?\/(\w+)"/.exec(attributes)?.[1] ?? null, fields };
	});
}

const admin = { id: 'admin-1', role: 'admin' };
const formDataOf = (fields: Record<string, string>) => {
	const data = new FormData();
	for (const [name, value] of Object.entries(fields)) data.set(name, value);
	return data;
};
const submit = async (
	actions: Record<string, (event: never) => unknown>,
	form: PageForm,
	user: unknown = admin
) =>
	actions[form.action!]({
		locals: { user },
		request: new Request('http://localhost/admin/payouts?/' + form.action, {
			method: 'POST',
			body: formDataOf(form.fields)
		})
	} as never);

describe('admin payouts console forms', () => {
	beforeEach(() => vi.clearAllMocks());

	it('uses only named actions: no default alongside them, and every form posts to one that exists', async () => {
		const { actions } = await import('./+page.server');
		expect(Object.keys(actions)).not.toContain('default');
		const forms = pageForms();
		expect(forms.length).toBeGreaterThanOrEqual(6);
		for (const form of forms) {
			expect(form.action, 'every form names its action').not.toBeNull();
			expect(Object.keys(actions)).toContain(form.action);
		}
		expect(new Set(forms.map((form) => form.action))).toEqual(new Set(Object.keys(actions)));
	});

	it.each([
		['hold', () => services.runHoldRelease],
		['transfers', () => services.approveSellerTransfers],
		['absorbDebt', () => services.absorbOldSellerDebt],
		['batch', () => services.runAffiliateBatch],
		['sweep', () => services.sweepReservedDebt],
		['allocate', () => services.allocateRefund],
		['approve', () => services.approveAffiliateBatch],
		['splitCredit', () => services.splitCreditFromBatch],
		['retryHold', () => services.retryBatchAfterFix],
		['settleHold', () => services.settleBatchOutsideStripe],
		['previewCredit', () => services.previewCreditPayment],
		['payCredit', () => services.payCreditItem],
		['cancelCreditAttempt', () => services.cancelCreditAttempt],
		['checkUnrecorded', () => services.findUnrecordedTransfers],
		['countTransferPaid', () => services.countUnrecordedTransferAsPaid],
		['markTransferReversed', () => services.markUnrecordedTransferReversed],
		['writeOffCredit', () => services.writeOffCredit]
	])('the %s form reaches its service and answers with a summary', async (name, service) => {
		const { actions } = await import('./+page.server');
		const form = pageForms().find((candidate) => candidate.action === name)!;
		const result = (await submit(actions as never, form)) as { summary?: string };
		expect(service()).toHaveBeenCalledTimes(1);
		expect(result.summary).toBeTruthy();
	});

	it('the allocate form sends item lines, shipping and tax in minor units, as the page names them', async () => {
		const { actions } = await import('./+page.server');
		const form = pageForms().find((candidate) => candidate.action === 'allocate')!;
		await submit(actions as never, form);
		expect(services.allocateRefund).toHaveBeenCalledWith(
			expect.objectContaining({
				allocationId: 'alloc-1',
				lines: [{ orderItemId: 1, amountMinor: 1250 }],
				shippingMinor: 500,
				taxMinor: 584,
				actorId: 'admin-1'
			})
		);
	});

	it('the transfers form passes the approved total and the approving admin; the approve form passes the admin', async () => {
		const { actions } = await import('./+page.server');
		const forms = pageForms();
		await submit(actions as never, forms.find((candidate) => candidate.action === 'transfers')!);
		expect(services.approveSellerTransfers).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			{
				approvedBy: 'admin-1',
				expectedByCurrency: { '1': 4200 }
			}
		);
		await submit(actions as never, forms.find((candidate) => candidate.action === 'absorbDebt')!);
		expect(services.absorbOldSellerDebt).toHaveBeenCalledWith(expect.anything(), {
			approvedBy: 'admin-1',
			expectedTotalMinor: 4200
		});
		await submit(actions as never, forms.find((candidate) => candidate.action === 'approve')!);
		expect(services.approveAffiliateBatch).toHaveBeenCalledWith(
			'batch-1',
			expect.anything(),
			expect.anything(),
			expect.any(Date),
			'admin-1'
		);
	});

	it('the hold forms pass what the admin saw, the admin id and the typed reason', async () => {
		const { actions } = await import('./+page.server');
		const forms = pageForms();
		const run = (name: string) =>
			submit(actions as never, forms.find((form) => form.action === name)!);
		await run('splitCredit');
		expect(services.splitCreditFromBatch).toHaveBeenCalledWith(
			expect.objectContaining({ batchId: 'batch-1', expectedCreditMinor: 4200, actorId: 'admin-1' })
		);
		await run('settleHold');
		expect(services.settleBatchOutsideStripe).toHaveBeenCalledWith(
			expect.objectContaining({
				batchId: 'batch-1',
				expectedAmountMinor: 4200,
				reason: 'paid by cheque',
				actorId: 'admin-1'
			})
		);
		// Step 1 parses the typed dollars; step 2 posts the exact minor amount and destination that step 1 showed.
		await run('previewCredit');
		expect(services.previewCreditPayment).toHaveBeenCalledWith({
			creditId: 'credit-1',
			orderId: 7,
			amountMinor: 1250,
			expectedRemainingMinor: 4200
		});
		expect(services.payCreditItem).not.toHaveBeenCalled();
		await run('payCredit');
		expect(services.payCreditItem).toHaveBeenCalledWith(
			expect.objectContaining({
				creditId: 'credit-1',
				orderId: 7,
				amountMinor: 1250,
				expectedRemainingMinor: 4200,
				expectedDestinationLast4: 'ct_2',
				actorId: 'admin-1'
			})
		);
		await run('cancelCreditAttempt');
		expect(services.cancelCreditAttempt).toHaveBeenCalledWith(
			expect.objectContaining({ creditId: 'credit-1', expectedAttempt: 1, actorId: 'admin-1' })
		);
		await run('writeOffCredit');
		expect(services.writeOffCredit).toHaveBeenCalledWith({
			creditId: 'credit-1',
			expectedRemainingMinor: 4200,
			reason: 'paid by cheque',
			actorId: 'admin-1'
		});
	});

	it('every form still refuses a non-admin before it reaches a service', async () => {
		const { actions } = await import('./+page.server');
		for (const form of pageForms()) {
			await expect(
				submit(actions as never, form, { id: 'c', role: 'customer' })
			).rejects.toMatchObject({ status: 403 });
		}
		for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
	});
});

describe('no page mixes a default action with named ones', () => {
	it('across every +page.server.ts that exports actions', async () => {
		const sources = import.meta.glob('/src/routes/**/+page.server.ts', {
			query: '?raw',
			import: 'default',
			eager: true
		}) as Record<string, string>;
		const mixed: string[] = [];
		for (const [path, source] of Object.entries(sources)) {
			const start = source.search(/export const actions[^=]*=\s*\{/);
			if (start < 0) continue;
			let depth = 0;
			let opened = false;
			const topLevelKeys: string[] = [];
			let line = '';
			for (const character of source.slice(source.indexOf('{', start))) {
				if (character === '{') {
					depth += 1;
					opened = true;
				} else if (character === '}') depth -= 1;
				if (opened && depth === 0) break;
				if (character === '\n') line = '';
				else line += character;
				if (depth === 1 && character === ':') {
					const key = /^\s*(?:async\s+)?(\w+)\s*:$/.exec(line)?.[1];
					if (key) topLevelKeys.push(key);
				}
			}
			if (topLevelKeys.includes('default') && topLevelKeys.length > 1) mixed.push(path);
		}
		expect(mixed).toEqual([]);
	});
});
