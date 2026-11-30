export function proportionalShare(
	amountMinor: number,
	refundedMinor: number,
	baseMinor: number
): number {
	if (amountMinor <= 0 || refundedMinor <= 0 || baseMinor <= 0) return 0;
	const refunded = BigInt(Math.min(refundedMinor, baseMinor));
	const base = BigInt(baseMinor);
	return Number((BigInt(amountMinor) * refunded + base / 2n) / base);
}

/**
 * How much more to claw back from a base amount (a seller net or an affiliate quote).
 * `alreadyForSourceMinor` is what this refund (cumulative) or this dispute already took; `alreadyAllMinor` is
 * everything taken from the base for any reason. The result never exceeds what is left of the base, and a
 * replayed or out-of-order event yields zero.
 */
export function clawbackDelta(input: {
	baseMinor: number;
	refundedMinor: number;
	totalMinor: number;
	alreadyForSourceMinor: number;
	alreadyAllMinor: number;
}): number {
	const target = proportionalShare(input.baseMinor, input.refundedMinor, input.totalMinor);
	const wanted = target - Math.max(input.alreadyForSourceMinor, 0);
	const room = input.baseMinor - Math.max(input.alreadyAllMinor, 0);
	return Math.max(Math.min(wanted, room), 0);
}
