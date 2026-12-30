<script lang="ts">
	import { onMount } from 'svelte';
	import { trpc } from '$lib/trpc/client';
	import { toasts } from '$lib/stores/toast';
	import type { PageData } from './$types';
	import { Icon } from '$lib/components/icons';

	let { data }: { data: PageData } = $props();

	let searchQuery = $state('');
	let selectedCategory = $state('all');
	let processingId = $state<number | null>(null);
	let sellersById = $state<Record<number, { displayName: string; status: string }>>({});
	let productSellerIds = $state<Record<number, number | null>>({});
	let sellerMetaLoaded = $state(false);

	onMount(async () => {
		const initialProductSellers: Record<number, number | null> = {};
		const hasSellerIds =
			data.products.length === 0 ||
			data.products.every((p: { sellerId?: number | null }) => 'sellerId' in p);

		if (hasSellerIds) {
			for (const p of data.products) {
				initialProductSellers[p.id] = p.sellerId ?? null;
			}
			productSellerIds = initialProductSellers;
		}

		try {
			if (hasSellerIds) {
				const sellerRows = await trpc.admin.listSellers.query();
				const nextSellers: Record<number, { displayName: string; status: string }> = {};
				for (const s of sellerRows) {
					nextSellers[s.id] = { displayName: s.displayName, status: s.status };
				}
				sellersById = nextSellers;
			} else {
				const [sellerRows, productRows] = await Promise.all([
					trpc.admin.listSellers.query(),
					trpc.admin.getAllProducts.query({ limit: 100, offset: 0 })
				]);
				const nextSellers: Record<number, { displayName: string; status: string }> = {};
				for (const s of sellerRows) {
					nextSellers[s.id] = { displayName: s.displayName, status: s.status };
				}
				const nextProductSellers: Record<number, number | null> = {};
				for (const row of productRows) {
					nextProductSellers[row.product.id] = row.product.sellerId ?? null;
				}
				sellersById = nextSellers;
				productSellerIds = nextProductSellers;
			}
		} catch (error) {
			console.error('Error loading seller assignments:', error);
		} finally {
			sellerMetaLoaded = true;
		}
	});

	function sellerLabel(productId: number): string {
		if (!sellerMetaLoaded) return '—';
		const sellerId = productSellerIds[productId] ?? null;
		if (sellerId === null) return 'Aevani (House)';
		return sellersById[sellerId]?.displayName ?? `Seller #${sellerId}`;
	}

	async function toggleActive(product: { id: number; isActive: boolean }) {
		if (processingId !== null) return;
		processingId = product.id;
		const nextActive = !product.isActive;
		try {
			await trpc.products.updateProduct.mutate({ id: product.id, isActive: nextActive });
			toasts.addToast({
				message: nextActive ? 'Product activated' : 'Product deactivated',
				variant: 'success',
				duration: 3000
			});
			const rows = await trpc.admin.getAllProducts.query({ limit: 50, offset: 0 });
			const nextProductSellers: Record<number, number | null> = { ...productSellerIds };
			for (const row of rows) {
				nextProductSellers[row.product.id] = row.product.sellerId ?? null;
			}
			productSellerIds = nextProductSellers;
			data.products = rows.map(({ product: p, category }) => ({
				id: p.id,
				name: p.name,
				sku: p.sku,
				price: p.price,
				stockQuantity: p.stockQuantity,
				isActive: p.isActive,
				sellerId: p.sellerId ?? null,
				category
			}));
		} catch (error: any) {
			toasts.addToast({
				message: error?.message || 'Failed to update product',
				variant: 'error',
				duration: 3000
			});
		} finally {
			processingId = null;
		}
	}

	const products = $derived(data.products || []);

	const categories = $derived(() => {
		const cats = new Set<string>();
		products.forEach((p: any) => {
			if (p.category?.name) cats.add(p.category.name);
		});
		return Array.from(cats);
	});

	const filteredProducts = $derived(() => {
		let filtered = products;
		if (searchQuery) {
			const q = searchQuery.toLowerCase();
			filtered = filtered.filter(
				(p: any) => p.name?.toLowerCase().includes(q) || p.sku?.toLowerCase().includes(q)
			);
		}
		if (selectedCategory !== 'all') {
			filtered = filtered.filter((p: any) => p.category?.name === selectedCategory);
		}
		return filtered;
	});

	function getStockBadgeClass(qty: number): string {
		if (qty === 0) return 'platform-badge platform-badge--error';
		if (qty <= 10) return 'platform-badge platform-badge--warning';
		return 'platform-badge platform-badge--success';
	}
</script>

