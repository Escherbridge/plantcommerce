<script lang="ts">
	import ReferralHold from '$lib/components/content/ReferralHold.svelte';
	import { Container, Section } from '$lib/components/layout';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

{#if !data.programOpen}
	<ReferralHold />
{:else}
	<Section>
		<Container>
			<div class="mx-auto max-w-3xl space-y-6 py-10">
				<p class="font-mono text-xs font-semibold tracking-widest text-secondary uppercase">
					Affiliate program
				</p>
				<h1 class="font-display text-4xl tracking-tight md:text-5xl">Affiliate referrals</h1>
				<p class="text-lg text-base-content/80">
					Apply for an approved affiliate account to create tracked links for Aevani catalogue
					items. Tracked links require a signed-in account with a verified email address.
				</p>
				<div class="flex flex-wrap gap-3">
					<a class="btn btn-primary" href="/affiliate/join">Apply to join</a>
					<a class="btn btn-outline" href="/affiliate/dashboard">Affiliate dashboard</a>
					<a class="btn btn-ghost" href="/affiliate/terms">Program terms</a>
				</div>
				<p class="text-sm text-base-content/70">
					Selling your own seeds, tools, or growing systems?
					<a class="link link-primary" href="/sell">Apply as a direct seller</a>.
				</p>
			</div>
		</Container>
	</Section>
{/if}
