/** Owner decision: sellers pay a flat 8%. Card processing stays with Aevani. */
export const SELLER_PLATFORM_FEE_BPS = 800;

const DAY_MS = 24 * 60 * 60 * 1000;

export function readOptionalWholeDays(
	source: Record<string, string | undefined>,
	name: string
): number | null {
	const raw = source[name];
	if (raw === undefined || raw.trim() === '') return null;
	if (!/^\d+$/.test(raw.trim())) return null;
	const value = Number(raw.trim());
	if (!Number.isSafeInteger(value) || value > 3660) return null;
	return value;
}

export function sellerShare(
	lineTotalMinor: number,
	shippingPassthroughMinor = 0
): {
	lineTotalMinor: number;
	shippingPassthroughMinor: number;
	feeBps: number;
	feeMinor: number;
	netMinor: number;
} {
	if (!Number.isSafeInteger(lineTotalMinor) || lineTotalMinor < 0) {
		throw new Error('Seller line total must be a non-negative safe integer');
	}
	if (!Number.isSafeInteger(shippingPassthroughMinor) || shippingPassthroughMinor < 0) {
		throw new Error('Seller shipping passthrough must be a non-negative safe integer');
	}
	const feeMinor = Number(
		(BigInt(lineTotalMinor) * BigInt(SELLER_PLATFORM_FEE_BPS) + 5000n) / 10000n
	);
	return {
		lineTotalMinor,
		shippingPassthroughMinor,
		feeBps: SELLER_PLATFORM_FEE_BPS,
		feeMinor,
		netMinor: lineTotalMinor + shippingPassthroughMinor - feeMinor
	};
}

/**
 * Largest-remainder apportionment: split `amountMinor` across `weights` so the parts sum exactly to the amount.
 * Ties go to the earlier entry, so the same input always gives the same split (Hamilton method).
 */
export function apportionMinor(amountMinor: number, weights: number[]): number[] {
	if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
		throw new Error('Apportioned amount must be a non-negative safe integer');
	}
	const total = weights.reduce((sum, weight) => sum + BigInt(Math.max(weight, 0)), 0n);
	if (total === 0n) return weights.map(() => 0);
	const quotas = weights.map((weight) => {
		const product = BigInt(amountMinor) * BigInt(Math.max(weight, 0));
		return { floor: product / total, remainder: product % total };
	});
	const parts = quotas.map((quota) => quota.floor);
	let leftover = BigInt(amountMinor) - parts.reduce((sum, part) => sum + part, 0n);
	const order = quotas
		.map((quota, index) => ({ index, remainder: quota.remainder }))
		.sort((a, b) =>
			a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1
		);
	for (const entry of order) {
		if (leftover <= 0n) break;
		parts[entry.index] += 1n;
		leftover -= 1n;
	}
	return parts.map(Number);
}

export type EarningInputLine = { sellerId: number | null; totalPriceMinor: number };
export type PlannedEarning = ReturnType<typeof sellerShare> & { sellerId: number };

/**
 * Seller earnings for one order, with the order-level shipping charge passed through to sellers.
 * Checkout holds one order-level shipping figure, so it is apportioned pro rata by item value across every group of
 * lines on the order (each seller; house lines count as one group and keep their share). The per-seller amount is
 * persisted on the earning (`shipping_passthrough_minor`); refunds read it back and never re-derive it.
 */
export function planSellerEarnings(
	lines: EarningInputLine[],
	shippingMinor: number
): { earnings: PlannedEarning[]; houseShippingMinor: number } {
	const groups = new Map<number, number>();
	for (const line of lines) {
		const key = line.sellerId ?? 0; // 0 = house (seller ids are positive serials)
		groups.set(key, (groups.get(key) ?? 0) + line.totalPriceMinor);
	}
	const keys = [...groups.keys()].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
	const parts = apportionMinor(
		shippingMinor,
		keys.map((key) => groups.get(key) ?? 0)
	);
	const earnings: PlannedEarning[] = [];
	let houseShippingMinor = 0;
	keys.forEach((key, index) => {
		if (key === 0) {
			houseShippingMinor = parts[index];
			return;
		}
		earnings.push({ sellerId: key, ...sellerShare(groups.get(key) ?? 0, parts[index]) });
	});
	// Nothing to apportion against (all items free): the store keeps the shipping.
	if (keys.length > 0 && parts.every((part) => part === 0)) houseShippingMinor = shippingMinor;
	return { earnings, houseShippingMinor };
}

export type HoldOrder = {
	status: string;
	shippedAt: Date | null;
	deliveredAt: Date | null;
	openHold: boolean;
};

export function holdReleasePlan(
	order: HoldOrder,
	now: Date,
	policy: { holdDays: number | null; autoDeliverDays: number | null }
): { deliver: boolean; release: boolean } {
	if (policy.holdDays === null && policy.autoDeliverDays === null) {
		return { deliver: false, release: false };
	}
	let deliveredAt = order.deliveredAt;
	let deliver = false;
	if (
		!deliveredAt &&
		order.status === 'shipped' &&
		order.shippedAt &&
		policy.autoDeliverDays !== null &&
		now.getTime() >= order.shippedAt.getTime() + policy.autoDeliverDays * DAY_MS
	) {
		deliver = true;
		deliveredAt = new Date(order.shippedAt.getTime() + policy.autoDeliverDays * DAY_MS);
	}
	const release =
		policy.holdDays !== null &&
		deliveredAt !== null &&
		!order.openHold &&
		(order.status === 'delivered' || deliver) &&
		now.getTime() >= deliveredAt.getTime() + policy.holdDays * DAY_MS;
	return { deliver, release };
}

/**
 * Referral commission on a status change. While the return window (PAYOUT_HOLD_DAYS_AFTER_DELIVERY) is unset the
 * hold job does nothing, so shipment and delivery approve commission as they always did. Once the window is set,
 * only the hold job approves it.
 */
export function commissionActionForOrderStatus(
	status: string,
	holdDaysAfterDelivery: number | null
): 'none' | 'clear' | 'reverse' {
	if (status === 'refunded' || status === 'cancelled') return 'reverse';
	if ((status === 'shipped' || status === 'delivered') && holdDaysAfterDelivery === null) {
		return 'clear';
	}
	return 'none';
}
