<script lang="ts">
	import '$lib/components/platform/platform.css';
	import PayoutSetup from '$lib/components/payouts/PayoutSetup.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form?: ActionData } = $props();
</script>

<svelte:head>
	<title>Affiliate Settings | Aevani</title>
	<meta name="robots" content="noindex, nofollow" />
</svelte:head>

<section class="platform-content" aria-labelledby="affiliate-settings-title">
	<div class="platform-header">
		<h1 id="affiliate-settings-title" class="platform-header__title">Affiliate Settings</h1>
		<p class="platform-header__subtitle">Manage your affiliate account preferences.</p>
	</div>
	<div class="platform-card">
		<div class="platform-empty">
			<p class="platform-empty__text">
				{#if data.affiliateProgramOpen}
					Manage your affiliate account preferences and payout setup below.
				{:else}
					The referral program is not open. Direct sellers can apply now. Other account questions
					can go to support.
				{/if}
			</p>
			<a href="/affiliate/earnings" class="platform-action-btn">View earnings</a>
		</div>
	</div>
	<PayoutSetup {...form?.payoutSetup ?? data.payoutSetup} />
</section>
