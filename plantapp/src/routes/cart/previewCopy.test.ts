import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import PreviewNotice from '$lib/components/commerce/PreviewNotice.svelte';
import CartPage from './+page.svelte';

const purchasableCart = {
	totalItems: 1,
	totalAmount: 20,
	items: [
		{
			id: 1,
			productId: 7,
			quantity: 1,
			unitPrice: '20.00',
			product: {
				slug: 'trowel',
				categorySlug: 'tools',
				name: 'Trowel',
				comingSoon: false,
				images: []
			}
		}
	]
};

function cartBody(checkoutAvailable: boolean): string {
	return render(CartPage, {
		props: { data: { cart: purchasableCart, checkoutAvailable } as never }
	}).body;
}

describe('checkout wording follows checkout availability', () => {
	it('promises payment at checkout only when checkout is available', () => {
		expect(cartBody(true)).toContain('Secure payment by card.');

		const preview = cartBody(false);
		expect(preview).not.toContain('Secure payment by card.');
		expect(preview).toContain('Nothing on Aevani is for sale yet.');
	});

	it('shows the preview line on a listing only when it holds preview items', () => {
		const withPreview = render(PreviewNotice, {
			props: { products: [{ placeholder: false }, { placeholder: true }] }
		}).body;
		const forSale = render(PreviewNotice, { props: { products: [{ placeholder: false }] } }).body;

		expect(withPreview).toContain('This listing is a preview.');
		expect(forSale).not.toContain('preview');
	});
});
