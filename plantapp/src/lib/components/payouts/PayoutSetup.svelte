<script lang="ts">
	let {
		notice = null,
		status = 'not_started'
	}: { notice?: string | null; status?: 'not_started' | 'setting_up' | 'ready' } = $props();
</script>

<div class="platform-card">
	{#if status === 'ready'}
		<p class="platform-empty__text" data-testid="payout-status">Payouts are ready.</p>
	{:else if status === 'setting_up'}
		<p class="platform-empty__text" data-testid="payout-status">Finish setting up to get paid.</p>
	{/if}
	<p class="platform-empty__text">
		Payout setup sends you to Stripe to enter bank and tax details. Aevani does not store those
		details.
	</p>
	<form method="POST" action="?/setup">
		<button class="platform-action-btn" type="submit">Set up payouts</button>
	</form>
	<form method="POST" action="?/dashboard">
		<button class="platform-action-btn" type="submit">Open payout dashboard</button>
	</form>
	{#if notice}
		<p class="platform-empty__text">{notice}</p>
	{/if}
</div>
