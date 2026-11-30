import { describe, expect, it } from 'vitest';
import { clawbackDelta, proportionalShare } from './refundClawback';

describe('refund clawbacks', () => {
	it('refunds the 8% in proportion and leaves the rest of the seller net', () => {
		expect(proportionalShare(800, 2500, 10_000)).toBe(200);
		expect(proportionalShare(9_200, 2500, 10_000)).toBe(2_300);
		expect(proportionalShare(9_200, 0, 10_000)).toBe(0);
	});
});

describe('clawbackDelta', () => {
	// base 9200 on a 10000 order
	it.each([
		['first partial refund of 25%', 2500, 0, 0, 2300],
		['replay of the same running total', 2500, 2300, 2300, 0],
		['second partial refund takes only the increase', 5000, 2300, 2300, 2300],
		['an older running total arriving late takes nothing', 2500, 4600, 4600, 0],
		['refund after a lost dispute cannot exceed the base', 10000, 0, 9000, 200],
		['full refund after full chargeback takes nothing', 10000, 0, 9200, 0]
	])('%s', (_name, refunded, forSource, all, expected) => {
		expect(
			clawbackDelta({
				baseMinor: 9200,
				refundedMinor: refunded,
				totalMinor: 10000,
				alreadyForSourceMinor: forSource,
				alreadyAllMinor: all
			})
		).toBe(expected);
	});
});
