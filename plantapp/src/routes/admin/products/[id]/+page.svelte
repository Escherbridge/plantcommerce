<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { trpc } from '$lib/trpc/client';
	import { toasts } from '$lib/stores/toast';
	import BaseForm from '$lib/components/forms/BaseForm.svelte';
	import type { FormFieldConfig } from '$lib/components/forms/types';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const product = $derived(data.product);
	let formError = $state<string | null>(null);

	type SellerOption = {
		id: number;
		userId: string;
		username: string;
		email: string;
		displayName: string;
		status: 'pending' | 'active' | 'suspended';
		createdAt: Date | string;
	};

	let sellers = $state<SellerOption[]>([]);
	let sellersLoading = $state(true);
	let sellerError = $state<string | null>(null);
	let savingSeller = $state(false);
	let syncedProductId = $state<number | null>(null);
	let currentSellerId = $state<number | null>(null);
	let selectedSellerId = $state('');

	$effect(() => {
		const id = product.id;
		const sId = product.sellerId ?? null;
		if (syncedProductId !== id) {
			syncedProductId = id;
			currentSellerId = sId;
			selectedSellerId = sId != null ? String(sId) : '';
		}
	});

	const activeSellers = $derived(sellers.filter((s) => s.status === 'active'));
	const assignedSeller = $derived(
		currentSellerId != null ? (sellers.find((s) => s.id === currentSellerId) ?? null) : null
	);
	const sellerDirty = $derived(
		selectedSellerId !== (currentSellerId != null ? String(currentSellerId) : '')
	);

	onMount(async () => {
		try {
			sellers = await trpc.admin.listSellers.query();
		} catch (err) {
			sellerError = err instanceof Error ? err.message : 'Failed to load sellers';
		} finally {
			sellersLoading = false;
		}
	});

	async function handleSaveSeller() {
		if (savingSeller) return;
		sellerError = null;
		savingSeller = true;
		const nextSellerId = selectedSellerId ? Number(selectedSellerId) : null;
		try {
			const res = await trpc.admin.linkProductSeller.mutate({
				productId: product.id,
				sellerId: nextSellerId
			});
			currentSellerId = res.sellerId;
			selectedSellerId = res.sellerId != null ? String(res.sellerId) : '';
			toasts.addToast({
				message:
					res.sellerId === null ? 'Product assigned to Aevani (House)' : 'Product seller updated',
				variant: 'success',
				duration: 3000
			});
		} catch (err) {
			sellerError = err instanceof Error ? err.message : 'Failed to update product seller';
			toasts.addToast({ message: sellerError, variant: 'error', duration: 4000 });
		} finally {
			savingSeller = false;
		}
	}

	// ── Field configuration (BaseForm/BaseField primitives) ──
	const fields = $derived<FormFieldConfig[]>([
		{ id: 'name', name: 'name', type: 'text', label: 'Product Name', required: true },
		{ id: 'slug', name: 'slug', type: 'text', label: 'Slug', required: true },
		{ id: 'sku', name: 'sku', type: 'text', label: 'SKU', required: true },
		{
			id: 'price',
			name: 'price',
			type: 'text',
			label: 'Price',
			required: true,
			placeholder: '49.99',
			validation: { pattern: '^\\d+(\\.\\d{1,2})?$' }
		},
		{
			id: 'comparePrice',
			name: 'comparePrice',
			type: 'text',
			label: 'Compare-at Price',
			validation: { pattern: '^\\d+(\\.\\d{1,2})?$' }
		},
		{ id: 'currency', name: 'currency', type: 'text', label: 'Currency (e.g. USD)' },
		{
			id: 'categoryId',
			name: 'categoryId',
			type: 'select',
			label: 'Category',
			required: true,
			placeholder: 'Select a category',
			options: data.categories.map((c) => ({ value: String(c.id), label: c.name }))
		},
		{
			id: 'stockQuantity',
			name: 'stockQuantity',
			type: 'number',
			label: 'Stock Quantity',
			validation: { min: 0 }
		},
		{
			id: 'shortDescription',
			name: 'shortDescription',
			type: 'textarea',
			label: 'Short Description'
		},
		{
			id: 'descriptionHtml',
			name: 'descriptionHtml',
			type: 'richtext',
			label: 'Long Description',
			placeholder: 'Write the full product story…'
		},
		{
			id: 'keyFeatures',
			name: 'keyFeatures',
			type: 'textarea',
			label: 'Key Features (one per line)'
		},
		{
			id: 'inTheBox',
			name: 'inTheBox',
			type: 'textarea',
			label: "What's in the Box (one per line)"
		},
		{ id: 'badges', name: 'badges', type: 'text', label: 'Badges (comma-separated)' },
		{ id: 'stats', name: 'stats', type: 'textarea', label: 'Stats — JSON' },
		{ id: 'specs', name: 'specs', type: 'textarea', label: 'Specs — JSON' },
		{ id: 'faqs', name: 'faqs', type: 'textarea', label: 'FAQs — JSON' },
		{ id: 'warranty', name: 'warranty', type: 'text', label: 'Warranty' },
		{ id: 'shippingNote', name: 'shippingNote', type: 'text', label: 'Shipping Note' },
		{ id: 'metaTitle', name: 'metaTitle', type: 'text', label: 'Meta Title' },
		{ id: 'metaDescription', name: 'metaDescription', type: 'textarea', label: 'Meta Description' },
		{
			id: 'isFeatured',
			name: 'isFeatured',
			type: 'checkbox',
			label: 'Featured',
			placeholder: 'Show in featured collections'
		},
		{
			id: 'isActive',
			name: 'isActive',
			type: 'checkbox',
			label: 'Active',
			placeholder: 'Visible in the storefront'
		}
	]);

	const initialData = $derived<Record<string, unknown>>({
		name: product.name ?? '',
		slug: product.slug ?? '',
		sku: product.sku ?? '',
		price: product.price ?? '',
		comparePrice: product.comparePrice ?? '',
		currency: product.currency ?? 'USD',
		categoryId: product.categoryId != null ? String(product.categoryId) : '',
		stockQuantity: product.stockQuantity ?? 0,
		shortDescription: product.shortDescription ?? '',
		descriptionHtml: product.descriptionHtml ?? '',
		keyFeatures: (product.keyFeatures ?? []).join('\n'),
		inTheBox: (product.inTheBox ?? []).join('\n'),
		badges: (product.badges ?? []).join(', '),
		stats: product.stats && product.stats.length ? JSON.stringify(product.stats, null, 2) : '',
		specs: product.specs && product.specs.length ? JSON.stringify(product.specs, null, 2) : '',
		faqs: product.faqs && product.faqs.length ? JSON.stringify(product.faqs, null, 2) : '',
		warranty: product.warranty ?? '',
		shippingNote: product.shippingNote ?? '',
		metaTitle: product.metaTitle ?? '',
		metaDescription: product.metaDescription ?? '',
		isFeatured: product.isFeatured === true,
		isActive: product.isActive !== false
	});

	// ── Payload helpers (shared shape with the create page) ──
	function toLines(v: unknown): string[] {
		return typeof v === 'string'
			? v
					.split('\n')
					.map((s) => s.trim())
					.filter(Boolean)
			: [];
	}
	function toCommaList(v: unknown): string[] {
		return typeof v === 'string'
			? v
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean)
			: [];
	}
	function optText(v: unknown): string | undefined {
		const s = typeof v === 'string' ? v.trim() : '';
		return s ? s : undefined;
	}
	function normPrice(v: unknown, label: string): string {
		const n = Number(v);
		if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a positive number`);
		return n.toFixed(2);
	}
	function parseJsonArray<T>(v: unknown, label: string, validate: (row: any) => T): T[] {
		const s = typeof v === 'string' ? v.trim() : '';
		if (!s) return [];
		let parsed: unknown;
		try {
			parsed = JSON.parse(s);
		} catch {
			throw new Error(`${label} must be valid JSON`);
		}
		if (!Array.isArray(parsed)) throw new Error(`${label} must be a JSON array`);
		return parsed.map((row) => validate(row));
	}

	function buildPayload(d: Record<string, unknown>): any {
		const categoryId = Number(d.categoryId);
		if (!Number.isFinite(categoryId)) throw new Error('Please select a category');

		const stats = parseJsonArray(d.stats, 'Stats', (r) => {
			if (!r || typeof r.value !== 'string' || typeof r.label !== 'string')
				throw new Error('Each stat needs "value" and "label" strings');
			return { value: r.value, label: r.label };
		});
		const specs = parseJsonArray(d.specs, 'Specs', (r) => {
			if (!r || typeof r.label !== 'string' || typeof r.value !== 'string')
				throw new Error('Each spec needs "label" and "value" strings');
			return { label: r.label, value: r.value };
		});
		const faqs = parseJsonArray(d.faqs, 'FAQs', (r) => {
			if (!r || typeof r.q !== 'string' || typeof r.a !== 'string')
				throw new Error('Each FAQ needs "q" and "a" strings');
			return { q: r.q, a: r.a };
		});

		return {
			name: String(d.name ?? '').trim(),
			slug: String(d.slug ?? '').trim(),
			sku: String(d.sku ?? '').trim(),
			price: normPrice(d.price, 'Price'),
			comparePrice: d.comparePrice ? normPrice(d.comparePrice, 'Compare-at price') : undefined,
			currency: optText(d.currency),
			categoryId,
			stockQuantity:
				d.stockQuantity != null && d.stockQuantity !== '' ? Number(d.stockQuantity) : 0,
			shortDescription: optText(d.shortDescription),
			descriptionHtml: optText(d.descriptionHtml),
			keyFeatures: toLines(d.keyFeatures),
			inTheBox: toLines(d.inTheBox),
			badges: toCommaList(d.badges),
			stats,
			specs,
			faqs,
			warranty: optText(d.warranty),
			shippingNote: optText(d.shippingNote),
			metaTitle: optText(d.metaTitle),
			metaDescription: optText(d.metaDescription),
			isFeatured: d.isFeatured === true
		};
	}

	async function handleSubmit(formData: Record<string, unknown>) {
		formError = null;

		let payload: any;
		try {
			payload = buildPayload(formData);
		} catch (err) {
			formError = err instanceof Error ? err.message : 'Please fix the highlighted fields';
			toasts.addToast({ message: formError, variant: 'error', duration: 4000 });
			return;
		}

		try {
			await trpc.products.updateProduct.mutate({
				id: product.id,
				isActive: formData.isActive !== false,
				...payload
			});
			toasts.addToast({ message: 'Product updated', variant: 'success', duration: 3000 });
			await goto('/admin/products');
		} catch (err) {
			formError = err instanceof Error ? err.message : 'Failed to update product';
			toasts.addToast({ message: formError, variant: 'error', duration: 4000 });
		}
	}
</script>

<div class="platform-content">
	<div class="platform-header">
		<div class="product-form-header-row">
			<div>
				<h1 class="platform-header__title">Edit Product</h1>
				<p class="platform-header__subtitle">{product.name}</p>
			</div>
			<a href="/admin/products" class="btn btn-ghost btn-sm">Back to products</a>
		</div>
	</div>

	{#if formError}
		<div class="product-form-error" role="alert">{formError}</div>
	{/if}

	<div class="platform-card seller-assignment-card">
		<div class="seller-assignment-header">
			<div>
				<h2 class="seller-assignment-title">Seller Assignment</h2>
				<p class="seller-assignment-subtitle">
					Currently assigned to:
					{#if currentSellerId === null}
						<span class="platform-badge platform-badge--ghost">Aevani (House)</span>
					{:else if assignedSeller}
						<span class="platform-badge platform-badge--success">
							{assignedSeller.displayName}
						</span>
						{#if assignedSeller.status !== 'active'}
							<span class="platform-badge platform-badge--warning">{assignedSeller.status}</span>
						{/if}
					{:else}
						<span class="platform-badge platform-badge--ghost">Seller #{currentSellerId}</span>
					{/if}
				</p>
			</div>
		</div>

		{#if sellerError}
			<div class="product-form-error seller-assignment-error" role="alert">{sellerError}</div>
		{/if}

		<div class="seller-assignment-controls">
			<label class="seller-assignment-label" for="product-seller-select">Assigned Seller</label>
			<div class="seller-assignment-row">
				<select
					id="product-seller-select"
					class="seller-assignment-select"
					bind:value={selectedSellerId}
					disabled={sellersLoading || savingSeller}
				>
					<option value="">Aevani (House)</option>
					{#each activeSellers as seller (seller.id)}
						<option value={String(seller.id)}>
							{seller.displayName} ({seller.email})
						</option>
					{/each}
					{#if assignedSeller && assignedSeller.status !== 'active'}
						<option value={String(assignedSeller.id)} disabled>
							{assignedSeller.displayName} ({assignedSeller.status})
						</option>
					{/if}
				</select>
				<button
					type="button"
					class="platform-action-btn seller-assignment-btn"
					onclick={handleSaveSeller}
					disabled={sellersLoading || savingSeller || !sellerDirty}
				>
					{savingSeller ? 'Saving...' : 'Save Seller'}
				</button>
			</div>
			{#if sellersLoading}
				<p class="seller-assignment-help">Loading active sellers...</p>
			{:else if activeSellers.length === 0}
				<p class="seller-assignment-help">
					No active sellers found. Product remains assigned to Aevani (House).
				</p>
			{/if}
		</div>
	</div>

	<div class="product-form-hint">
		<p class="product-form-hint__title">Structured fields use JSON</p>
		<ul>
			<li><code>Stats</code>: [&#123; "value": "5k+", "label": "Growers" &#125;]</li>
			<li><code>Specs</code>: [&#123; "label": "Weight", "value": "1.2 kg" &#125;]</li>
			<li><code>FAQs</code>: [&#123; "q": "Is it organic?", "a": "Yes." &#125;]</li>
		</ul>
	</div>

	<div class="platform-card">
		{#key product.id}
			<BaseForm {fields} {initialData} onSubmit={handleSubmit} submitButtonText="Save Changes" />
		{/key}
	</div>
</div>

<style>
	.product-form-header-row {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
		flex-wrap: wrap;
	}

	.product-form-error {
		padding: 0.75rem 1rem;
		border: 1px solid oklch(var(--er) / 0.4);
		background: oklch(var(--er) / 0.08);
		color: oklch(var(--er));
		border-radius: 8px;
		font-size: 0.875rem;
		margin-bottom: 1rem;
	}

	.product-form-hint {
		padding: 0.875rem 1rem;
		border: 1px solid var(--input-border);
		border-radius: 10px;
		background: oklch(var(--b2) / 0.5);
		margin-bottom: 1.25rem;
		font-size: 0.8125rem;
		color: oklch(var(--bc) / 0.75);
	}

	.product-form-hint__title {
		font-weight: 600;
		margin-bottom: 0.375rem;
		color: oklch(var(--bc));
	}

	.product-form-hint ul {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		margin: 0;
		padding-left: 1rem;
		list-style: disc;
	}

	.product-form-hint code {
		font-family: var(--font-mono, monospace);
		font-weight: 600;
		color: oklch(var(--p));
	}

	.seller-assignment-card {
		margin-bottom: 1.25rem;
	}

	.seller-assignment-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}

	.seller-assignment-title {
		font-size: 1rem;
		font-weight: 600;
		margin: 0 0 0.25rem;
		color: oklch(var(--bc));
	}

	.seller-assignment-subtitle {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
		margin: 0;
		font-size: 0.875rem;
		color: oklch(var(--bc) / 0.75);
	}

	.seller-assignment-error {
		margin-bottom: 0.75rem;
	}

	.seller-assignment-controls {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
	}

	.seller-assignment-label {
		font-size: 0.8125rem;
		font-weight: 500;
		color: oklch(var(--bc) / 0.8);
	}

	.seller-assignment-row {
		display: flex;
		gap: 0.75rem;
		flex-wrap: wrap;
		align-items: center;
	}

	.seller-assignment-select {
		flex: 1;
		min-width: 240px;
		padding: 0.625rem 2rem 0.625rem 1rem;
		border: 1.5px solid var(--input-border);
		border-radius: var(--input-radius, 10px);
		background: oklch(var(--b1));
		color: oklch(var(--bc));
		font-size: 0.875rem;
		cursor: pointer;
		appearance: auto;
	}

	.seller-assignment-btn {
		width: auto;
		white-space: nowrap;
	}

	.seller-assignment-help {
		margin: 0;
		font-size: 0.75rem;
		color: oklch(var(--bc) / 0.6);
	}
</style>
