import { isRedirect } from '@sveltejs/kit';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A visitor following /aff/<code>: the redirect must land on a product page that exists, with the attribution
// cookie set. Real Postgres; skipped without FLOW_TEST_DATABASE_URL.
const databaseUrl = process.env.FLOW_TEST_DATABASE_URL;

vi.mock('$app/environment', () => ({
	dev: true,
	building: false,
	browser: false,
	version: 'test'
}));
vi.mock('$env/dynamic/private', () => ({
	env: {
		AFFILIATE_ATTRIBUTION_ENABLED: 'true',
		AFFILIATE_ATTRIBUTION_COOKIE_SECRET: 'x'.repeat(48),
		AFFILIATE_ATTRIBUTION_WINDOW_DAYS: '30'
	}
}));
vi.mock('$lib/server/db', async () => {
	const url = process.env.FLOW_TEST_DATABASE_URL;
	if (!url) return { db: {}, sqlClient: null };
	const { default: postgres } = await import('postgres');
	const { drizzle } = await import('drizzle-orm/postgres-js');
	const schema = await import('$lib/server/db/schema');
	const sqlClient = postgres(url, { max: 5, onnotice: () => {} });
	return { sqlClient, db: drizzle(sqlClient, { schema }) };
});

describe.skipIf(!databaseUrl)('following an affiliate link', { timeout: 30_000 }, () => {
	let sql: Awaited<typeof import('$lib/server/db')>['sqlClient'];
	let affiliateId: number;

	beforeEach(async () => {
		vi.resetModules();
		sql = (await import('$lib/server/db')).sqlClient;
		await sql.unsafe(
			`TRUNCATE "user", affiliate, affiliate_link, affiliate_attribution, affiliate_click_dedupe, product, product_category CASCADE`
		);
		await sql`INSERT INTO "user" (id, username, email, password_hash) VALUES ('aff', 'aff', 'aff@example.com', 'x')`;
		[{ id: affiliateId }] =
			await sql`INSERT INTO affiliate (user_id, affiliate_code, status) VALUES ('aff', 'C1', 'active') RETURNING id`;
		// A system (parent) category with a child, as the catalogue groups them.
		await sql`INSERT INTO product_category (id, name, slug, parent_id) VALUES (1, 'Hydroponics', 'hydroponics', NULL)`;
		await sql`INSERT INTO product_category (id, name, slug, parent_id) VALUES (2, 'Nutrients', 'nutrients-media', 1)`;
		await sql`INSERT INTO product (id, name, slug, sku, price, category_id, coming_soon) VALUES (1, 'Starter Kit', 'permaculture-starter-kit', 'k1', '40.00', 2, false)`;
	});

	afterAll(async () => {
		await sql?.end({ timeout: 2 });
	});

	async function follow(code: string) {
		const jar = new Map<string, string>();
		const cookies = {
			get: (name: string) => jar.get(name),
			set: (name: string, value: string) => void jar.set(name, value),
			delete: (name: string) => void jar.delete(name)
		};
		const { load } = await import('./[linkCode]/+page.server');
		let location = '';
		try {
			await load({ params: { linkCode: code }, cookies, locals: { user: null } } as never);
		} catch (caught) {
			if (!isRedirect(caught)) throw caught;
			location = caught.location;
		}
		return { location, cookieNames: [...jar.keys()] };
	}

	/** What the product route does with that URL: `/products/[category]/[slug]` must match and load. */
	async function openProductPage(location: string) {
		const match = /^\/products\/([^/]+)\/([^/]+)$/.exec(location);
		expect(match, `${location} must match /products/[category]/[slug]`).not.toBeNull();
		const { load } = await import('../products/[category]/[slug]/+page.server');
		return (await load({ params: { category: match![1], slug: match![2] } } as never)) as {
			product: { slug: string };
		};
	}

	it('a freshly generated link lands on the product page and sets the attribution cookie', async () => {
		const { AffiliateService } = await import('$lib/server/services/affiliate');
		const link = await AffiliateService.createAffiliateLink({ affiliateId, productId: 1 });
		const { location, cookieNames } = await follow(link.linkCode);
		expect(location).toBe('/products/hydroponics/permaculture-starter-kit');
		expect((await openProductPage(location)).product.slug).toBe('permaculture-starter-kit');
		expect(cookieNames).toContain('aevani_affiliate_attribution');
	});

	it('a link to a product that is no longer active sends the visitor to the catalogue, not a 404', async () => {
		await sql`UPDATE product SET is_active = false WHERE id = 1`;
		await sql`INSERT INTO affiliate_link (affiliate_id, product_id, link_code, original_url, affiliate_url)
			VALUES (${affiliateId}, 1, 'GONE1234', '/products/hydroponics/permaculture-starter-kit', '/aff/GONE1234')`;
		expect((await follow('GONE1234')).location).toBe('/products');
	});

	it.each([
		['seeded, slug only', '/products/permaculture-starter-kit'],
		['seeded, with a ?ref query', '/products/permaculture-starter-kit?ref=OLD']
	])(
		'an old-style stored link (%s) still resolves to the real product page',
		async (_label, stored) => {
			await sql`INSERT INTO affiliate_link (affiliate_id, product_id, link_code, original_url, affiliate_url)
			VALUES (${affiliateId}, 1, 'OLDLINK1', ${stored}, ${stored})`;
			const { location, cookieNames } = await follow('OLDLINK1');
			expect(location).toBe('/products/hydroponics/permaculture-starter-kit');
			expect((await openProductPage(location)).product.slug).toBe('permaculture-starter-kit');
			expect(cookieNames).toContain('aevani_affiliate_attribution');
		}
	);
});
