import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Param } from 'drizzle-orm';
import type { UserRole } from '$lib/auth/userRole';
import { product, seller, user } from '../db/schema';
import { SellerService } from '../services/seller';

type UserRow = {
	id: string;
	username: string;
	email: string;
	role: UserRole;
	updatedAt: Date;
};

type SellerRow = {
	id: number;
	userId: string;
	displayName: string;
	status: 'pending' | 'active' | 'suspended';
	createdAt: Date;
	updatedAt: Date;
};

type ProductRow = {
	id: number;
	name: string;
	sellerId: number | null;
	updatedAt: Date;
};

const state = vi.hoisted(() => ({
	users: new Map<string, UserRow>(),
	sellers: new Map<number, SellerRow>(),
	products: new Map<number, ProductRow>(),
	nextSellerId: 1
}));

/** Extract column=value equality predicates from a real Drizzle SQL expression. */
function extractEqFilters(expr: any): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (!expr || typeof expr !== 'object') return out;

	const chunks: any[] = Array.isArray(expr.queryChunks) ? expr.queryChunks : [];
	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i];
		if (chunk && Array.isArray(chunk.queryChunks)) {
			Object.assign(out, extractEqFilters(chunk));
		} else if (chunk && typeof chunk === 'object' && 'name' in chunk && 'table' in chunk) {
			// Look ahead for the Drizzle Param chunk in `col = param` (skip StringChunk separators).
			for (let j = i + 1; j < chunks.length; j++) {
				const candidate = chunks[j];
				if (candidate instanceof Param) {
					out[chunk.name] = candidate.value;
					break;
				}
			}
		}
	}
	return out;
}

function createFakeDb() {
	function matches(row: Record<string, unknown>, filters: Record<string, unknown>, tbl: any) {
		const keyMap: Record<string, string> =
			tbl === user
				? { id: 'id', role: 'role' }
				: tbl === seller
					? { id: 'id', user_id: 'userId', status: 'status' }
					: { id: 'id', seller_id: 'sellerId' };

		return Object.entries(filters).every(([col, val]) => {
			const prop = keyMap[col] ?? col;
			return row[prop] === val;
		});
	}

	function rowsFor(tbl: any): any[] {
		if (tbl === user) return Array.from(state.users.values());
		if (tbl === seller) return Array.from(state.sellers.values());
		if (tbl === product) return Array.from(state.products.values());
		return [];
	}

	const dbLike: any = {
		select(_projection?: Record<string, unknown>) {
			let primaryTable: any = null;
			let joinedUser = false;
			let filters: Record<string, unknown> = {};
			let maxRows: number | null = null;

			const execute = () => {
				if (primaryTable === seller && joinedUser) {
					return Array.from(state.sellers.values())
						.filter((s) => matches(s, filters, seller) && state.users.has(s.userId))
						.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id)
						.map((s) => {
							const u = state.users.get(s.userId)!;
							return {
								id: s.id,
								userId: s.userId,
								username: u.username,
								email: u.email,
								displayName: s.displayName,
								status: s.status,
								createdAt: s.createdAt
							};
						});
				}
				const filtered = rowsFor(primaryTable).filter((r) => matches(r, filters, primaryTable));
				return maxRows === null ? filtered : filtered.slice(0, maxRows);
			};

			const builder: any = {
				from(tbl: any) {
					primaryTable = tbl;
					return builder;
				},
				innerJoin(tbl: any) {
					if (tbl === user) joinedUser = true;
					return builder;
				},
				where(expr: any) {
					filters = extractEqFilters(expr);
					return builder;
				},
				orderBy() {
					return builder;
				},
				limit(n: number) {
					maxRows = n;
					return Promise.resolve(execute());
				},
				then(resolve: any, reject: any) {
					return Promise.resolve(execute()).then(resolve, reject);
				}
			};
			return builder;
		},

		update(tbl: any) {
			let patch: Record<string, unknown> = {};
			let filters: Record<string, unknown> = {};

			const execute = () => {
				const updated: any[] = [];
				for (const row of rowsFor(tbl)) {
					if (matches(row, filters, tbl)) {
						Object.assign(row, patch);
						updated.push({ ...row });
					}
				}
				return updated;
			};

			const builder: any = {
				set(values: Record<string, unknown>) {
					patch = values;
					return builder;
				},
				where(expr: any) {
					filters = extractEqFilters(expr);
					return builder;
				},
				returning() {
					return Promise.resolve(execute());
				},
				then(resolve: any, reject: any) {
					return Promise.resolve(execute()).then(resolve, reject);
				}
			};
			return builder;
		},

		insert(tbl: any) {
			let values: Record<string, unknown> = {};
			const builder: any = {
				values(v: Record<string, unknown>) {
					values = v;
					return builder;
				},
				returning() {
					if (tbl === seller) {
						const row: SellerRow = {
							id: state.nextSellerId++,
							userId: String(values.userId),
							displayName: String(values.displayName),
							status: (values.status as SellerRow['status']) ?? 'pending',
							createdAt: (values.createdAt as Date) ?? new Date(),
							updatedAt: (values.updatedAt as Date) ?? new Date()
						};
						state.sellers.set(row.id, row);
						return Promise.resolve([{ ...row }]);
					}
					return Promise.resolve([]);
				}
			};
			return builder;
		},

		transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
			return fn(dbLike);
		}
	};

	return dbLike;
}

