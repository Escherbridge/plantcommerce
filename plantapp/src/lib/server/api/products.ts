import { z } from 'zod';
import { publicProcedure, adminProcedure, router } from './trpc';
import { ProductService } from '../services/product';
import { AuditLogService } from '../services/auditLog';
import { getPublicCatalogAvailability } from '../catalogTruth/publicCatalog';
import {
	sanitizePlaceholderProduct,
	sanitizePlaceholderRow
} from '$lib/catalog/placeholderListing';

export const productsRouter = router({
	getCatalogAvailability: publicProcedure.query(() => getPublicCatalogAvailability()),

	getCategories: publicProcedure.query(() => ProductService.getCategories()),

	getProducts: publicProcedure
		.input(
			z.object({
				categoryId: z.number().optional(),
				categoryIds: z.array(z.number()).optional(),
				search: z.string().optional(),
				featured: z.boolean().optional(),
				limit: z.number().min(1).max(50).default(20),
				offset: z.number().min(0).default(0),
				sortBy: z.enum(['name', 'price', 'created']).default('created'),
				sortOrder: z.enum(['asc', 'desc']).default('desc')
			})
		)
		.query(async ({ input }) => {
			const rows = await ProductService.getProducts(input);
			return rows.map((row) => sanitizePlaceholderRow(row));
		}),

	getProduct: publicProcedure.input(z.object({ slug: z.string() })).query(async ({ input }) => {
		const product = await ProductService.getProductBySlug(input.slug);
		return product ? sanitizePlaceholderProduct(product) : null;
	}),

	getProductById: adminProcedure.input(z.object({ id: z.number() })).query(async ({ input }) => {
		const found = await ProductService.getProductById(input.id);
		if (!found) return null;
		const sellerId = (found as { sellerId?: number | null }).sellerId ?? null;
		return { ...found, sellerId };
	}),

	createProduct: adminProcedure
		.input(
			z.object({
				name: z.string().min(1),
				slug: z.string().min(1),
				description: z.string().optional(),
				shortDescription: z.string().optional(),
				sku: z.string().min(1),
				price: z.string().regex(/^\d+(\.\d{2})?$/),
				comparePrice: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				costPrice: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				stockQuantity: z.number().min(0).default(0),
				trackInventory: z.boolean().default(true),
				weight: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				dimensions: z
					.object({
						length: z.number().optional(),
						width: z.number().optional(),
						height: z.number().optional()
					})
					.optional(),
				categoryId: z.number(),
				tags: z.array(z.string()).optional(),
				metaTitle: z.string().optional(),
				metaDescription: z.string().optional(),
				isFeatured: z.boolean().default(false),
				// Product-detail fields (design-spec §5). jsonb passed through unchanged.
				descriptionHtml: z.string().optional(),
				keyFeatures: z.array(z.string()).optional(),
				stats: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
				specs: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
				inTheBox: z.array(z.string()).optional(),
				faqs: z.array(z.object({ q: z.string(), a: z.string() })).optional(),
				badges: z.array(z.string()).optional(),
				testBedNote: z.string().optional(),
				warranty: z.string().optional(),
				shippingNote: z.string().optional(),
				bundleOffer: z
					.object({
						title: z.string(),
						price: z.string(),
						compareAt: z.string(),
						blurb: z.string()
					})
					.nullable()
					.optional(),
				relatedProductIds: z.array(z.number()).optional(),
				currency: z.string().optional(),
				ratingAverage: z
					.string()
					.regex(/^\d+(\.\d{1,2})?$/)
					.optional(),
				reviewCount: z.number().int().min(0).optional()
			})
		)
		.mutation(async ({ ctx, input }) => {
			const product = await ProductService.createProduct(input);
			await AuditLogService.log(ctx.user.id, 'create_product', {
				productId: product.id,
				productName: product.name
			});
			return product;
		}),

	updateProduct: adminProcedure
		.input(
			z.object({
				id: z.number(),
				name: z.string().min(1).optional(),
				slug: z.string().min(1).optional(),
				description: z.string().optional(),
				shortDescription: z.string().optional(),
				sku: z.string().min(1).optional(),
				price: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				comparePrice: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				costPrice: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				stockQuantity: z.number().min(0).optional(),
				trackInventory: z.boolean().optional(),
				weight: z
					.string()
					.regex(/^\d+(\.\d{2})?$/)
					.optional(),
				dimensions: z
					.object({
						length: z.number().optional(),
						width: z.number().optional(),
						height: z.number().optional()
					})
					.optional(),
				categoryId: z.number().optional(),
				tags: z.array(z.string()).optional(),
				metaTitle: z.string().optional(),
				metaDescription: z.string().optional(),
				isFeatured: z.boolean().optional(),
				isActive: z.boolean().optional(),
				// Product-detail fields (design-spec §5). jsonb passed through unchanged.
				descriptionHtml: z.string().optional(),
				keyFeatures: z.array(z.string()).optional(),
				stats: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
				specs: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
				inTheBox: z.array(z.string()).optional(),
				faqs: z.array(z.object({ q: z.string(), a: z.string() })).optional(),
				badges: z.array(z.string()).optional(),
				testBedNote: z.string().optional(),
				warranty: z.string().optional(),
				shippingNote: z.string().optional(),
				bundleOffer: z
					.object({
						title: z.string(),
						price: z.string(),
						compareAt: z.string(),
						blurb: z.string()
					})
					.nullable()
					.optional(),
				relatedProductIds: z.array(z.number()).optional(),
				currency: z.string().optional(),
				ratingAverage: z
					.string()
					.regex(/^\d+(\.\d{1,2})?$/)
					.optional(),
				reviewCount: z.number().int().min(0).optional()
			})
		)
		.mutation(async ({ ctx, input }) => {
			const { id, ...updateData } = input;
			const product = await ProductService.updateProduct(id, updateData);
			await AuditLogService.log(ctx.user.id, 'update_product', {
				productId: product.id,
				productName: product.name
			});
			return product;
		}),

	deleteProduct: adminProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			await ProductService.deleteProduct(input.id);
			await AuditLogService.log(ctx.user.id, 'delete_product', { productId: input.id });
			return { success: true };
		}),

	createCategory: adminProcedure
		.input(
			z.object({
				name: z.string().min(1),
				slug: z.string().min(1),
				description: z.string().optional(),
				parentId: z.number().optional(),
				sortOrder: z.number().default(0)
			})
		)
		.mutation(({ input }) => ProductService.createCategory(input)),

	getAllCategories: adminProcedure.query(() => ProductService.getAllCategories()),

	addProductImage: adminProcedure
		.input(
			z.object({
				productId: z.number(),
				fileId: z.string().uuid(),
				altText: z.string().optional(),
				isMain: z.boolean().default(false),
				sortOrder: z.number().optional()
			})
		)
		.mutation(({ input }) =>
			ProductService.addProductImage(
				input.productId,
				input.fileId,
				input.altText,
				input.isMain,
				input.sortOrder
			)
		),

	updateProductImage: adminProcedure
		.input(
			z.object({
				imageId: z.number(),
				fileId: z.string().uuid().optional(),
				altText: z.string().optional(),
				isMain: z.boolean().optional(),
				sortOrder: z.number().optional()
			})
		)
		.mutation(({ input }) => {
			const { imageId, ...updates } = input;
			return ProductService.updateProductImage(imageId, updates);
		}),

	deleteProductImage: adminProcedure
		.input(z.object({ imageId: z.number() }))
		.mutation(({ input }) =>
			ProductService.deleteProductImage(input.imageId).then(() => ({ success: true }))
		),

	getProductImages: adminProcedure
		.input(z.object({ productId: z.number() }))
		.query(({ input }) => ProductService.getProductImages(input.productId)),

	getAllProducts: adminProcedure
		.input(
			z.object({
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0),
				search: z.string().optional(),
				categoryId: z.number().optional(),
				isActive: z.boolean().optional()
			})
		)
		.query(({ input }) => ProductService.getAllProducts(input))
});

export type ProductsRouter = typeof productsRouter;
