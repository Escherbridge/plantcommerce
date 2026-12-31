<script lang="ts">
	import '$lib/components/platform/platform.css';
	import PayoutSetup from '$lib/components/payouts/PayoutSetup.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form?: ActionData } = $props();
</script>

<svelte:head>
	<title>Affiliate Payouts | Aevani</title>
	<meta name="robots" content="noindex, nofollow" />
</svelte:head>

<section class="platform-content" aria-labelledby="affiliate-payouts-title">
	<div class="platform-header">
		<h1 id="affiliate-payouts-title" class="platform-header__title">Affiliate Payouts</h1>
	</div>
	<PayoutSetup {...form?.payoutSetup ?? data.payoutSetup} />
</section>
