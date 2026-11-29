import { inArray } from 'drizzle-orm';
import * as table from '$lib/server/db/schema';

export type SelfReferralReason = 'self_referral_buyer' | 'self_referral_seller';

/**
 * Commission base for an attributed checkout. An affiliate earns nothing on an order bought by their own account,
 * nor on lines sold by their own seller account. One account may otherwise hold several roles.
 * `reason` names why the base was cut (null when nothing was excluded); it is stored on the checkout draft.
 */
export function eligibleCommissionBase(input: {
	affiliateUserId: string;
	buyerUserId: string | null;
	lines: { sellerUserId: string | null; totalPriceMinor: number }[];
}): { baseMinor: number; reason: SelfReferralReason | null } {
	if (input.buyerUserId !== null && input.buyerUserId === input.affiliateUserId) {
		return { baseMinor: 0, reason: 'self_referral_buyer' };
	}
	let baseMinor = 0;
	let excluded = false;
	for (const line of input.lines) {
		if (line.sellerUserId !== null && line.sellerUserId === input.affiliateUserId) excluded = true;
		else baseMinor += line.totalPriceMinor;
	}
	return { baseMinor, reason: excluded ? 'self_referral_seller' : null };
}

/** Lower-case, trim and drop a `+tag` from the local part. */
export function normalizeEmail(email: string): string {
	const [local, domain = ''] = email.trim().toLowerCase().split('@');
	return `${local.split('+')[0]}@${domain}`;
}

/** Guest checkout has no buyer account: the email Stripe collected is compared with the affiliate's own addresses. */
export function checkoutEmailIsAffiliate(
	checkoutEmail: string,
	affiliateEmails: string[]
): boolean {
	const checkout = normalizeEmail(checkoutEmail);
	return affiliateEmails.some((email) => normalizeEmail(email) === checkout);
}

/** Resolve the owning account of each line's seller (house lines have none). */
export async function loadLineSellerUsers(
	tx: any,
	lines: { sellerId: number | null; totalPriceMinor: number }[]
): Promise<{ sellerUserId: string | null; totalPriceMinor: number }[]> {
	const sellerIds = [
		...new Set(lines.map((line) => line.sellerId).filter((id): id is number => id !== null))
	];
	const owners: { id: number; userId: string }[] =
		sellerIds.length === 0
			? []
			: await tx
					.select({ id: table.seller.id, userId: table.seller.userId })
					.from(table.seller)
					.where(inArray(table.seller.id, sellerIds));
	const userBySeller = new Map(owners.map((owner) => [owner.id, owner.userId]));
	return lines.map((line) => ({
		sellerUserId: line.sellerId === null ? null : (userBySeller.get(line.sellerId) ?? null),
		totalPriceMinor: line.totalPriceMinor
	}));
}
