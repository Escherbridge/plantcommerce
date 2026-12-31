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
				<h1 class="font-display text-4xl tracking-tight md:text-5xl">Program terms</h1>
				<p class="text-base-content/80">
					Approved affiliates may share tracked Aevani catalogue links subject to the rules below.
				</p>
				<ul class="list-disc space-y-2 pl-6 text-base-content/80">
					<li>Always clearly disclose your affiliate relationship when sharing tracked links.</li>
					<li>Accounts must remain active and approved, with a verified email address.</li>
					<li>
						Do not misrepresent product specifications, pricing, shipping, or availability, or use
						spam or deceptive redirects.
					</li>
					<li>
						Self-referrals and refunded or disputed orders are excluded under Aevani's ledger rules.
					</li>
				</ul>
				<div class="flex flex-wrap gap-3">
					<a class="btn btn-primary" href="/affiliate/join">Apply to join</a>
					<a class="btn btn-outline" href="/affiliate">Affiliate overview</a>
					<a class="btn btn-ghost" href="/contact">Contact support</a>
				</div>
			</div>
		</Container>
	</Section>
{/if}
