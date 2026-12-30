import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { adminProcedure, router } from './trpc';
import { ProductService } from '../services/product';
import { OrderService, type OrderStatus } from '../services/order';
import { UserService } from '../services/user';
import { ContentService, type AdminContentFilter } from '../services/content';
import AffiliateService, { AffiliateNotFoundError } from '../services/affiliate';
import { SellerService } from '../services/seller';
import { AuditLogService } from '../services/auditLog';
import { db } from '../db';
import { product, order, user as userTable, affiliate, seller } from '../db/schema';
import { sql, eq, and, asc } from 'drizzle-orm';
import { inviteRoles, userRoles } from '$lib/auth/userRole';
import { createManagerInvite } from '../services/managerInvite';

export const adminRouter = router({
	/**
	 * Get dashboard statistics
	 */
	getDashboardStats: adminProcedure.query(async () => {
		try {
			// Get total revenue
			const revenueResult = await db
				.select({ total: sql<number>`COALESCE(SUM(CAST(${order.totalAmount} AS DECIMAL)), 0)` })
				.from(order);
			const totalRevenue = Number(revenueResult[0]?.total || 0);

			// Get total orders
			const ordersCount = await db.select({ count: sql<number>`COUNT(*)` }).from(order);
			const totalOrders = Number(ordersCount[0]?.count || 0);

			// Get total users
			const usersCount = await db.select({ count: sql<number>`COUNT(*)` }).from(userTable);
			const totalUsers = Number(usersCount[0]?.count || 0);

			// Get total products
			const productsCount = await db.select({ count: sql<number>`COUNT(*)` }).from(product);
			const totalProducts = Number(productsCount[0]?.count || 0);

			// Get recent orders (last 7 days)
			const sevenDaysAgo = new Date();
			sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
			const recentOrdersCount = await db
				.select({ count: sql<number>`COUNT(*)` })
				.from(order)
				.where(sql`${order.createdAt} >= ${sevenDaysAgo}`);
			const recentOrders = Number(recentOrdersCount[0]?.count || 0);

			// Get low stock products
			const lowStockCount = await db
				.select({ count: sql<number>`COUNT(*)` })
				.from(product)
				.where(sql`${product.stockQuantity} < 10 AND ${product.trackInventory} = true`);
			const lowStockProducts = Number(lowStockCount[0]?.count || 0);

			return {
				totalRevenue,
				totalOrders,
				totalUsers,
				totalProducts,
				recentOrders,
				lowStockProducts
			};
		} catch (error) {
			console.error('Error getting dashboard stats:', error);
			throw new TRPCError({
				code: 'INTERNAL_SERVER_ERROR',
				message: 'Dashboard data is unavailable'
			});
		}
	}),

	/**
	 * Get recent orders
	 */
	getRecentOrders: adminProcedure
		.input(z.object({ limit: z.number().min(1).max(100).default(10) }))
		.query(async ({ input }) => {
			try {
				return await OrderService.getAllOrders(input.limit);
			} catch (error) {
				console.error('Error getting recent orders:', error);
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: 'Recent orders are unavailable'
				});
			}
		}),

	/**
	 * Get all products for admin
	 */
	getAllProducts: adminProcedure
		.input(
			z.object({
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0),
				search: z.string().optional(),
				categoryId: z.number().optional()
			})
		)
		.query(async ({ input }) => {
			try {
				return await ProductService.getAllProducts(input);
			} catch (error) {
				console.error('Error getting products:', error);
				return [];
			}
		}),

	/**
	 * Get all orders for admin
	 */
	getAllOrders: adminProcedure
		.input(
			z.object({
				status: z.string().optional(),
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0)
			})
		)
		.query(async ({ input }) => {
			try {
				return await OrderService.getAllOrders(
					input.limit,
					input.offset,
					input.status as OrderStatus | undefined
				);
			} catch (error) {
				console.error('Error getting orders:', error);
				return [];
			}
		}),

	/**
	 * Get all users for admin
	 */
	getAllUsers: adminProcedure
		.input(
			z.object({
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0),
				role: z.enum(userRoles).optional()
			})
		)
		.query(async ({ input }) => {
			try {
				return await UserService.getAllUsers(input.limit, input.offset, input.role);
			} catch (error) {
				console.error('Error getting users:', error);
				return [];
			}
		}),

	/**
	 * Get all content for admin
	 */
	getAllContent: adminProcedure
		.input(
			z.object({
				type: z.string().optional(),
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0)
			})
		)
		.query(async ({ input }) => {
			try {
				return await ContentService.getAllPages({
					...input,
					type: input.type as AdminContentFilter['type']
				});
			} catch (error) {
				console.error('Error getting content:', error);
				return [];
			}
		}),

	/**
	 * Get analytics data
	 */
	getAnalytics: adminProcedure.query(async () => {
		try {
			// Calculate analytics
			const revenueResult = await db
				.select({ total: sql<number>`COALESCE(SUM(CAST(${order.totalAmount} AS DECIMAL)), 0)` })
				.from(order);
			const totalRevenue = Number(revenueResult[0]?.total || 0);

			const ordersCount = await db.select({ count: sql<number>`COUNT(*)` }).from(order);
			const totalOrders = Number(ordersCount[0]?.count || 0);

			const averageOrderValue = totalOrders > 0 ? totalRevenue / totalOrders : 0;

			return {
				totalRevenue,
				totalOrders,
				averageOrderValue,
				conversionRate: 0,
				topProducts: [],
				topCategories: [],
				revenueByMonth: []
			};
		} catch (error) {
			console.error('Error getting analytics:', error);
			throw new TRPCError({
				code: 'INTERNAL_SERVER_ERROR',
				message: 'Analytics data is unavailable'
			});
		}
	}),

	/**
	 * Get pending affiliate applications
	 */
	getPendingAffiliates: adminProcedure
		.input(
			z.object({
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0)
			})
		)
		.query(async ({ input }) => {
			try {
				const affiliates = await db
					.select({
						id: affiliate.id,
						affiliateCode: affiliate.affiliateCode,
						status: affiliate.status,
						website: affiliate.website,
						socialMedia: affiliate.socialMedia,
						audience: affiliate.audience,
						promotionMethod: affiliate.promotionMethod,
						monthlyTraffic: affiliate.monthlyTraffic,
						whyJoin: affiliate.whyJoin,
						totalEarnings: affiliate.totalEarnings,
						createdAt: affiliate.createdAt,
						user: {
							id: userTable.id,
							firstName: userTable.firstName,
							lastName: userTable.lastName,
							email: userTable.email
						}
					})
					.from(affiliate)
					.innerJoin(userTable, eq(affiliate.userId, userTable.id))
					.where(eq(affiliate.status, 'pending'))
					.limit(input.limit)
					.offset(input.offset);

				return affiliates;
			} catch (error) {
				console.error('Error getting pending affiliates:', error);
				return [];
			}
		}),

	/**
	 * Get all affiliate applications
	 */
	getAllAffiliates: adminProcedure
		.input(
			z.object({
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0),
				status: z.enum(['pending', 'active', 'rejected', 'suspended']).optional()
			})
		)
		.query(async ({ input }) => {
			try {
				let query = db
					.select({
						id: affiliate.id,
						affiliateCode: affiliate.affiliateCode,
						status: affiliate.status,
						website: affiliate.website,
						socialMedia: affiliate.socialMedia,
						audience: affiliate.audience,
						promotionMethod: affiliate.promotionMethod,
						monthlyTraffic: affiliate.monthlyTraffic,
						whyJoin: affiliate.whyJoin,
						totalEarnings: affiliate.totalEarnings,
						createdAt: affiliate.createdAt,
						user: {
							id: userTable.id,
							firstName: userTable.firstName,
							lastName: userTable.lastName,
							email: userTable.email
						}
					})
					.from(affiliate)
					.innerJoin(userTable, eq(affiliate.userId, userTable.id));

				if (input.status) {
					query = query.where(eq(affiliate.status, input.status)) as any;
				}

				const affiliates = await query.limit(input.limit).offset(input.offset);

				return affiliates;
			} catch (error) {
				console.error('Error getting affiliates:', error);
				return [];
			}
		}),

	/**
	 * Approve an affiliate application
	 */
	approveAffiliate: adminProcedure
		.input(z.object({ affiliateId: z.number() }))
		.mutation(async ({ input }) => {
			try {
				await AffiliateService.approveAffiliate(input.affiliateId);

				return { success: true, affiliateId: input.affiliateId };
			} catch (error) {
				if (error instanceof TRPCError) throw error;
				if (error instanceof AffiliateNotFoundError) {
					throw new TRPCError({
						code: 'NOT_FOUND',
						message: 'Affiliate not found'
					});
				}
				console.error('Error approving affiliate:', error);
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: 'Failed to approve affiliate'
				});
			}
		}),

	/**
	 * Reject an affiliate application
	 */
	rejectAffiliate: adminProcedure
		.input(z.object({ affiliateId: z.number() }))
		.mutation(async ({ input }) => {
			try {
				await AffiliateService.rejectAffiliate(input.affiliateId);

				return { success: true, affiliateId: input.affiliateId };
			} catch (error) {
				if (error instanceof TRPCError) throw error;
				if (error instanceof AffiliateNotFoundError) {
					throw new TRPCError({
						code: 'NOT_FOUND',
						message: 'Affiliate not found'
					});
				}
				console.error('Error rejecting affiliate:', error);
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: 'Failed to reject affiliate'
				});
			}
		}),

	/**
	 * Create a manager invite. Non-admins are rejected by adminProcedure.
	 */
	createManagerInvite: adminProcedure
		.input(
			z.object({
				role: z.string(),
				label: z.string().max(1000).optional().default(''),
				expires: z.string().max(40).optional().default(''),
				useLimit: z.string().max(20).optional().default(''),
				note: z.string().max(2000).optional().default('')
			})
		)
		.mutation(async ({ ctx, input }) => {
			if (!inviteRoles.includes(input.role as (typeof inviteRoles)[number])) {
				throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a role for this invite.' });
			}
			const result = await createManagerInvite({
				actor: ctx.user,
				actorId: ctx.user.id,
				form: input
			});
			if (!result.ok) {
				throw new TRPCError({
					code: 'BAD_REQUEST',
					message: result.fieldErrors[0]?.message ?? 'Invalid invite.'
				});
			}
			return {
				id: result.invite.id,
				url: result.invite.url,
				status: result.invite.displayStatus
			};
		}),

	/**
	 * List all sellers joined with their user account details.
	 */
	listSellers: adminProcedure.query(async () => {
		try {
			return await db
				.select({
					id: seller.id,
					userId: seller.userId,
					username: userTable.username,
					email: userTable.email,
					displayName: seller.displayName,
					status: seller.status,
					createdAt: seller.createdAt
				})
				.from(seller)
				.innerJoin(userTable, eq(seller.userId, userTable.id))
				.orderBy(asc(seller.createdAt), asc(seller.id));
		} catch (error) {
			if (error instanceof TRPCError) throw error;
			console.error('Error listing sellers:', error);
			throw new TRPCError({
				code: 'INTERNAL_SERVER_ERROR',
				message: 'Failed to list sellers'
			});
		}
	}),

	/**
	 * Provision a seller account for an existing user.
	 * Single-role invariant: promotes 'customer' -> 'seller', keeps existing 'seller',
	 * and refuses to overwrite any other role ('admin', 'affiliate', 'instructor').
	 */
	provisionSeller: adminProcedure
		.input(
			z.object({
				userId: z.string().min(1),
				displayName: z.string().min(1).max(80).optional()
			})
		)
		.mutation(async ({ ctx, input }) => {
			let previousRole: string = '';
			const provisioned = await db.transaction(async (tx) => {
				const [targetUser] = await tx
					.select({ id: userTable.id, role: userTable.role })
					.from(userTable)
					.where(eq(userTable.id, input.userId))
					.limit(1);

				if (!targetUser) {
					throw new TRPCError({
						code: 'NOT_FOUND',
						message: 'User not found'
					});
				}
				previousRole = targetUser.role;

				if (targetUser.role === 'customer') {
					const [promoted] = await tx
						.update(userTable)
						.set({ role: 'seller', updatedAt: new Date() })
						.where(and(eq(userTable.id, input.userId), eq(userTable.role, 'customer')))
						.returning({ id: userTable.id });

					if (!promoted) {
						throw new TRPCError({
							code: 'CONFLICT',
							message: 'User role changed concurrently; cannot promote to seller'
						});
					}
				} else if (targetUser.role !== 'seller') {
					throw new TRPCError({
						code: 'CONFLICT',
						message: `Cannot provision seller: user already has role '${targetUser.role}'`
					});
				}

				try {
					return await SellerService.createForSellerUser(tx, {
						userId: input.userId,
						displayName: input.displayName
					});
				} catch (error) {
					if (error instanceof TRPCError) throw error;
					throw new TRPCError({
						code: 'BAD_REQUEST',
						message: error instanceof Error ? error.message : 'Failed to provision seller'
					});
				}
			});

			await AuditLogService.log(ctx.user.id, 'seller.provisioned', {
				targetUserId: input.userId,
				sellerId: provisioned.id,
				displayName: provisioned.displayName,
				previousRole
			});
			return provisioned;
		}),

	/**
	 * Link a product to an active seller, or pass null to keep it with Aevani (House).
	 */
	linkProductSeller: adminProcedure
		.input(
			z.object({
				productId: z.number().int().positive(),
				sellerId: z.number().int().positive().nullable()
			})
		)
		.mutation(async ({ ctx, input }) => {
			const linked = await db.transaction(async (tx) => {
				const [existingProduct] = await tx
					.select({ id: product.id })
					.from(product)
					.where(eq(product.id, input.productId))
					.limit(1);

				if (!existingProduct) {
					throw new TRPCError({
						code: 'NOT_FOUND',
						message: 'Product not found'
					});
				}

				try {
					await SellerService.linkProduct(tx, input.productId, input.sellerId);
				} catch (error) {
					if (error instanceof TRPCError) throw error;
					throw new TRPCError({
						code: 'BAD_REQUEST',
						message: error instanceof Error ? error.message : 'Failed to link product to seller'
					});
				}

				return { productId: input.productId, sellerId: input.sellerId };
			});

			await AuditLogService.log(ctx.user.id, 'product.seller_linked', {
				productId: input.productId,
				sellerId: input.sellerId
			});
			return linked;
		})
});

export type AdminRouter = typeof adminRouter;
