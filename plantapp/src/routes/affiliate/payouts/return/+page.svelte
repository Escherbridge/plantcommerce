<script lang="ts">
	let { data } = $props();
</script>

<svelte:head>
	<title>Payout setup | Aevani</title>
	<meta name="robots" content="noindex, nofollow" />
</svelte:head>

<main>
	<h1>Back from payout setup</h1>
	{#if data.payoutStatus === 'ready'}
		<p data-testid="payout-status">Payouts are ready.</p>
	{:else}
		<p data-testid="payout-status">Finish setting up to get paid.</p>
	{/if}
	<p>If Stripe still needs information, use Set up payouts again from settings.</p>
	<p><a href="/affiliate/settings">Return to settings</a></p>
</main>
