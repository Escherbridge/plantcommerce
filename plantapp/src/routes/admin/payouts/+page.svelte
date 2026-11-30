<script lang="ts">
	import '$lib/components/platform/platform.css';

	let { data, form } = $props();
</script>

<div class="platform-content">
	<div class="platform-header">
		<h1 class="platform-header__title">Payouts</h1>
		<p class="platform-header__subtitle">
			Recorded amounts. Transfers stay off until payouts are turned on.
		</p>
	</div>
	<div class="platform-card">
		<ul>
			<li>Pending: {data.pending}</li>
			<li>Held: {data.held}</li>
			<li>Released: {data.released}</li>
			<li>Paid: {data.paid}</li>
			<li>Seller debt (collectable): {data.debt}</li>
		</ul>
		<p>
			<a href="/admin/payouts/reconciliation">Reconciliation</a>
			·
			<a href="/admin/payouts/export">Download CSV</a>
		</p>
	</div>
	<div class="platform-card">
		<h2>Refund reversals waiting on Stripe</h2>
		{#if data.reservedDebt.count === 0}
			<p>None.</p>
		{:else}
			<p>
				{data.reservedDebt.count} reserved, {data.reservedDebt.amount}. Oldest since
				{data.reservedDebt.oldestAt}. Not counted as collectable debt.
			</p>
			<form method="POST" action="?/sweep">
				<button class="platform-action-btn" type="submit">Retry reservations</button>
			</form>
		{/if}
	</div>
	<div class="platform-card">
		<h2>Needs line allocation</h2>
		{#if data.allocations.length === 0}
			<p>None.</p>
		{:else}
			{#each data.allocations as allocation (allocation.allocationId)}
				<form method="POST" action="?/allocate">
					<input type="hidden" name="allocationId" value={allocation.allocationId} />
					<p>
						Order {allocation.orderNumber}: {allocation.source}, {allocation.unallocated} not yet assigned.
						{#if allocation.feeMinor > 0}The dispute fee follows the lines you assign.{/if}
					</p>
					<ul>
						{#each allocation.items as item (item.id)}
							<li>
								<label>
									{item.name} (up to {item.remaining})
									<input name={`line_${item.id}`} inputmode="decimal" autocomplete="off" />
								</label>
							</li>
						{/each}
						<li>
							<label>
								Shipping
								<input name="shipping" inputmode="decimal" autocomplete="off" />
							</label>
						</li>
						<li>
							<label>
								Tax
								<input name="tax" inputmode="decimal" autocomplete="off" />
							</label>
						</li>
					</ul>
					<button class="platform-action-btn" type="submit">Assign refund</button>
				</form>
			{/each}
		{/if}
	</div>
	<div class="platform-card">
		<h2>Accounts still setting up</h2>
		{#if data.accountsNeedingSetup.length === 0}
			<p>None.</p>
		{:else}
			<ul>
				{#each data.accountsNeedingSetup as account (account.id)}
					<li>{account.ownerType} · {account.id}</li>
				{/each}
			</ul>
		{/if}
	</div>
	<div class="platform-card">
		<h2>Failed or skipped transfers</h2>
		{#if data.failedTransfers.length === 0}
			<p>None.</p>
		{:else}
			<ul>
				{#each data.failedTransfers as transfer (transfer.id)}
					<li>{transfer.kind}: {transfer.amount} {transfer.failureText ?? ''}</li>
				{/each}
			</ul>
		{/if}
	</div>
	{#if data.heldBatches.length > 0 || data.heldCredits.length > 0 || data.unrecordedTransfers.length > 0}
		<div class="platform-card">
			<h2>Needs a decision</h2>
			<ul>
				{#each data.heldBatches as batch (batch.id)}
					<li>
						Batch {batch.amount}: {batch.reasonText}
						{#if batch.reason === 'credit_unbound_manual_review'}
							<form method="POST" action="?/splitCredit">
								<input type="hidden" name="batchId" value={batch.id} />
								<input type="hidden" name="expectedCredit" value={batch.creditMinor} />
								<button class="platform-action-btn" type="submit">
									Release commissions, set {batch.credit} credit aside
								</button>
							</form>
						{:else}
							<form method="POST" action="?/retryHold">
								<input type="hidden" name="batchId" value={batch.id} />
								<input type="hidden" name="expectedAmount" value={batch.amountMinor} />
								<button class="platform-action-btn" type="submit">Retry after fix</button>
							</form>
							{#if batch.status === 'sending'}
								<form method="POST" action="?/settleHold">
									<input type="hidden" name="batchId" value={batch.id} />
									<input type="hidden" name="expectedAmount" value={batch.unsentMinor} />
									<label>
										Reason
										<input name="reason" autocomplete="off" required />
									</label>
									<button class="platform-action-btn" type="submit">
										Mark {batch.unsent} settled outside Stripe
									</button>
								</form>
							{/if}
						{/if}
					</li>
				{/each}
				{#each data.unrecordedTransfers as transfer (transfer.id)}
					<li>
						Unrecorded transfer of {transfer.amount} ({transfer.currency}) to the account ending {transfer.destinationLast4},
						affiliate {transfer.affiliateId}: {transfer.text}
						<form method="POST" action="?/countTransferPaid">
							<input type="hidden" name="holdId" value={transfer.id} />
							<input type="hidden" name="expectedAmount" value={transfer.amountMinor} />
							<button class="platform-action-btn" type="submit">Count this transfer as paid</button>
						</form>
						<form method="POST" action="?/markTransferReversed">
							<input type="hidden" name="holdId" value={transfer.id} />
							<input type="hidden" name="expectedAmount" value={transfer.amountMinor} />
							<label>
								Reason
								<input name="reason" autocomplete="off" required />
							</label>
							<button class="platform-action-btn" type="submit">Reversed at Stripe</button>
						</form>
					</li>
				{/each}
				{#each data.heldCredits as credit (credit.id)}
					<li>
						Credit owed to affiliate {credit.affiliateId}: {credit.remaining} ({credit.currency}){#if credit.holdNote}.
							Last attempt: {credit.holdNote}{/if}
						{#if credit.inFlight}
							<p>
								Payment in flight: {credit.inFlight.amount} against order {credit.inFlight
									.orderNumber} to account ending {credit.inFlight.destinationLast4},
								{credit.inFlight.state === 'needs_review'
									? 'held for review'
									: 'not confirmed by Stripe yet'}.
								{#if credit.inFlight.note}{credit.inFlight.note}{/if}
							</p>
							{#if credit.inFlight.state === 'needs_review'}
								<form method="POST" action="?/cancelCreditAttempt">
									<input type="hidden" name="creditId" value={credit.id} />
									<input type="hidden" name="attempt" value={credit.inFlight.attempt} />
									<button class="platform-action-btn" type="submit">Cancel attempt</button>
								</form>
							{:else}
								<form method="POST" action="?/payCredit">
									<input type="hidden" name="creditId" value={credit.id} />
									<input type="hidden" name="orderId" value={credit.inFlight.orderId} />
									<input type="hidden" name="amountMinor" value={credit.inFlight.amountMinor} />
									<input type="hidden" name="expectedRemaining" value={credit.remainingMinor} />
									<input
										type="hidden"
										name="destinationLast4"
										value={credit.inFlight.destinationLast4}
									/>
									<button class="platform-action-btn" type="submit">
										Finish {credit.inFlight.amount} payment
									</button>
								</form>
							{/if}
						{:else if form?.creditPreview?.creditId === credit.id}
							{@const preview = form.creditPreview}
							<form method="POST" action="?/payCredit">
								<input type="hidden" name="creditId" value={credit.id} />
								<input type="hidden" name="orderId" value={preview.orderId} />
								<input type="hidden" name="amountMinor" value={preview.amountMinor} />
								<input
									type="hidden"
									name="expectedRemaining"
									value={preview.expectedRemainingMinor}
								/>
								<input type="hidden" name="destinationLast4" value={preview.destinationLast4} />
								<p>
									Send {preview.amount}
									{preview.currency} against order {preview.orderNumber} to the account ending {preview.destinationLast4}?
								</p>
								<button class="platform-action-btn" type="submit">Send {preview.amount}</button>
								<a href="/admin/payouts">Change</a>
							</form>
						{:else}
							<form method="POST" action="?/previewCredit">
								<input type="hidden" name="creditId" value={credit.id} />
								<input type="hidden" name="expectedRemaining" value={credit.remainingMinor} />
								<label>
									Order
									<select name="orderId" required>
										{#each credit.orders as order (order.orderId)}
											<option value={order.orderId}>{order.orderNumber}</option>
										{/each}
									</select>
								</label>
								<label>
									Amount
									<input
										name="amount"
										inputmode="decimal"
										autocomplete="off"
										value={(credit.remainingMinor / 100).toFixed(2)}
										required
									/>
								</label>
								<button
									class="platform-action-btn"
									type="submit"
									disabled={credit.orders.length === 0}
								>
									Review payment
								</button>
							</form>
							<form method="POST" action="?/writeOffCredit">
								<input type="hidden" name="creditId" value={credit.id} />
								<input type="hidden" name="expectedRemaining" value={credit.remainingMinor} />
								<label>
									Reason
									<input name="reason" autocomplete="off" required />
								</label>
								<button class="platform-action-btn" type="submit">Write off credit</button>
							</form>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if data.blockedBatches.length > 0}
		<div class="platform-card">
			<h2>Batches not sent</h2>
			<ul>
				{#each data.blockedBatches as batch (batch.id)}
					<li>{batch.amount}: not sent, {batch.reason}.</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if data.moneyEventsNeedingAttention.length > 0}
		<div class="platform-card">
			<h2>Refund or dispute events that were not applied</h2>
			<ul>
				{#each data.moneyEventsNeedingAttention as event (event.id)}
					<li>
						{event.eventType} ({event.id}), {event.status} since {event.createdAt}.
						{#if event.failureReason}{event.failureReason}.{/if}
						Check the charge in Stripe.
					</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if data.autoResolved.length > 0}
		<div class="platform-card">
			<h2>Assigned automatically</h2>
			<ul>
				{#each data.autoResolved as row (row.allocationId)}
					<li>
						Order {row.orderNumber}: {row.amount} refunded, assigned to
						{#each row.parts as part, index (part.name)}{index > 0 ? ', ' : ' '}{part.name}
							{part.amount}{/each}.
					</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if data.affiliateCredits.length > 0}
		<div class="platform-card">
			<h2>Credit owed to affiliates</h2>
			<ul>
				{#each data.affiliateCredits as credit (`${credit.affiliateId}:${credit.currency}`)}
					<li>Affiliate {credit.affiliateId}: {credit.amount} ({credit.currency})</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if data.creditTotals.length > 0}
		<div class="platform-card">
			<h2>Credit set aside, resolved</h2>
			<ul>
				{#each data.creditTotals as total (total.currency)}
					<li>
						{total.currency}: sent to affiliates {total.paid}; written off (not sent) {total.writtenOff}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
	<div class="platform-card">
		<h2>Batches waiting</h2>
		{#if data.pendingBatches.length === 0}
			<p>None.</p>
		{:else}
			<ul>
				{#each data.pendingBatches as batch (batch.id)}
					<li>
						{batch.amount}{#if batch.reason}: {batch.reason}{/if}
						<form method="POST" action="?/approve">
							<input type="hidden" name="batchId" value={batch.id} />
							<button class="platform-action-btn" type="submit">Approve batch</button>
						</form>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
	<div class="platform-card">
		<form method="POST" action="?/hold">
			<button class="platform-action-btn" type="submit">Run hold check</button>
		</form>
		<form method="POST" action="?/transfers">
			{#each data.sellerTransfers.byCurrency as part (part.currency)}
				<input type="hidden" name={`expected_${part.currency}`} value={part.totalMinor} />
			{/each}
			<button class="platform-action-btn" type="submit" disabled={data.sellerTransfers.count === 0}>
				Approve and send {data.sellerTransfers.count} seller transfers ({data.sellerTransfers
					.total})
			</button>
		</form>
		<form method="POST" action="?/absorbDebt">
			<label>
				Total to write off ({data.absorbable})
				<input name="confirmTotal" inputmode="decimal" autocomplete="off" required />
			</label>
			<button class="platform-action-btn" type="submit">
				Write off debt older than {data.absorbDays} days
			</button>
		</form>
		<form method="POST" action="?/batch">
			<button class="platform-action-btn" type="submit">Run affiliate batch</button>
		</form>
		<form method="POST" action="?/checkUnrecorded">
			<button class="platform-action-btn" type="submit">Check for unrecorded transfers</button>
		</form>
		{#if form?.summary}
			<p>{form.summary}</p>
		{/if}
	</div>
</div>
