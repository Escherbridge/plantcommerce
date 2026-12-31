<script lang="ts">
	import { enhance } from '$app/forms';
	import SEO from '$lib/components/SEO.svelte';
	import StructuredData from '$lib/components/StructuredData.svelte';
	import { Container, Section } from '$lib/components/layout';
	import { documentCrumbLabel, publicRouteMetadata, publicSiteUrl } from '$lib/config/site';
	import { sellerApplicationSummaryItems } from '$lib/sellerApplication/fields';
	import {
		applySellEnhanceResult,
		SELL_TRANSPORT_ERROR,
		sellDraftFromFormData,
		type SellDraft
	} from './enhance';
	import type { ActionData, PageData, SubmitFunction } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let submitting = $state(false);
	let transportError = $state(false);
	let keptDraft = $state<SellDraft | null>(null);
	let summaryEl = $state<HTMLElement | null>(null);
	let receivedEl = $state<HTMLElement | null>(null);

	const sellMeta = publicRouteMetadata('/sell');
	const serverValues = $derived(form && 'values' in form ? form.values : undefined);
	const values = $derived(keptDraft ?? serverValues);
	const fieldErrors = $derived(
		(form && 'fieldErrors' in form && form.fieldErrors ? form.fieldErrors : {}) as Record<
			string,
			string
		>
	);
	const errorMessage = $derived(form && 'error' in form ? form.error : undefined);
	const succeeded = $derived(data.applied);
	const summaryItems = $derived(sellerApplicationSummaryItems(fieldErrors));

	$effect(() => {
		if (summaryItems.length > 0) summaryEl?.focus();
	});

	$effect(() => {
		if (succeeded) receivedEl?.focus();
	});

	const submitApplication: SubmitFunction = ({ formData, formElement, controller }) => {
		keptDraft = sellDraftFromFormData(formData);
		transportError = false;
		submitting = true;
		controller.signal.addEventListener(
			'abort',
			() => {
				keptDraft = sellDraftFromFormData(new FormData(formElement));
				transportError = true;
				submitting = false;
			},
			{ once: true }
		);

		return async ({ result, formElement, update }) => {
			try {
				const outcome = await applySellEnhanceResult(result, () => update());
				if (outcome === 'kept') {
					keptDraft = sellDraftFromFormData(new FormData(formElement));
					transportError = true;
					return;
				}
				keptDraft = null;
			} finally {
				submitting = false;
			}
			if (summaryEl?.isConnected) summaryEl.focus();
			if (receivedEl?.isConnected) receivedEl.focus();
		};
	};
</script>

<svelte:head>
	<SEO
		title={sellMeta.title}
		description={sellMeta.description}
		url={publicSiteUrl('/sell')}
		author="Escherbridge"
		type="website"
	/>
</svelte:head>
<StructuredData
	type="breadcrumb"
	data={{
		itemListElement: [
			{ '@type': 'ListItem', position: 1, name: 'Home', item: publicSiteUrl('/') },
			{
				'@type': 'ListItem',
				position: 2,
				name: documentCrumbLabel('/sell'),
				item: publicSiteUrl('/sell')
			}
		]
	}}
/>

