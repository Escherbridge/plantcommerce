import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { canonicalProductPath } from '$lib/catalog/productPath';

/**
 * The product's current detail URL from the live rows (its category, and that category's parent if any).
 * Null when the product is gone or inactive, so callers send the visitor to the catalogue instead of a 404.
 */
export async function canonicalProductPathForId(productId: number): Promise<string | null> {
	const [row] = await db
		.select({
			slug: table.product.slug,
			isActive: table.product.isActive,
			categorySlug: table.productCategory.slug,
			parentId: table.productCategory.parentId
		})
		.from(table.product)
		.innerJoin(table.productCategory, eq(table.product.categoryId, table.productCategory.id))
		.where(eq(table.product.id, productId))
		.limit(1);
	if (!row || !row.isActive) return null;
	let system = row.categorySlug;
	if (row.parentId) {
		const [parent] = await db
			.select({ slug: table.productCategory.slug })
			.from(table.productCategory)
			.where(eq(table.productCategory.id, row.parentId))
			.limit(1);
		if (parent) system = parent.slug;
	}
	return canonicalProductPath(system, row.slug);
}