<div class="platform-content">
	<div class="platform-header">
		<div class="admin-header-row">
			<div>
				<h1 class="platform-header__title">Products</h1>
				<p class="platform-header__subtitle">Manage your product catalog</p>
			</div>
			<a href="/admin/products/new" class="platform-action-btn admin-header-btn">
				<Icon name="plus" size={20} />
				Add Product
			</a>
		</div>
	</div>

	<!-- Filters -->
	<div class="admin-filters">
		<input
			type="text"
			placeholder="Search products..."
			class="admin-search-input"
			bind:value={searchQuery}
		/>
		<select class="admin-filter-select" bind:value={selectedCategory}>
			<option value="all">All Categories</option>
			{#each categories() as cat}
				<option value={cat}>{cat}</option>
			{/each}
		</select>
	</div>

	{#if filteredProducts().length > 0}
		<div class="platform-table-wrapper">
			<table class="platform-table">
				<thead>
					<tr>
						<th>Image</th>
						<th>Name</th>
						<th>Seller</th>
						<th>SKU</th>
						<th>Price</th>
						<th>Stock</th>
						<th>Status</th>
						<th>Actions</th>
					</tr>
				</thead>
				<tbody>
					{#each filteredProducts() as product}
						<tr>
							<td>
								<div class="admin-product-thumb" aria-label="No verified product image">
									<span class="admin-product-thumb__label">No image</span>
								</div>
							</td>
							<td class="font-semibold">{product.name}</td>
							<td>
								<span
									class="platform-badge {productSellerIds[product.id] != null
										? 'platform-badge--success'
										: 'platform-badge--ghost'}"
								>
									{sellerLabel(product.id)}
								</span>
							</td>
							<td class="font-mono" style="font-size: 0.75rem">{product.sku}</td>
							<td>${product.price}</td>
							<td>
								<span class={getStockBadgeClass(product.stockQuantity)}>
									{product.stockQuantity}
								</span>
							</td>
							<td>
								<span
									class="platform-badge {product.isActive
										? 'platform-badge--success'
										: 'platform-badge--ghost'}"
								>
									{product.isActive ? 'Active' : 'Inactive'}
								</span>
							</td>
							<td>
								<div class="admin-action-group">
									<a
										href="/admin/products/{product.id}"
										class="platform-action-btn admin-table-btn"
									>
										Edit
									</a>
									<button
										class="platform-action-btn admin-table-btn"
										onclick={() => toggleActive(product)}
										disabled={processingId === product.id}
									>
										{product.isActive ? 'Deactivate' : 'Activate'}
									</button>
								</div>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{:else}
		<div class="platform-empty">
			<p class="platform-empty__title">No Products Found</p>
			<p class="platform-empty__text">
				{searchQuery || selectedCategory !== 'all'
					? 'Try adjusting your search or filter criteria.'
					: 'Add your first product to get started.'}
			</p>
		</div>
	{/if}
</div>

<style>
	.admin-header-row {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
		flex-wrap: wrap;
	}

	.admin-header-btn {
		width: auto;
		white-space: nowrap;
	}

	.admin-filters {
		display: flex;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.admin-search-input {
		flex: 1;
		min-width: 200px;
		padding: 0.625rem 1rem;
		border: 1.5px solid var(--input-border);
		border-radius: var(--input-radius, 10px);
		background: oklch(var(--b1));
		color: oklch(var(--bc));
		font-size: 0.875rem;
		transition: border-color 150ms ease;
	}

	.admin-search-input:focus {
		outline: none;
		border-color: oklch(var(--p));
		box-shadow: var(--shadow-glow-focus);
	}

	.admin-search-input::placeholder {
		color: oklch(var(--bc) / 0.4);
	}

	.admin-filter-select {
		padding: 0.625rem 2rem 0.625rem 1rem;
		border: 1.5px solid var(--input-border);
		border-radius: var(--input-radius, 10px);
		background: oklch(var(--b1));
		color: oklch(var(--bc));
		font-size: 0.875rem;
		cursor: pointer;
		appearance: auto;
	}

	.admin-product-thumb {
		display: grid;
		place-items: center;
		width: 2.5rem;
		height: 2.5rem;
		border-radius: 6px;
		overflow: hidden;
		border: 1px solid var(--input-border);
	}

	.admin-product-thumb__label {
		font-size: 0.625rem;
		color: oklch(var(--bc) / 0.55);
		text-align: center;
	}

	.admin-action-group {
		display: flex;
		gap: 0.5rem;
	}

	.admin-table-btn {
		width: auto;
		padding: 0.375rem 0.75rem;
		font-size: 0.75rem;
	}
</style>
