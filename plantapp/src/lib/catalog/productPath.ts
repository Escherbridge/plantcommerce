/** The one product detail URL shape (`/products/[system]/[slug]`); catalogue, search, affiliate links and the seed share it. */
export function canonicalProductPath(system: string, productSlug: string): string {
	return `/products/${system}/${productSlug}`;
}
