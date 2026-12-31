<script lang="ts">
	interface Props {
		available?: boolean;
		status?: string | null;
		readyToReceive?: boolean;
		readinessReason?: string | null;
		hostedSetupUrl?: string | null;
		claimUrl?: string | null;
		setupAction?: string | null;
		errorMessage?: string | null;
	}

	let {
		available = false,
		status = null,
		readyToReceive = false,
		readinessReason = null,
		hostedSetupUrl = null,
		claimUrl = null,
		setupAction = null,
		errorMessage = null
	}: Props = $props();

	const normalizedStatus = $derived((status ?? '').toLowerCase());
	const isReady = $derived(Boolean(readyToReceive));
	const isNotStarted = $derived(!isReady && normalizedStatus === 'not_started');
	const isInvited = $derived(!isReady && normalizedStatus === 'invited');
	const effectiveUrl = $derived(claimUrl ?? hostedSetupUrl ?? null);

	const badgeLabel = $derived(
		isReady
			? 'Ready to receive payouts'
			: isNotStarted
				? 'Not started'
				: isInvited
					? 'Invited'
					: 'Pending verification'
	);
	const badgeClass = $derived(
		isReady
			? 'platform-badge platform-badge--success'
			: isNotStarted || isInvited
				? 'platform-badge platform-badge--ghost'
				: 'platform-badge platform-badge--warning'
	);
</script>

{#if !available}
	<section class="platform-card" aria-label="Payout setup status">
		<p class="platform-empty__text" role="status" data-testid="payout-status">
			Payout setup is not available yet.
		</p>
	</section>
{:else}
	<section class="platform-card" aria-labelledby="payout-account-heading">
		<div class="platform-card__header">
			<h2 id="payout-account-heading" class="platform-card__title">Payout account</h2>
			{#if status || readyToReceive}
				<span class={badgeClass} role="status" data-testid="payout-badge">{badgeLabel}</span>
			{/if}
		</div>

		{#if errorMessage}
			<p class="platform-empty__text" role="alert" data-testid="payout-error">{errorMessage}</p>
		{:else if readinessReason}
			<p class="platform-empty__text" role="status" data-testid="payout-readiness-reason">
				{readinessReason}
			</p>
		{:else if isReady}
			<p class="platform-empty__text" role="status" data-testid="payout-status">
				Your payout account is ready to receive payouts.
			</p>
		{:else if isNotStarted}
			<p class="platform-empty__text" role="status" data-testid="payout-status">
				Start payout setup to receive payouts.
			</p>
		{:else}
			<p class="platform-empty__text" role="status" data-testid="payout-status">
				Complete verification in AZOA to receive payouts.
			</p>
		{/if}

		{#if effectiveUrl}
			<div class="platform-card__actions">
				<a
					href={effectiveUrl}
					target="_blank"
					rel="noopener noreferrer"
					class="platform-action-btn"
					data-testid="payout-setup-link"
				>
					{isReady ? 'Manage payout setup' : 'Continue payout setup'}
					<span class="sr-only"> (opens in a new tab)</span>
				</a>
			</div>
		{:else if !errorMessage && (isNotStarted || !isReady)}
			<form method="POST" action={setupAction ?? '?/setup'} class="platform-card__actions">
				<button type="submit" class="platform-action-btn" data-testid="payout-setup-button">
					{isNotStarted ? 'Start payout setup' : 'Continue payout setup'}
				</button>
			</form>
		{/if}
	</section>
{/if}
