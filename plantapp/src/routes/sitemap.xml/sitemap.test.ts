import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { isPublicIndexablePath } from '$lib/config/site';
import { _publicSitemapRoutes, _publishedContentPaths, _renderPublicSitemap } from './+server';

describe('public crawler discovery', () => {
	it('publishes public learn, catalog, and support routes at the apex', async () => {
		const source = await readFile(new URL('./+server.ts', import.meta.url), 'utf8');
		const xml = _renderPublicSitemap('https://aevani.com');

		expect(_publicSitemapRoutes).toEqual([
			'/',
			'/about',
			'/sell',
			'/learn',
			'/courses',
			'/guides',
			'/blog',
			'/faq',
			'/products',
			'/products/hydroponics',
			'/products/aquaponics',
			'/products/silvopasture',
			'/products/agroforestry',
			'/size-guide',
			'/support',
			'/contact',
			'/privacy',
			'/terms',
			'/shipping',
			'/returns',
			'/cookies',
			'/accessibility'
		]);
		expect(xml).toContain('<loc>https://aevani.com/</loc>');
		expect(xml).toContain('<loc>https://aevani.com/contact</loc>');
		expect(xml).toContain('<loc>https://aevani.com/privacy</loc>');
		expect(xml).toContain('<loc>https://aevani.com/terms</loc>');
		expect(xml).toContain('<loc>https://aevani.com/shipping</loc>');
		expect(xml).toContain('<loc>https://aevani.com/returns</loc>');
		expect(xml).toContain('<loc>https://aevani.com/cookies</loc>');
		expect(xml).toContain('<loc>https://aevani.com/accessibility</loc>');
		expect(xml).toContain('<loc>https://aevani.com/learn</loc>');
		expect(xml).toContain('<loc>https://aevani.com/courses</loc>');
		expect(xml).toContain('<loc>https://aevani.com/guides</loc>');
		expect(xml).toContain('<loc>https://aevani.com/products</loc>');
		expect(xml).not.toContain('railway.app');
		expect(xml).not.toContain('url.origin');
		expect(source).not.toContain('url.origin');
		expect(source).not.toContain('PUBLIC_BASE_URL');
		expect(source).not.toContain('RAILWAY_PUBLIC_DOMAIN');
		const contentPaths = _publishedContentPaths();
		expect(contentPaths).toContain('/blog/cooling-can-use-more-water-than-the-crop');
		expect(contentPaths).toContain('/blog/a-flat-eight-percent');
		expect(contentPaths).toContain('/blog/dwc-vs-kratky-vs-nft');
		expect(contentPaths).toContain('/blog/raised-beds-for-heavy-clay-and-hot-summers');
		expect(contentPaths).toContain('/blog/pre-spring-grower-checklist');
		expect(contentPaths).toContain('/blog/cycling-your-first-aquaponics-loop');
		expect(contentPaths).toContain('/blog/fishless-cycling-week-by-week-log');
		expect(contentPaths).toContain('/blog/dont-top-up-a-kratky-tub');
		expect(contentPaths).toContain('/blog/fall-soil-test');
		const fullXml = _renderPublicSitemap('https://aevani.com', [
			..._publicSitemapRoutes,
			...contentPaths
		]);
		expect(fullXml).toContain('<loc>https://aevani.com/blog/dwc-vs-kratky-vs-nft</loc>');
		expect(source).not.toContain('nothing-for-sale-yet');
		expect(fullXml).not.toContain('nothing-for-sale-yet');
		expect(fullXml).toContain('<loc>https://aevani.com/blog/the-fee-that-didnt-move</loc>');
		expect(fullXml).toContain('<loc>https://aevani.com/blog/fall-soil-test</loc>');
		expect(fullXml).toContain('<lastmod>2026-11-23</lastmod>');
		expect(contentPaths).toContain('/blog/the-fee-that-didnt-move');

		for (const indexableRoute of [
			'/contact',
			'/privacy',
			'/terms',
			'/shipping',
			'/returns',
			'/cookies',
			'/accessibility'
		]) {
			expect(isPublicIndexablePath(indexableRoute)).toBe(true);
		}

		for (const excludedRoute of [
			'/cart',
			'/checkout',
			'/login',
			'/register',
			'/search',
			'/warranty',
			'/help',
			'/api/admin/seller-applications'
		]) {
			expect(xml).not.toContain(`<loc>https://aevani.com${excludedRoute}</loc>`);
			expect(isPublicIndexablePath(excludedRoute)).toBe(false);
		}

		const withContent = _renderPublicSitemap('https://aevani.com', [
			..._publicSitemapRoutes,
			'/guides/understanding-soil-health',
			'/blog/hydroponics-for-beginners',
			'/products/hydroponics/tower'
		]);
		expect(withContent).toContain('<loc>https://aevani.com/guides/understanding-soil-health</loc>');
		expect(withContent).toContain('<loc>https://aevani.com/blog/hydroponics-for-beginners</loc>');
		expect(withContent).toContain('<loc>https://aevani.com/products/hydroponics/tower</loc>');

		const published = _renderPublicSitemap('https://aevani.com', _publishedContentPaths());
		expect(published).toContain('<loc>https://aevani.com/guides/hydroponics-intermountain</loc>');
		expect(published).toContain('<loc>https://aevani.com/guides/small-scale-aquaponics</loc>');
		expect(published).toContain('<loc>https://aevani.com/guides/temperate-silvopasture</loc>');
		for (const slug of [
			'hydroponic-ec-ph-nutrients',
			'choosing-hydroponic-system',
			'raised-beds',
			'high-tunnels-hoop-houses',
			'hydroponic-troubleshooting-root-rot',
			'deep-water-culture',
			'kratky-method',
			'container-gardening',
			'greenhouse-ventilation-heat',
			'season-extension-covers-frames',
			'aquaponic-biofilter-cycling',
			'greenhouse-ipm',
			'nutrient-film-technique',
			'aquaponic-system-types',
			'aquaponic-fish-species',
			'drip-dutch-bucket',
			'ebb-and-flow',
			'hydroponic-crop-choice',
			'no-dig-sheet-mulch',
			'source-water-testing',
			'vertical-growing',
			'soilless-seed-starting',
			'hydroponic-nutrient-disorders',
			'hydroponic-media',
			'temperate-food-forest',
			'permaculture-guilds',
			'hugelkultur',
			'indoor-lighting-dli',
			'greenhouse-pollination',
			'winterizing-growing-systems',
			'soilless-food-safety',
			'soil-drip-irrigation',
			'frost-dates-hardiness',
			'rainwater-irrigation-quality',
			'outdoor-bed-ipm'
		]) {
			expect(published).toContain(`<loc>https://aevani.com/guides/${slug}</loc>`);
		}
		expect(published).toContain('<loc>https://aevani.com/guides/understanding-soil-health</loc>');
		expect(published).not.toContain('<loc>https://aevani.com/blog/hydroponics-for-beginners</loc>');
		expect(published).not.toContain(
			'<loc>https://aevani.com/blog/introduction-to-aquaponics</loc>'
		);
		expect(published).not.toContain('<loc>https://aevani.com/blog/what-is-silvopasture</loc>');
		expect(published).not.toContain('monoculture-to-polyculture');
		expect(published).not.toContain('getting-started-companion-planting');
		expect(published).not.toContain('<loc>https://aevani.com/news</loc>');
		for (const hiddenPath of [
			'/blog/monoculture-to-polyculture',
			'/guides/getting-started-companion-planting',
			'/news'
		]) {
			expect(isPublicIndexablePath(hiddenPath)).toBe(false);
		}
		expect(published).not.toContain('aquaponics-stocking-notes');
		expect(published).not.toContain('/white-papers');
		expect(contentPaths).not.toContain('/white-papers');
		expect(contentPaths.some((path) => path.startsWith('/white-papers'))).toBe(false);
		expect(published).toContain(
			'<loc>https://aevani.com/products/aquaponics/tilapia-fingerlings-starter-pack</loc>'
		);
		const productDetailUrls = published.match(
			/<loc>https:\/\/aevani\.com\/products\/[^/<]+\/[^<]+<\/loc>/g
		);
		expect(productDetailUrls).toHaveLength(40);
		expect(published).toContain(
			'<loc>https://aevani.com/blog/cooling-can-use-more-water-than-the-crop</loc>\n\t\t<lastmod>2026-11-10</lastmod>'
		);
		expect(published).toContain(
			'<loc>https://aevani.com/guides/hydroponics-intermountain</loc>\n\t\t<lastmod>2026-11-10</lastmod>'
		);
		expect(published).not.toMatch(/<loc>https:\/\/aevani\.com\/<\/loc>\s*<lastmod>/);
	});

	it('keeps private, administrative, API, and capability paths out of crawling', async () => {
		const { renderRobotsTxt } = await import('$lib/config/site');
		const robots = renderRobotsTxt();

		for (const path of [
			'/account',
			'/admin',
			'/api',
			'/instructor',
			'/learn/my-courses',
			'/aff/',
			'/checkout/success',
			'/reset-password',
			'/verify-email'
		]) {
			expect(robots).toContain(`Disallow: ${path}`);
		}

		expect(robots).not.toContain('Disallow: /products');
		expect(robots).not.toContain('Disallow: /cart');
		for (const path of [
			'/contact',
			'/privacy',
			'/terms',
			'/shipping',
			'/returns',
			'/cookies',
			'/accessibility'
		]) {
			expect(robots).not.toContain(`Disallow: ${path}`);
		}
		expect(robots).toContain('Sitemap: https://aevani.com/sitemap.xml');
		expect(robots).not.toContain('railway.app');
	});
});