<Section>
	<Container>
		<div class="sell-page mx-auto max-w-3xl space-y-8 py-10">
			<header class="space-y-4">
				<p class="font-mono text-xs font-semibold tracking-widest text-secondary uppercase">
					Sell on Aevani
				</p>
				<h1 class="font-display text-4xl tracking-tight md:text-5xl">A flat 8%. That's the fee.</h1>
				<p class="max-w-2xl text-lg text-base-content/80">
					Sell seeds, hand tools, and growing systems without paying listing fees, monthly
					subscriptions, or ad surcharges. Aevani charges one flat 8% commission on the item price
					when an order sells, and card processing is included in that 8%.
				</p>
				<p class="max-w-2xl text-lg text-base-content/70">
					Whether you run a regional seed house, weld Dutch-bucket frames, build aquaponic filters,
					or stock orchard and raised-bed hardware, tell us what you grow or make below. We follow
					up directly by email.
				</p>
				{#if !data.checkoutAvailable}
					<p class="max-w-2xl text-base text-base-content/70">
						Checkout and seller payouts are not open yet.
					</p>
				{/if}
				<div class="grid grid-cols-2 gap-3 pt-2 sm:grid-cols-4">
					<div class="rounded-xl border border-base-300 bg-base-200/50 p-3">
						<p class="font-display text-xl font-bold">8% flat</p>
						<p class="text-xs text-base-content/70">Commission per sale</p>
					</div>
					<div class="rounded-xl border border-base-300 bg-base-200/50 p-3">
						<p class="font-display text-xl font-bold">Included</p>
						<p class="text-xs text-base-content/70">Card processing</p>
					</div>
					<div class="rounded-xl border border-base-300 bg-base-200/50 p-3">
						<p class="font-display text-xl font-bold">$0</p>
						<p class="text-xs text-base-content/70">Listing & monthly fees</p>
					</div>
					<div class="rounded-xl border border-base-300 bg-base-200/50 p-3">
						<p class="font-display text-xl font-bold">$0</p>
						<p class="text-xs text-base-content/70">Mandatory ad fees</p>
					</div>
				</div>
				<p class="max-w-2xl text-sm text-base-content/70">
					Curious how buyers sketch layouts first? Explore
					<a class="link link-primary" href="https://plantgeo.aevani.com">PlantGeo site planning</a>
					or browse <a class="link link-primary" href="/guides">our growing guides</a>.
				</p>
			</header>

			{#if succeeded}
				<!-- svelte-ignore a11y_autofocus -->
				<div
					id="application-received"
					class="rounded-2xl border border-success/30 bg-success/10 p-6"
					role="status"
					tabindex="-1"
					autofocus
					bind:this={receivedEl}
				>
					<h2 class="font-display text-2xl tracking-tight">Application received</h2>
					<p class="mt-3 text-base-content/80">
						Thanks. We saved your application and will reply to the email you entered. If we list
						you, nothing is charged unless you sell something, and then the fee is a flat 8%. Card
						processing is included. There are no other fees.
					</p>
				</div>
			{:else}
				{#if transportError}
					<p
						class="rounded-2xl border border-error/30 bg-error/10 p-4 text-base-content/80"
						role="alert"
					>
						{SELL_TRANSPORT_ERROR}
					</p>
				{:else if errorMessage && summaryItems.length === 0}
					<p
						class="rounded-2xl border border-error/30 bg-error/10 p-4 text-base-content/80"
						role="alert"
					>
						{errorMessage}
					</p>
				{/if}

				<p class="max-w-2xl text-lg text-base-content/80">
					You don't need an Aevani account to apply. We read each application and reply by email.
				</p>

				<form method="POST" class="space-y-5" novalidate use:enhance={submitApplication}>
					<div class="company-fax" aria-hidden="true">
						<label for="company_fax">Fax</label>
						<input
							id="company_fax"
							name="company_fax"
							type="text"
							tabindex="-1"
							autocomplete="off"
						/>
					</div>

					{#if summaryItems.length > 0}
						<!-- svelte-ignore a11y_autofocus -->
						<div
							id="application-error-summary"
							class="rounded-2xl border border-error/30 bg-error/10 p-4 text-base-content/80"
							role="alert"
							tabindex="-1"
							autofocus
							bind:this={summaryEl}
						>
							<p>Your application didn't go through. Fix these and send it again:</p>
							<ul class="mt-2 list-disc space-y-1 pl-5">
								{#each summaryItems as item (item.field)}
									<li>
										<a class="underline" href="#{item.field}">{item.label}: {item.message}</a>
									</li>
								{/each}
							</ul>
						</div>
					{/if}

					<div class="space-y-2">
						<h2 class="font-display text-2xl tracking-tight">Application</h2>
						<p class="text-base-content/80">All fields are required except Website or social.</p>
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="name">Name</label>
						<input
							id="name"
							name="name"
							class="input-bordered input w-full"
							type="text"
							required
							maxlength="120"
							autocomplete="name"
							value={values?.name ?? ''}
							aria-invalid={fieldErrors.name ? 'true' : undefined}
							aria-describedby={fieldErrors.name ? 'name-error' : undefined}
						/>
						{#if fieldErrors.name}
							<p id="name-error" class="text-sm text-error">{fieldErrors.name}</p>
						{/if}
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="email">Email</label>
						<input
							id="email"
							name="email"
							class="input-bordered input w-full"
							type="email"
							required
							maxlength="320"
							autocomplete="email"
							value={values?.email ?? ''}
							aria-invalid={fieldErrors.email ? 'true' : undefined}
							aria-describedby={fieldErrors.email ? 'email-error' : undefined}
						/>
						{#if fieldErrors.email}
							<p id="email-error" class="text-sm text-error">{fieldErrors.email}</p>
						{/if}
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="businessName">Business or farm name</label>
						<input
							id="businessName"
							name="businessName"
							class="input-bordered input w-full"
							type="text"
							required
							maxlength="160"
							autocomplete="organization"
							value={values?.businessName ?? ''}
							aria-invalid={fieldErrors.businessName ? 'true' : undefined}
							aria-describedby={fieldErrors.businessName ? 'business-error' : undefined}
						/>
						{#if fieldErrors.businessName}
							<p id="business-error" class="text-sm text-error">{fieldErrors.businessName}</p>
						{/if}
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="websiteOrSocial">Website or social</label>
						<input
							id="websiteOrSocial"
							name="websiteOrSocial"
							class="input-bordered input w-full"
							type="text"
							maxlength="300"
							value={values?.websiteOrSocial ?? ''}
							aria-invalid={fieldErrors.websiteOrSocial ? 'true' : undefined}
							aria-describedby={fieldErrors.websiteOrSocial ? 'website-error' : undefined}
						/>
						{#if fieldErrors.websiteOrSocial}
							<p id="website-error" class="text-sm text-error">{fieldErrors.websiteOrSocial}</p>
						{/if}
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="offerings">What you grow or make</label>
						<textarea
							id="offerings"
							name="offerings"
							class="textarea-bordered textarea w-full"
							required
							maxlength="2000"
							rows="4"
							aria-invalid={fieldErrors.offerings ? 'true' : undefined}
							aria-describedby={fieldErrors.offerings ? 'offerings-error' : undefined}
							>{values?.offerings ?? ''}</textarea
						>
						{#if fieldErrors.offerings}
							<p id="offerings-error" class="text-sm text-error">{fieldErrors.offerings}</p>
						{/if}
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="location">Location</label>
						<input
							id="location"
							name="location"
							class="input-bordered input w-full"
							type="text"
							required
							maxlength="160"
							autocomplete="address-level2"
							value={values?.location ?? ''}
							aria-invalid={fieldErrors.location ? 'true' : undefined}
							aria-describedby={fieldErrors.location ? 'location-error' : undefined}
						/>
						{#if fieldErrors.location}
							<p id="location-error" class="text-sm text-error">{fieldErrors.location}</p>
						{/if}
					</div>

					<div class="space-y-2">
						<label class="font-medium" for="message">Message</label>
						<textarea
							id="message"
							name="message"
							class="textarea-bordered textarea w-full"
							required
							maxlength="4000"
							rows="5"
							aria-invalid={fieldErrors.message ? 'true' : undefined}
							aria-describedby={fieldErrors.message ? 'message-error' : undefined}
							>{values?.message ?? ''}</textarea
						>
						{#if fieldErrors.message}
							<p id="message-error" class="text-sm text-error">{fieldErrors.message}</p>
						{/if}
					</div>

					<div class="space-y-2 rounded-2xl border border-base-300 p-5">
						<h2 class="font-display text-xl tracking-tight uppercase">Seller fees</h2>
						<p class="text-base-content/80">
							Aevani charges a flat 8% commission on the item price of each sale. Shipping passes to
							the seller. Card processing is included, and Aevani absorbs it. There are no listing
							fees, monthly fees, or ad fees.
						</p>
					</div>

					<button
						class="font-display btn tracking-wider uppercase btn-primary"
						type="submit"
						disabled={submitting}
						aria-busy={submitting}
					>
						{submitting ? 'Sending your application…' : 'Submit application'}
					</button>
				</form>
			{/if}
		</div>
	</Container>
</Section>

<style>
	.company-fax {
		position: absolute;
		left: -10000px;
		height: 0;
		overflow: hidden;
	}
</style>
