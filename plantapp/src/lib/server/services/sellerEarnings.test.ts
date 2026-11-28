import { describe, expect, it } from 'vitest';
import {
	apportionMinor,
	commissionActionForOrderStatus,
	holdReleasePlan,
	planSellerEarnings,
	readOptionalWholeDays,
	sellerShare,
	SELLER_PLATFORM_FEE_BPS
} from './sellerEarnings';

const day = 24 * 60 * 60 * 1000;

describe('seller earnings and hold', () => {
	it('keeps 8% of the item total and passes no platform shipping', () => {
		expect(SELLER_PLATFORM_FEE_BPS).toBe(800);
		expect(sellerShare(10_000)).toEqual({
			lineTotalMinor: 10_000,
			shippingPassthroughMinor: 0,
			feeBps: 800,
			feeMinor: 800,
			netMinor: 9_200
		});
	});

	it('does nothing when the return window and auto-delivery days are unset', () => {
		expect(readOptionalWholeDays({}, 'PAYOUT_HOLD_DAYS_AFTER_DELIVERY')).toBeNull();
		expect(
			readOptionalWholeDays(
				{ PAYOUT_HOLD_DAYS_AFTER_DELIVERY: 'soon' },
				'PAYOUT_HOLD_DAYS_AFTER_DELIVERY'
			)
		).toBeNull();
		const delivered = new Date('2026-01-01T00:00:00Z');
		expect(
			holdReleasePlan(
				{ status: 'delivered', shippedAt: delivered, deliveredAt: delivered, openHold: false },
				new Date('2026-06-01T00:00:00Z'),
				{ holdDays: null, autoDeliverDays: null }
			)
		).toEqual({ deliver: false, release: false });
	});

	it('releases only after delivery plus the configured window, with no open hold', () => {
		const deliveredAt = new Date('2026-01-01T00:00:00Z');
		const order = { status: 'delivered', shippedAt: deliveredAt, deliveredAt, openHold: false };
		expect(
			holdReleasePlan(order, new Date(deliveredAt.getTime() + 6 * day), {
				holdDays: 7,
				autoDeliverDays: null
			})
		).toEqual({ deliver: false, release: false });
		expect(
			holdReleasePlan(order, new Date(deliveredAt.getTime() + 7 * day), {
				holdDays: 7,
				autoDeliverDays: null
			})
		).toEqual({ deliver: false, release: true });
		expect(
			holdReleasePlan({ ...order, openHold: true }, new Date(deliveredAt.getTime() + 30 * day), {
				holdDays: 7,
				autoDeliverDays: null
			}).release
		).toBe(false);
	});

	it.each([
		// status, hold days unset -> action, hold days set -> action
		['shipped', 'clear', 'none'],
		['delivered', 'clear', 'none'],
		['processing', 'none', 'none'],
		['refunded', 'reverse', 'reverse'],
		['cancelled', 'reverse', 'reverse']
	] as const)(
		'commission on %s: approved by status while the window is unset, by the hold job once set',
		(status, whenUnset, whenSet) => {
			expect(commissionActionForOrderStatus(status, null)).toBe(whenUnset);
			expect(commissionActionForOrderStatus(status, 14)).toBe(whenSet);
		}
	);
});

describe('shipping apportionment', () => {
	it('splits by largest remainder, deterministically, and the parts always sum to the amount', () => {
		expect(apportionMinor(1000, [3333, 3333, 3334])).toEqual([333, 333, 334]);
		expect(apportionMinor(1, [1, 1])).toEqual([1, 0]);
		expect(apportionMinor(500, [0, 0])).toEqual([0, 0]);
		let state = 7;
		const next = (limit: number) => {
			state = (state * 1103515245 + 12345) % 2147483648;
			return state % limit;
		};
		for (let round = 0; round < 500; round += 1) {
			const weights = Array.from({ length: 1 + next(5) }, () => 1 + next(100000));
			const amount = next(5000);
			const parts = apportionMinor(amount, weights);
			expect(parts.reduce((sum, part) => sum + part, 0)).toBe(amount);
			expect(apportionMinor(amount, weights)).toEqual(parts);
		}
	});

	it('plans earnings so nets plus the store share equal the item total plus shipping', () => {
		let state = 11;
		const next = (limit: number) => {
			state = (state * 1103515245 + 12345) % 2147483648;
			return state % limit;
		};
		for (let round = 0; round < 500; round += 1) {
			const lines = Array.from({ length: 1 + next(5) }, () => ({
				sellerId: next(4) === 0 ? null : 1 + next(3),
				totalPriceMinor: next(60000)
			}));
			const shippingMinor = next(4000);
			const { earnings, houseShippingMinor } = planSellerEarnings(lines, shippingMinor);
			const items = lines.reduce((sum, line) => sum + line.totalPriceMinor, 0);
			const houseItems = lines
				.filter((line) => line.sellerId === null)
				.reduce((sum, line) => sum + line.totalPriceMinor, 0);
			const nets = earnings.reduce((sum, earning) => sum + earning.netMinor, 0);
			const fees = earnings.reduce((sum, earning) => sum + earning.feeMinor, 0);
			expect(nets + fees + houseItems + houseShippingMinor).toBe(items + shippingMinor);
		}
	});
});
