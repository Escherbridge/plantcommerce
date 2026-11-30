import { sqlClient } from '$lib/server/db';
import comingSoonSql from '../../../../drizzle/0010_product_coming_soon.sql?raw';
import sellerApplicationSql from '../../../../drizzle/0011_seller_application.sql?raw';
import managerInviteSql from '../../../../drizzle/0012_manager_invites.sql?raw';
import orderTransferGroupSql from '../../../../drizzle/0013_order_transfer_group.sql?raw';
import sellerPayoutAccountSql from '../../../../drizzle/0014_seller_payout_account.sql?raw';
import payoutAccountStatusSql from '../../../../drizzle/0015_payout_account_status.sql?raw';
import sellerEarningSql from '../../../../drizzle/0016_seller_earning.sql?raw';
import payoutTransferSql from '../../../../drizzle/0017_payout_transfer.sql?raw';
import affiliateBatchCommissionsSql from '../../../../drizzle/0018_affiliate_batch_commissions.sql?raw';
import refundAllocationSql from '../../../../drizzle/0019_refund_allocation.sql?raw';
import payoutPoliciesSql from '../../../../drizzle/0020_payout_policies.sql?raw';
import pendingMoneyEventSql from '../../../../drizzle/0021_pending_money_event.sql?raw';
import payoutApproverSql from '../../../../drizzle/0022_payout_approver.sql?raw';
import affiliateCreditItemSql from '../../../../drizzle/0023_affiliate_credit_item.sql?raw';
import creditReleaseFollowupSql from '../../../../drizzle/0024_credit_release_followup.sql?raw';
import batchSenderFencingSql from '../../../../drizzle/0025_batch_sender_fencing.sql?raw';
import { executableMigrationSql } from './additiveMigration';

const migrations = [
	comingSoonSql,
	sellerApplicationSql,
	managerInviteSql,
	orderTransferGroupSql,
	sellerPayoutAccountSql,
	payoutAccountStatusSql,
	sellerEarningSql,
	payoutTransferSql,
	affiliateBatchCommissionsSql,
	refundAllocationSql,
	payoutPoliciesSql,
	pendingMoneyEventSql,
	payoutApproverSql,
	affiliateCreditItemSql,
	creditReleaseFollowupSql,
	batchSenderFencingSql
];

let pending: Promise<void> | null = null;

/**
 * Apply the additive seller-recruiting DDL once per process.
 * Railway starts `node build/index.js` and does not run drizzle-kit.
 * The first request awaits this before any route query.
 */
export function ensureAdditiveMigrations(): Promise<void> {
	if (!pending) {
		pending = apply().catch((error) => {
			pending = null;
			throw error;
		});
	}
	return pending;
}

async function apply(): Promise<void> {
	const statements = migrations.map(executableMigrationSql).filter((sql) => sql.length > 0);
	if (statements.length === 0 || !sqlClient) return;

	await sqlClient.begin(async (tx) => {
		// Never queue behind a long transaction holding a table lock: fail this request's attempt after 5s.
		// `pending` is reset on failure (see ensureAdditiveMigrations), so the next request retries from scratch.
		await tx.unsafe("SET LOCAL lock_timeout = '5s'");
		for (const statement of statements) {
			await tx.unsafe(statement);
		}
	});
}
