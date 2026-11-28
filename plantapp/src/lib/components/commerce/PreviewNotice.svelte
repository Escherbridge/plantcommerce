<script lang="ts">
	import { PREVIEW_NOTICE } from '$lib/catalog/placeholderListing';

	let { products }: { products: { placeholder: boolean }[] } = $props();
</script>

{#if products.some((product) => product.placeholder)}
	<p class="preview-notice">{PREVIEW_NOTICE}</p>
{/if}

<style>
	.preview-notice {
		margin: 0 0 16px;
		font-family: var(--font-body);
		font-size: 15px;
		line-height: 1.5;
		color: #3d5346;
	}
</style>