vi.mock('../db', () => ({ db: createFakeDb() }));

import { adminRouter } from './admin';

function makeEvent() {
	return {
		url: new URL('https://aevani.test/api/trpc/admin'),
		request: new Request('https://aevani.test/api/trpc/admin', { method: 'POST' }),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

function makeCaller(role: UserRole | null) {
	if (role === null) {
		return adminRouter.createCaller({
			event: makeEvent(),
			user: null,
			session: null
		});
	}
	return adminRouter.createCaller({
		event: makeEvent(),
		user: { id: `caller-${role}`, role, emailVerified: true } as any,
		session: { id: `sess-${role}` } as any
	});
}

describe('admin seller provisioning & product linking', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		state.users.clear();
		state.sellers.clear();
		state.products.clear();
		state.nextSellerId = 1;

		state.users.set('u-cust', {
			id: 'u-cust',
			username: 'cust_one',
			email: 'cust@example.com',
			role: 'customer',
			updatedAt: new Date('2026-01-01T00:00:00Z')
		});
		state.users.set('u-seller', {
			id: 'u-seller',
			username: 'green_thumb',
			email: 'seller@example.com',
			role: 'seller',
			updatedAt: new Date('2026-01-01T00:00:00Z')
		});
		state.users.set('u-admin', {
			id: 'u-admin',
			username: 'site_admin',
			email: 'admin@example.com',
			role: 'admin',
			updatedAt: new Date('2026-01-01T00:00:00Z')
		});
		state.users.set('u-aff', {
			id: 'u-aff',
			username: 'aff_partner',
			email: 'aff@example.com',
			role: 'affiliate',
			updatedAt: new Date('2026-01-01T00:00:00Z')
		});
		state.users.set('u-inst', {
			id: 'u-inst',
			username: 'lead_inst',
			email: 'inst@example.com',
			role: 'instructor',
			updatedAt: new Date('2026-01-01T00:00:00Z')
		});

		state.products.set(10, {
			id: 10,
			name: 'Hydro Pod',
			sellerId: null,
			updatedAt: new Date('2026-01-01T00:00:00Z')
		});
	});

	describe('auth guards', () => {
		it('rejects unauthenticated callers with UNAUTHORIZED', async () => {
			const caller = makeCaller(null);
			await expect(caller.listSellers()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
			await expect(caller.provisionSeller({ userId: 'u-cust' })).rejects.toMatchObject({
				code: 'UNAUTHORIZED'
			});
			await expect(
				caller.linkProductSeller({ productId: 10, sellerId: null })
			).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
		});

		it.each(['customer', 'seller', 'affiliate', 'instructor'] as const)(
			'rejects %s callers with FORBIDDEN',
			async (role) => {
				const caller = makeCaller(role);
				await expect(caller.listSellers()).rejects.toMatchObject({ code: 'FORBIDDEN' });
				await expect(caller.provisionSeller({ userId: 'u-cust' })).rejects.toMatchObject({
					code: 'FORBIDDEN'
				});
				await expect(
					caller.linkProductSeller({ productId: 10, sellerId: null })
				).rejects.toMatchObject({ code: 'FORBIDDEN' });
			}
		);
	});

	describe('listSellers', () => {
		it('returns seller rows joined with user metadata', async () => {
			const createdAt = new Date('2026-02-01T00:00:00Z');
			state.sellers.set(1, {
				id: 1,
				userId: 'u-seller',
				displayName: 'Green Thumb Farms',
				status: 'active',
				createdAt,
				updatedAt: createdAt
			});

			const rows = await makeCaller('admin').listSellers();
			expect(rows).toEqual([
				{
					id: 1,
					userId: 'u-seller',
					username: 'green_thumb',
					email: 'seller@example.com',
					displayName: 'Green Thumb Farms',
					status: 'active',
					createdAt
				}
			]);
		});
	});

	describe('provisionSeller', () => {
		it('returns NOT_FOUND when the user does not exist', async () => {
			await expect(
				makeCaller('admin').provisionSeller({ userId: 'missing-user' })
			).rejects.toMatchObject({ code: 'NOT_FOUND' });
		});

		it('promotes a customer to seller and delegates to SellerService.createForSellerUser', async () => {
			const spy = vi.spyOn(SellerService, 'createForSellerUser');

			const result = await makeCaller('admin').provisionSeller({
				userId: 'u-cust',
				displayName: 'Meadow Nursery'
			});

			expect(state.users.get('u-cust')?.role).toBe('seller');
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy).toHaveBeenCalledWith(expect.anything(), {
				userId: 'u-cust',
				displayName: 'Meadow Nursery'
			});
			expect(result).toMatchObject({
				userId: 'u-cust',
				displayName: 'Meadow Nursery',
				status: 'active'
			});
		});

		it('allows provisioning for an existing seller without altering role and returns existing row idempotently', async () => {
			const existing = await makeCaller('admin').provisionSeller({
				userId: 'u-seller',
				displayName: 'Green Thumb'
			});
			const again = await makeCaller('admin').provisionSeller({
				userId: 'u-seller',
				displayName: 'Another Name'
			});

			expect(state.users.get('u-seller')?.role).toBe('seller');
			expect(again.id).toBe(existing.id);
			expect(again.displayName).toBe('Green Thumb');
		});

		it.each([
			['u-admin', 'admin'],
			['u-aff', 'affiliate'],
			['u-inst', 'instructor']
		] as const)('refuses to overwrite existing %s role (%s)', async (userId, role) => {
			const spy = vi.spyOn(SellerService, 'createForSellerUser');

			await expect(makeCaller('admin').provisionSeller({ userId })).rejects.toMatchObject({
				code: 'CONFLICT'
			});
			expect(state.users.get(userId)?.role).toBe(role);
			expect(spy).not.toHaveBeenCalled();
		});
	});

	describe('linkProductSeller', () => {
		it('returns NOT_FOUND when the product does not exist', async () => {
			await expect(
				makeCaller('admin').linkProductSeller({ productId: 999, sellerId: null })
			).rejects.toMatchObject({ code: 'NOT_FOUND' });
		});

		it('links a product to an active seller and can reset back to null (house)', async () => {
			state.sellers.set(5, {
				id: 5,
				userId: 'u-seller',
				displayName: 'Active Farm',
				status: 'active',
				createdAt: new Date(),
				updatedAt: new Date()
			});
			const spy = vi.spyOn(SellerService, 'linkProduct');

			const linked = await makeCaller('admin').linkProductSeller({ productId: 10, sellerId: 5 });
			expect(linked).toEqual({ productId: 10, sellerId: 5 });
			expect(state.products.get(10)?.sellerId).toBe(5);
			expect(spy).toHaveBeenCalledWith(expect.anything(), 10, 5);

			const reset = await makeCaller('admin').linkProductSeller({ productId: 10, sellerId: null });
			expect(reset).toEqual({ productId: 10, sellerId: null });
			expect(state.products.get(10)?.sellerId).toBeNull();
			expect(spy).toHaveBeenCalledWith(expect.anything(), 10, null);
		});

		it('rejects linking to a suspended, pending, or missing seller with BAD_REQUEST', async () => {
			state.sellers.set(6, {
				id: 6,
				userId: 'u-seller',
				displayName: 'Suspended Farm',
				status: 'suspended',
				createdAt: new Date(),
				updatedAt: new Date()
			});
			state.sellers.set(7, {
				id: 7,
				userId: 'u-cust',
				displayName: 'Pending Farm',
				status: 'pending',
				createdAt: new Date(),
				updatedAt: new Date()
			});

			for (const badSellerId of [6, 7, 999]) {
				await expect(
					makeCaller('admin').linkProductSeller({ productId: 10, sellerId: badSellerId })
				).rejects.toMatchObject({
					code: 'BAD_REQUEST',
					message: 'Products can only be linked to an active seller'
				});
			}
			expect(state.products.get(10)?.sellerId).toBeNull();
		});
	});
});
