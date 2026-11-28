import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import * as table from '$lib/server/db/schema';
import { canonicalProductPath } from '$lib/catalog/productPath';
import { buildParentSlugMap } from '../../../routes/products/catalog';

/** The product's current detail URL, derived from the live product and category rows; null when it is gone. */
export async function canonicalProductPathForId(productId: number): Promise<string | null> {
	const [row] = await db
		.select({ slug: table.product.slug, categoryId: table.product.categoryId })
		.from(table.product)
		.where(eq(table.product.id, productId))
		.limit(1);
	if (!row) return null;
	const categories = await db.select().from(table.productCategory);
	const system = buildParentSlugMap(categories).get(row.categoryId);
	return system ? canonicalProductPath(system, row.slug) : null;
}
