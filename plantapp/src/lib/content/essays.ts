export interface EssaySource {
	label: string;
	href: string;
	/** ISO-8601 date when the source states one. */
	datePublished?: string;
	alsoHref?: string;
	alsoLead?: string;
}

/** A configured related link. The blog template renders these instead of the other field notes. */
export interface EssayLink {
	label: string;
	href: string;
	/** Plain text that follows the anchor, when the item continues past the link. */
	after?: string;
}

export interface CornerstoneEssay {
	slug: string;
	title: string;
	excerpt: string;
	/** Document title when the visible h1 would be clipped in a results snippet. */
	seoTitle?: string;
	/** Document description when it differs from the visible summary. */
	metaDescription?: string;
	publishedAt: string;
	tags: readonly string[];
	sources: readonly EssaySource[];
	/**
	 * When set, the blog template prints this list as the only Related section.
	 * Omitted essays keep the automatic list of the other field notes.
	 */
	related?: readonly EssayLink[];
	/** Safety how-to: carries no seller aside, so it is exempt from the /sell link rule. */
	safetyGuide?: boolean;
	body: string;
}

export const cornerstoneEssays: readonly CornerstoneEssay[] = [
	{
		slug: 'fall-soil-test',
		title: 'A November soil test reads the slow stuff',
		excerpt:
			"A late-fall soil test will not reliably predict next spring's nitrogen. Colorado State's own lab says so. It will read pH, salts, lime, phosphorus, potassium, and organic matter: the slow numbers next year's beds depend on.",
		metaDescription:
			"A November soil test will not reliably predict next spring's nitrogen. Colorado State's lab says so. It will read the slow numbers next year's beds depend on.",
		publishedAt: '2026-11-23T00:00:00.000Z',
		tags: ['Aevani', 'soil', 'soil test', 'Intermountain West'],
		sources: [
			{
				label:
					'Iowa State University Extension and Outreach, Yard and Garden FAQ, “How do I collect a soil sample?” (updated 20 November 2026)',
				href: 'https://yardandgarden.extension.iastate.edu/faq/how-do-i-collect-soil-sample',
				datePublished: '2026-11-20'
			},
			{
				label:
					'CSU Extension, CMG GardenNotes #221, “Soil Tests” (Card, Hammond, Whiting, Wilson, and Reeder; published October 2015, reviewed September 2022)',
				href: 'https://extension.colostate.edu/resource/soil-tests/',
				datePublished: '2015-10'
			},
			{
				label:
					'Colorado State University Soil, Water and Plant Testing Lab, “Interpreting a Soil Test Report” (PDF named September 2026; prepared and reviewed by Dr. Wilma Trujillo, 3 January 2024)',
				href: 'https://agsci.colostate.edu/soiltestinglab/wp-content/uploads/sites/140/2026/10/Soil-Test-Interpretation-September-2026.pdf',
				datePublished: '2024-01-03'
			},
			{
				label:
					'CSU Extension / CMG, “Desirable range of soil properties” table (Dr. Jean Reeder, 6 December 2020); paraphrase only',
				href: 'https://cmg.extension.colostate.edu/wp-content/uploads/sites/59/2021/03/Soil-Results-Table.pdf',
				datePublished: '2020-12-06'
			},
			{
				label: 'Utah State University Analytical Laboratories, “Home Soil Test”',
				href: 'https://www.usu.edu/analytical-laboratories/tests/home-soil-testing'
			},
			{
				label:
					'Washington State University Whatcom County Extension, “Soil Testing for Home Gardeners” (revised March 2021)',
				href: 'https://wpcdn.web.wsu.edu/wp-extension/uploads/sites/2093/2021/03/SoilTestingHomeGardeners.pdf',
				datePublished: '2021-03'
			},
			{
				label:
					'University of Idaho, Bulletin 704, “Soil Sampling,” R. L. Mahler and T. A. Tindall (revised; reprint dated 8-97); revised edition hosted by WSU Extension',
				href: 'https://wpcdn.web.wsu.edu/wp-extension/uploads/sites/2093/2024/03/SoilSampling704.pdf',
				datePublished: '1997-08'
			},
			{
				label:
					'University of Idaho Library archive record for Bulletin 704 (1989 edition, marked archived content)',
				href: 'https://www.lib.uidaho.edu/digital/uiext/items/uiext23464.html',
				datePublished: '1989'
			}
		],
		related: [
			{
				label: 'Soil health: the foundation of a garden',
				href: '/guides/understanding-soil-health'
			},
			{ label: 'Raised beds: width, depth, and soil', href: '/guides/raised-beds' },
			{ label: 'PlantGeo', href: 'https://plantgeo.aevani.com' },
			{ label: 'No-dig beds and sheet mulching', href: '/guides/no-dig-sheet-mulch' },
			{ label: 'Frost dates and hardiness zones', href: '/guides/frost-dates-hardiness' },
			{
				label: 'Winterizing tunnels, irrigation, and pots',
				href: '/guides/winterizing-growing-systems'
			},
			{
				label: 'How to build a raised bed that works in heavy clay and hot summers',
				href: '/blog/raised-beds-for-heavy-clay-and-hot-summers'
			},
			{
				label: 'Before you buy seed packets: a five-step pre-spring checklist',
				href: '/blog/pre-spring-grower-checklist'
			},
			{ label: 'Guides', href: '/guides' }
		],
		body: `The garden is done, the beds are bare, and the ground isn't frozen yet. That is the window.

Most advice to test your soil stops at the verb. The useful part is narrower. A late-fall sample can give a usable baseline for pH, salts, free lime, phosphorus, potassium, and organic matter, in time to plan next year's beds. It is a poor forecast of next spring's nitrogen.

Colorado State University's Soil, Water and Plant Testing Lab says so, in its interpretation guide: sampling in the fall "does not always capture the true amount of nitrogen (N) that will be available at planting in the spring." If the fall and winter are cold and dry, the same guide notes, little mineralization or leaching occurs. Treat the nitrate line as a snapshot.

Iowa State University Extension, in a Yard and Garden FAQ updated 20 November 2026, says soil can be sampled any time the ground is not frozen, and that late summer, fall, or early spring are often best because they leave room to apply recommended amendments before the next growing season. Avoid collecting samples when soils are excessively wet or dry, or right after fertilizer, compost, lime, or manure. CSU Extension's GardenNotes #221 agrees that spring or fall is usually the most convenient.

## Is a test always worth it?

Washington State University's Whatcom County Extension puts the honest limit in one sentence: in smaller growing spaces, usually those of a home gardener, the cost of a soil test can be much more than the cost of all the soil amendments needed for at least one growing season. A test still pays off for a new garden baseline, a long history of fertilizing when you want to know if you can cut back, a big investment in new plantings, or symptoms of deficiency or toxicity.

## How to pull the sample

Bulletin 704 is blunt: poor sampling procedures account for more than 90 percent of all errors in fertilizer recommendations based on soil tests. "Soil test results are only as good as the soil sample." Do not send the lab a scoop from the old manure pile. Iowa State says to avoid recently amended spots. WSU Whatcom adds unusual areas such as wetlands. GardenNotes says to sample the garden separately from the lawn, and differently treated beds separately from each other.

The depths and counts are close, but they are not one number, so they stay with their sources:

- Garden beds: about 6 to 8 inches (Iowa State and GardenNotes). Lawns: 0 through 2 to 3 inches (GardenNotes). Standard topsoil: 6 to 12 inches; turf: 6 inches (USU Analytical Laboratories).
- Subsamples: five or more from a small area, and ten to fifteen for larger ones (GardenNotes); 10 to 15 (Iowa State); 10 to 20 (WSU Whatcom). Mix them in a clean plastic bucket.
- Volume: about a pint (Iowa State); about two cups (CSU and USU). Follow your lab's instructions, and do not oven-dry the sample.

## What the report is good for

GardenNotes says a test gives a gardener a useful baseline on soil salts, phosphorus, potassium, pH, and free lime, or a buffer index if the soil is acid. Nitrogen results can have limited use for the home gardener, because that level constantly changes.

Most plants grow well within a pH of 6.0 to 7.5, the CSU lab guide says. In soils with free lime, GardenNotes says sulfur will not effectively lower the pH. Choose plants for the pH you have. Plant tolerance to soluble salts also varies widely, the CSU lab says, so read the salt line against what you actually grow.

Organic matter is usually low in Colorado, typically below 3 percent, according to the lab guide. A CSU Extension / Colorado Master Gardener table of desirable soil properties treats below 3 percent as low, and says compost helps most plants. For vegetables, fruits, and annual flowers, 3 to 4 percent is adequate and 4.1 to 6 percent is preferred. For annual beds, add no more than 1 inch of manure or manure compost, or 2 inches of plant-based compost, a year, worked into the top 6 to 8 inches, until a moderate level is reached. Then stop routine annual compost at about 5 percent, because over-amending may add excess salts, and switch to mulch and cover crops. Many native and xeric plants prefer organic matter under 3 percent.

GardenNotes is plain: "The recommendations resulting from a soil test need to be made by the laboratory doing the work." Pick a lab that processes the alkaline calcareous soils of the mountain west, and use the same lab next time. WSU Whatcom agrees, because labs differ on methods, phosphorus among them. Skip the drugstore kit: GardenNotes says home kits may have questionable accuracy on the alkaline soils of the West.

In Colorado's neutral and alkaline soils, GardenNotes says to re-test about every one to three years, or sooner if you change the crop or add larger quantities of manure, biosolids, or compost that may be high in salts. WSU Whatcom, for a new vegetable garden, wants a baseline and, if fertility is high or adequate, another analysis three to four years later.

## If the ground is already frozen

If the beds are already frozen or under snow, wait. Sample in early spring once they thaw and are not soggy. Bulletin 704 notes that frozen soil will not change the results, though it is hard to collect, and says not to sample snow-covered fields. The CSU lab guide prefers an annual spring sample when the goal is to estimate nutrients for the coming season, taken at the same time each year so you can see trends. Keep the report with the map of the beds. The [frost dates and hardiness guide](/guides/frost-dates-hardiness) is the place to check whether the ground is likely to stay closed, and the [pre-spring grower checklist](/blog/pre-spring-grower-checklist) is a natural next read when the beds thaw.`
	},
	{
		slug: 'cooling-can-use-more-water-than-the-crop',
		title: 'In a dry climate, cooling can use more water than the plants',
		seoTitle: 'Cooling can use more water than the crop — Aevani',
		excerpt:
			'If you size a greenhouse water tank strictly for what tomatoes drink, August heat will empty it early. In a Tucson trial, evaporative cooling took nearly twice as much water as irrigation.',
		metaDescription:
			'In a Tucson hydroponic tomato greenhouse, pad-and-fan cooling used more water than irrigation. Here is how to budget water, shade, venting, and water quality in dry climates.',
		publishedAt: '2026-11-10T00:00:00.000Z',
		tags: ['Aevani', 'hydroponics', 'water', 'Intermountain West'],
		sources: [
			{
				label:
					'Sabeh, N.C., Giacomelli, G.A., and Kubota, C., “Water use in a greenhouse in a semi-arid climate,” Transactions of the ASABE 54(3): 1069–1077, 2011.',
				href: 'https://experts.arizona.edu/en/publications/water-use-in-a-greenhouse-in-a-semi-arid-climate/',
				datePublished: '2011',
				alsoHref: 'https://ceac.arizona.edu/resources/publications',
				alsoLead: ' — also listed at '
			},
			{
				label:
					'University of Arizona Controlled Environment Agriculture Center, Chapter 10, “Fertigation Systems and Nutrient Solutions.”',
				href: 'https://ceac.arizona.edu/sites/default/files/Ch10.pdf'
			},
			{
				label:
					'USDA Agricultural Research Service, “USDA Unveils Updated Plant Hardiness Zone Map,” 15 November 2023.',
				href: 'https://www.ars.usda.gov/news-events/news/research-news/2023/usda-unveils-updated-plant-hardiness-zone-map',
				datePublished: '2023-11-15'
			},
			{
				label: 'USDA Plant Hardiness Zone Map, and “How to Use the Maps.”',
				href: 'https://planthardiness.ars.usda.gov/',
				alsoHref: 'https://planthardiness.ars.usda.gov/pages/how-to-use-the-maps',
				alsoLead: ' · '
			},
			{
				label:
					'PRISM Group at Oregon State University, official 2023 USDA Plant Hardiness Zone Map ZIP Code Listings (CONUS).',
				href: 'https://prism.oregonstate.edu/phzm/',
				datePublished: '2023',
				alsoHref: 'https://prism.oregonstate.edu/phzm/data/2023/phzm_us_zipcode_2023.csv',
				alsoLead: ' · '
			},
			{
				label:
					'Black, Brent, and Dan Drost, “Temperature Management in High Tunnels,” Utah State University Extension, April 2010.',
				href: 'https://extension.usu.edu/smallfarms/files/Greenhouses_Temp.Mgmt.pdf',
				datePublished: '2010-04'
			}
		],
		body: `If you plan a greenhouse around what the crop drinks, cooling water can be the bigger draw in a dry climate. In one Tucson trial it was.

In a Tucson, Arizona trial inside a single-span polyethylene greenhouse growing hydroponic tomatoes from March to October 2006, Sabeh, Giacomelli, and Kubota measured two separate water budgets side by side in *Transactions of the ASABE* (2011). Across those eight months, the plants themselves took 780 L/m² of irrigation water. The pad-and-fan evaporative cooling system took 1,450 L/m²—nearly double the crop's own consumption.

Daily demand tells the same story up close. Plant irrigation climbed from 4.3 L/m²/day during establishment to 7.2 L/m²/day at maturity, while evaporative cooling peaked at 11 L/m²/day on the hottest, driest afternoons. Measured by yield per drop, irrigation alone delivered 30 kg of yield per cubic metre, cooling alone came out to 16 kg/m³, and combining both dropped total water-use efficiency to 11 kg/m³. University of Arizona CEAC fertigation notes (Chapter 10) reinforce that pattern in regions receiving less than 500 mm of annual rainfall: a greenhouse hydroponic tomato crop takes roughly 4 liters per plant per day (about 10 liters/m²/day at 2.5 plants/m²), and running evaporative cooling in desert summers can easily double total water demand.

A semi-arid trial in Tucson is not an exact stand-in for every backyard or Intermountain bench, yet three practical habits translate directly wherever summers run hot and dry:

- **Size reservoirs and rainwater totes for cooling water, not just root uptake.** Pair cooling math with shade cloth and high ridge venting covered in our [greenhouse ventilation and heat guide](/guides/greenhouse-ventilation-heat).
- **Read your hardiness map for winter lows, not spring tunnels.** On the 2023 USDA Plant Hardiness Zone Map (1991–2020 30-year averages), central Boise sits in zone 7a (0 to 5°F) and nearby foothills sit in zone 6b (−5 to 0°F). That guides overwintering perennials, not early spring hoop-house venting—unvented tunnels already overheat on bright March afternoons, as Utah State University Extension documents.
- **Test raw water before mixing fertilizer recipes.** CEAC emphasizes checking source-water pH, electrical conductivity (EC), and dissolved salts up front so evaporation does not steadily concentrate carbonates inside recirculating reservoirs.

When you set up a closed hydroponic shed or seasonal hoop house in a dry climate, total water—including cooling water—alongside airflow, light, and raw-water quality are the constraints that make or break a season. Read the full regional walkthrough in [hydroponics in the Intermountain West](/guides/hydroponics-intermountain), or map sun and water across your site on [PlantGeo](https://plantgeo.aevani.com/). The [hydroponics catalogue](/products/hydroponics) is a preview, and nothing is for sale yet. If you make cooling valves, shade hardware, or hydroponic kits, [applications to sell](/sell) are open.`
	},
	{
		slug: 'a-flat-eight-percent',
		title: 'The seller fee is a flat 8%',
		excerpt:
			'Independent seed houses, nurseries, and growing-tool makers are asked to pay one flat 8% commission on the item price of completed Aevani sales, with card processing included and no listing, monthly, or ad fees. Checkout is not open yet.',
		metaDescription:
			'Aevani plans a flat 8% commission on the item price of each completed sale, with card processing included and no listing, monthly, or ad fees. Checkout is not open yet.',
		publishedAt: '2026-11-09T00:00:00.000Z',
		tags: ['Aevani', 'seller fees', 'marketplace'],
		sources: [
			{ label: 'Sell on Aevani', href: 'https://aevani.com/sell' },
			{ label: 'Aevani growing guides', href: 'https://aevani.com/guides' },
			{ label: 'PlantGeo site planner', href: 'https://plantgeo.aevani.com' }
		],
		body: `Aevani is not open for sales yet. Checkout and seller payouts are not live, and nothing on the site is for sale. Seller applications are open, and these are the terms sellers are being asked to accept.

The fee is one number, plus a short list of what is not stacked on top of it:

- **8% flat commission on completed sales**, charged on the item price only
- **Card processing included** (absorbed by Aevani, not added at settlement)
- **$0 listing fees**
- **$0 monthly subscription fees**
- **$0 ad fees**

Shipping is not part of the fee. Whatever a seller charges for shipping passes to the seller in full. For example, a $50 heirloom seed box would carry a fee of $4.00, and a $180 broadfork a fee of $14.40, before any refunds. Refunds, reversals, and chargebacks reduce a payout, and the seller is responsible for them.

## Why sellers own shipping, returns, and warranties

Growing supplies do not behave like phone cases. Bare-root perennials, live starts, bulk compost amendments, heirloom seed packets, and welded Dutch-bucket frames each have different weight breaks, temperature sensitivity, and return realities. Rather than forcing specialty growers into a one-size-fits-all site template, each seller will publish their own shipping windows, carrier terms, return policies, and hardware warranties on their listings so buyers know what to expect before checkout.

## Built beside PlantGeo

While growers read free [field guides](/guides) and sketch beds, greenhouses, and windbreaks on [PlantGeo](https://plantgeo.aevani.com/), independent sellers remain the center of Aevani. Whether you breed regional seeds, forge hand tools, assemble solar drip kits, or fabricate aquaponic and hydroponic hardware, our [seller application](/sell) takes just a few minutes. Tell us what you grow or build, and we follow up directly by email.`
	},
	{
		slug: 'the-fee-that-didnt-move',
		title: 'What a small grower pays to sell online: Etsy, eBay, and Aevani',
		seoTitle: 'Etsy, eBay, and Aevani fees on one seed order — Aevani',
		excerpt:
			"On a $40 seed order, $35 of items plus $5 shipping, Etsy and eBay fees add up from several lines. Here is the arithmetic, including Aevani's planned flat 8% on item price.",
		metaDescription:
			"What a $40 seed order costs a small seller on Etsy, eBay, and Aevani, from each platform's published fees. Aevani's 8% applies to item price only; checkout is not open yet.",
		publishedAt: '2026-11-10T00:00:00.000Z',
		tags: ['Aevani', 'seller fees', 'marketplace'],
		sources: [
			{
				label: 'Etsy Help: What are the Fees and Taxes for Selling on Etsy',
				href: 'https://help.etsy.com/hc/en-us/articles/115014483627-What-are-the-Fees-and-Taxes-for-Selling-on-Etsy'
			},
			{
				label: 'Etsy Help: What are Payment Processing Fees for Selling on Etsy',
				href: 'https://help.etsy.com/hc/en-us/articles/115015628847-What-are-Payment-Processing-Fees-for-Selling-on-Etsy'
			},
			{
				label: 'eBay Seller Center: seller fees',
				href: 'https://www.ebay.com/sellercenter/selling/start-selling-on-ebay/seller-fees'
			},
			{ label: 'Sell on Aevani', href: 'https://aevani.com/sell' }
		],
		related: [
			{
				label: 'The seller fee is a flat 8%',
				href: '/blog/a-flat-eight-percent',
				after: ' — the published Aevani rate, in one place.'
			},
			{
				label: 'In a dry climate, cooling can use more water than the plants',
				href: '/blog/cooling-can-use-more-water-than-the-crop'
			},
			{ label: 'Sell on Aevani', href: '/sell' }
		],
		body: `Take an order of seed packets: $35 of items plus $5 shipping, $40 in all, no sales tax, from a U.S. seller with a U.S. bank account. That is a small, ordinary sale. What the seller keeps is not the headline rate. It is the total of every line that prints on the statement.

The figures below come from each platform's own fee pages, read on 10 November 2026. Fees change, so check the current page before you rely on them.

## What Etsy charges

Etsy's help page on fees and taxes lists a $0.20 listing fee, paid "regardless of resulting sales." A listing expires after four months, and auto-renew is another $0.20. The transaction fee is 6.5% of the total order amount, including shipping and gift wrap. Offsite Ads, if the order came from one, are 15% of the order total when the shop made under $10,000 on Etsy in the past 365 days, or 12% at or above that, and never more than $100 per order.

Payment processing, for a U.S. seller, is 3% + $0.25 USD, taken from the total sale price including shipping and any sales tax, and charged in addition to the 6.5% transaction fee, according to Etsy's processing-fees help page. A one-time, non-refundable shop set-up fee also applies, and Etsy says the cost varies by location.

## What eBay charges, without a Store subscription

eBay's Seller Center fees page says it is free to list for most casual sellers, then $0.35 per listing after 250 in a month. In most categories the final value fee is 13.6% of the total sale, which includes the item, shipping, sales tax, and other fees, up to $7,500, plus $0.30 per order at $10 or less, or $0.40 above. Promoted Listings and optional listing upgrades cost extra.

## One $40 order, four outcomes

The table below is our arithmetic from each platform's published fees, rounded to the cent, for $35 of items plus $5 shipping. It is not a platform statement, and it is not a savings guarantee. "Seller keeps" is before shipping labels, refunds, chargebacks, and ads you pay for.

| Platform | What gets charged | Fees | Seller keeps |
|---|---|---|---|
| Etsy, no Offsite Ad | $0.20 listing + 6.5% ($2.60) + 3% + $0.25 ($1.45) | $4.25 (10.6%) | $35.75 |
| Etsy, order came from an Offsite Ad (shop under $10k) | the above + 15% ($6.00) | $10.25 (25.6%) | $29.75 |
| eBay, most categories | 13.6% ($5.44) + $0.40 | $5.84 (14.6%) | $34.16 |
| Aevani (planned) | 8% of the $35 item price ($2.80), processing included; the $5 shipping passes to the seller | $2.80 (7.0%) | $37.20 |

A few limits belong next to those numbers. The Etsy listing fee is per listing, not per order, so a multi-item listing that sells many times spreads the $0.20 out, but each extra quantity sold is another $0.20. Sales tax raises the base for Etsy processing and for the eBay fee. Shipping labels and ads are extra everywhere.

Aevani's fee is different in kind. It is a flat 8% of the item price only. Shipping is not part of the fee, and it passes to the seller in full. Card processing is included and absorbed by Aevani, with no listing, monthly, or ad fees. Refunds, reversals, and chargebacks reduce the seller's payout, and under the seller agreement the seller is responsible for them, including any associated payment-processor fees. Checkout and seller payouts are not open yet, so read the Aevani row as the planned terms, not as a record of payouts.

Etsy and eBay bring a buyer audience that Aevani does not have yet. That is the honest trade, and it is the part of the comparison that a headline rate will not tell you.

This is not a claim that Etsy or eBay are a bad deal. They are large markets with real buyers. The useful critique is of a fee bill with many lines, not of the companies. It is also not a pitch to buyers. If you grow or make tools that belong here, [applications to sell](https://aevani.com/sell) are open.`
	},
	{
		slug: 'dwc-vs-kratky-vs-nft',
		title: 'DWC vs. Kratky vs. NFT: Which First Hydroponic Setup Fits Your Kitchen or Spare Room?',
		seoTitle: 'DWC vs. Kratky vs. NFT for a first setup — Aevani',
		excerpt:
			'Compare passive Kratky tubs, bubbling Deep Water Culture, and Nutrient Film channels side by side so you pick the right hardware the first time.',
		metaDescription:
			'Hands-on comparison of Kratky, Deep Water Culture (DWC), and Nutrient Film Technique (NFT) hydroponics for home growers—oxygen, summer heat, crop choice, and gear.',
		publishedAt: '2026-10-18T00:00:00.000Z',
		tags: ['hydroponics', 'Kratky', 'DWC', 'NFT', 'buyer guides'],
		sources: [
			{
				label:
					'Kratky, B.A. — A Suspended Net-Pot, Non-Circulating Hydroponic Method for Growing Commercial Crops and Leafy Vegetables (UH-CTAHR VC-1)',
				href: 'https://www3.ctahr.hawaii.edu/oc/freepubs/pdf/VC-1.pdf',
				datePublished: '2010-09'
			},
			{
				label:
					'Sharma et al. — Hydroponic Lettuce Production in Controlled Environments (University of Kentucky CCD-CP-63)',
				href: 'https://ccd.uky.edu/sites/default/files/2026-02/ccd-cp-63_hydrolettuce-updated_accessible.pdf'
			},
			{
				label: 'Cornell University CEA Program — Hydroponic Lettuce Handbook',
				href: 'https://cpb-us-e1.wpmucdn.com/blogs.cornell.edu/dist/8/8824/files/2019/06/Cornell-CEA-Lettuce-Handbook-.pdf'
			}
		],
		body: `Walk into any spare-room grow or sunlit kitchen counter and you will usually find one of two scenes: thriving leaf lettuce that cost next to nothing to raise, or a cloudy plastic tote full of brown, slimy tomato roots. Almost every beginner setback in indoor hydro comes down to buying a setup engineered for 35-day lettuce and asking it to carry a thirsty, heavy-rooting fruiting plant for four months.

Here is how the three classic starter systems actually behave once you put water, fertilizer, and roots in them.

## 1. Kratky (passive, zero electricity): unbeatable for quick greens, picky about refills

In B.A. Kratky's non-circulating method at the University of Hawaiʻi (CTAHR VC-1), you fill a light-tight tub once, seat net pots so seedling roots barely kiss the solution, and leave it undisturbed. As lettuce drinks, the water level falls naturally—leaving upper roots suspended in damp air where they pull in oxygen without an aquarium pump.

Where beginners trip: topping the tub back to the brim mid-crop drowns those specialized air roots and triggers rot, and setting passive tubs outdoors lets rain overflow the reservoir. For quick leafy greens in a cool room, it is the simplest, quietest entry point. Check our full [Kratky method guide](/guides/kratky-method) before drilling tote lids.

## 2. Deep Water Culture (DWC): one aquarium air pump solves most headaches

Deep Water Culture uses the same light-blocking tub and net pots as Kratky, but adds a reliable air pump and fine-bubble air stone on the bottom. Continuous bubbles keep dissolved oxygen circulating straight through the water column—even when you top up nutrients or when summer spare rooms hit the mid-70s and warm water holds less oxygen.

If you want steady butterhead lettuce harvests, perennial culinary herbs, or even a compact fruiting pepper indoors, aerated DWC keeps oxygen moving, which stagnant water cannot. See dissolved-oxygen floors in our [Deep Water Culture guide](/guides/deep-water-culture).

## 3. Nutrient Film Technique (NFT): sleek channels, thin margin for power hiccups

White PVC gullies look clean along a bright wall because roots sit inside a shallow trickle of recirculating solution while the top of the root mat breathes moist channel air. For orderly rows of salad greens and herbs, harvesting and sanitizing channels between cycles is quick. The catch is power: the film only works while the pump runs, so plan for outages and a backup pump.

Compare capacities in [choosing a hydroponic system](/guides/choosing-hydroponic-system) and our [NFT guide](/guides/nutrient-film-technique).

## Match the bench to your room and crops

- **Zero outlets, cool room, quick greens:** Go passive Kratky with light-tight lids and clean net cups.
- **One outlet, herbs, big lettuce heads, or warm rooms:** Run bubbling DWC with a dependable air pump and calibrated EC/pH meter.
- **Row after row of greens with backup power habits:** Step into NFT channels—or use drip Dutch buckets for tomatoes and cucumbers.

Lay out water and power access in [PlantGeo](https://plantgeo.aevani.com/). The [hydroponics catalogue](/products/hydroponics) is a preview, and nothing is for sale yet. If you build light-tight tubs, custom manifolds, or dosing kits, [applications to sell](/sell) are open.`
	},
	{
		slug: 'raised-beds-for-heavy-clay-and-hot-summers',
		title: 'How to Build a Raised Bed That Works in Heavy Clay and Hot Summers',
		seoTitle: 'Raised beds for heavy clay and hot summers — Aevani',
		excerpt:
			'Skip five-foot-wide boxes you cannot reach across. Practical bed widths, drainage depths over clay, and drip irrigation rules for backyard plots.',
		metaDescription:
			'Size backyard raised beds cleanly for reach, drainage over heavy clay, and low-evaporation drip lines using USU, UF/IFAS, and Cornell extension benchmarks.',
		publishedAt: '2026-10-25T00:00:00.000Z',
		tags: ['raised beds', 'soil & compost', 'irrigation', 'buyer guides'],
		sources: [
			{
				label:
					'Heflebower, Wagner, Gunnell, and Condrat — Raised Bed Gardening (Utah State University Extension)',
				href: 'https://extension.usu.edu/yardandgarden/research/raised-bed-gardening',
				datePublished: '2012-02'
			},
			{
				label: 'UF/IFAS Gardening Solutions — Building Raised Beds',
				href: 'https://gardeningsolutions.ifas.ufl.edu/design/types-of-gardens/building-raised-beds/'
			},
			{
				label:
					'Schaible, Kopp, and Hoover — Irrigation System Maintenance (Utah State University Extension)',
				href: 'https://extension.usu.edu/yardandgarden/research/irrigation-system-maintenance/',
				datePublished: '2021-07'
			},
			{
				label:
					'Cornell Cooperative Extension St. Lawrence County — How to Build a Raised Garden Bed',
				href: 'https://stlawrence.cce.cornell.edu/resources/how-to-build-a-raised-garden-bed'
			}
		],
		body: `A common raised-bed mistake is made at the lumber rack: a five-foot-wide box in the middle of the lawn is too wide to reach across, so you end up kneeling on the soil you built the bed to keep loose.

Two straightforward sizing habits—shared across Utah State, Cornell, and Florida extension guides—protect your back and your soil.

## Keep width to 3 or 4 feet

Utah State and UF/IFAS both cap practical width at about 4 feet, which is arm reach: if you can work from both long sides, **4 feet wide** is the practical ceiling (or **3 feet** if one edge sits against a fence or house wall). Leave **18 to 24 inches** between beds to kneel cleanly, or widen main paths to **3 to 4 feet** wherever you want a loaded wheelbarrow to clear the corners.

## Pick depth around your native soil below

- **6 to 8 inches** handles shallow greens, radishes, bush beans, and culinary herbs nicely when native soil underneath drains steadily.
- **10 to 12+ inches** pays off fast when setting frames straight on packed yard clay, coarse gravel, or tree-root turf where spring melt water stands after storms.
- Remember the summer trade-off: raised boxes drain well and warm sooner in March, which also means they dry out noticeably faster during 95°F July afternoons than in-ground rows.

For soil blends, no-dig cardboard layering over turf, and timber safety notes, read our guides on [raised bed width, depth, and soil](/guides/raised-beds) and [no-dig sheet mulching](/guides/no-dig-sheet-mulch).

## Trade overhead sprinklers for drip under mulch

Waving a hose nozzle at dusk feels relaxing until gusty heat steals half the spray before it cools a root and wet foliage invites mildew overnight. Running simple 1/4-inch emitter line or drip tape along plant rows—tucked beneath 2 inches of clean straw, shredded leaves, or coarse compost—keeps root zones evenly damp without watering path weeds. Adding an inline filter screen and flushing line ends once or twice a season stops hard-water scale from plugging emitters mid-August, as USU Extension's irrigation maintenance bulletin underscores. See full emitter spacing notes in our [soil drip irrigation guide](/guides/soil-drip-irrigation).

## Sketch sun, slope, and hose reach before buying lumber

Walk your yard's summer sun arc and hose layout first on [PlantGeo's interactive 3D map](https://plantgeo.aevani.com/plan/sample-ada-county) so shade from garages or trees doesn't surprise you in May. The [starter kits](/products?category=kits-collections) and [seeds and supplies](/products?category=seeds-supplies) catalogue is a preview, and nothing is for sale yet. If your workshop or nursery builds bed brackets, regional compost blends, or irrigation manifolds, [applications to sell](/sell) are open.`
	},
	{
		slug: 'pre-spring-grower-checklist',
		title: 'Before You Buy Seed Packets: A Five-Step Pre-Spring Checklist',
		seoTitle: 'A five-step pre-spring grower checklist — Aevani',
		excerpt:
			'Stop leggy windowsill seedlings, cooked March trays, and pH drift before planting season hits with five practical checks.',
		metaDescription:
			'Pre-spring grower checklist: test source-water alkalinity, size LED grow lights by DLI, vent sunny hoop houses early, check frost calendars, and source independent gear.',
		publishedAt: '2026-11-02T00:00:00.000Z',
		tags: ['seed starting', 'lighting', 'water', 'season extension'],
		sources: [
			{
				label:
					'Torres and Lopez — Measuring Daily Light Integral in a Greenhouse (Purdue Extension HO-238-W)',
				href: 'https://www.extension.purdue.edu/extmedia/HO/HO-238-W.pdf'
			},
			{
				label:
					'Singh and Dunn — Electrical Conductivity and pH Guide for Hydroponics (Oklahoma State Extension HLA-6722)',
				href: 'https://pods.okstate.edu/fact-sheets/HLA-6722pod.pdf'
			},
			{
				label: 'USDA Agricultural Research Service — 2023 Plant Hardiness Zone Map',
				href: 'https://planthardiness.ars.usda.gov/'
			},
			{
				label: 'Utah State University Extension — Utah Vegetable Planting Date Calculator',
				href: 'https://extension.usu.edu/yardandgarden/utah-planting-date-calculator'
			},
			{
				label:
					'Black, Brent, and Dan Drost, “Temperature Management in High Tunnels,” Utah State University Extension, April 2010.',
				href: 'https://extension.usu.edu/smallfarms/files/Greenhouses_Temp.Mgmt.pdf',
				datePublished: '2010-04'
			},
			{
				label:
					'Ford, Thomas; Lynn Kime; Jayson K. Harper; and Stephen Bogash, “High Tunnel Production,” Penn State Extension, updated 13 March 2023.',
				href: 'https://extension.psu.edu/high-tunnel-production',
				datePublished: '2023-03-13'
			}
		],
		body: `January seed catalogs land right when winter cabin fever peaks, which is why so many indoor trays wind up pale, four inches tall, and leaning desperately toward a chilly kitchen pane by February. Before tearing open fresh packets—or ordering an oversized lighting kit—run five quick checks across your water, lights, and shelters.

## 1. Check your tap or well water before buying fertilizer bottles

Hard well water and alkaline city supplies silently push liquid nutrients out of range. Oklahoma State Extension (HLA-6722) warns that elevated starting EC or high carbonate alkalinity forces pH upward day after day, locking iron and phosphorus away from seedling roots even when bottle ratios look spotless on paper. One quick baseline test (detailed in our [source-water testing guide](/guides/source-water-testing)) tells you whether straight tap water is fine, needs mild acid adjustment, or mixes best with captured rainwater.

## 2. Ignore inflated "watt-equivalent" stickers—size lights for DLI

Box labels shout 1000W equivalents that measure little useful leaf light. Purdue Extension (HO-238-W) frames indoor output cleanly via **Daily Light Integral (DLI)**—the total stream of photosynthetic photons landing on foliage over your timer's run hours. A crisp, cool-running LED bar mounted a few inches cleanly above trays—guided by our [indoor lighting and DLI guide](/guides/indoor-lighting-dli) and [soilless seed-starting guide](/guides/soilless-seed-starting)—grows sturdy seedlings instead of stretched stems reaching for a distant ceiling bulb.

## 3. Respect how fast a closed hoop house overheats on a sunny early-March day

It surprises backyard growers and small market gardens every spring: a closed hoop house can turn into a heat trap on a calm, bright March day. Utah State University Extension reports that temperatures exceeded 120°F on a sunny early-March day in a Northern Utah high tunnel without proper ventilation. Review simple venting habits and side-curtain timing in our [high tunnels and hoop houses guide](/guides/high-tunnels-hoop-houses) and [season-extension covers guide](/guides/season-extension-covers-frames) before leaving flats zipped up while you go to work.

## 4. Never mistake a USDA Hardiness Zone for a spring planting calendar

The 2023 USDA Plant Hardiness Zone Map averages 30 years of lowest *winter* nights—indispensable when picking perennial fruit trees, berry canes, and garlic, not for deciding when May warm-season transplants survive outdoors. Always pair your zone with local spring frost calculators (such as USU Extension's planting date tool) highlighted in our [frost dates and hardiness guide](/guides/frost-dates-hardiness).

## 5. Map your site early and source from independent makers

Sketch winter shadows, terrace slopes, and spigot reach on [PlantGeo](https://plantgeo.aevani.com/) before ordering beds or bulk flats. Aevani's [growing categories](/products) are a catalogue preview, and nothing is for sale yet. If your seed house, nursery, or fab shop sells regional seeds, heat mats, or irrigation hardware, [applications to sell](/sell) are open.`
	},
	{
		slug: 'cycling-your-first-aquaponics-loop',
		title:
			'The Patient First Month of Backyard Aquaponics: Cycling Your Biofilter Without Losing Fish',
		seoTitle: 'Cycling your first aquaponics biofilter — Aevani',
		excerpt:
			'Why adding fish on day one wrecks new aquaponics loops, and how a fishless cycle, normally 3 to 5 weeks, builds the biofilter bacteria that keep fish alive.',
		metaDescription:
			'Cycle an aquaponics biofilter before adding fish. FAO Technical Paper 589: normally 3 to 5 weeks, longer in cool water.',
		publishedAt: '2026-11-09T00:00:00.000Z',
		tags: ['aquaponics', 'water', 'biofilter', 'beginner guides'],
		sources: [
			{
				label:
					'Somerville, Cohen, Pantanella, Stankus, and Lovatelli — Small-Scale Aquaponic Food Production (FAO Fisheries Technical Paper No. 589)',
				href: 'https://www.fao.org/4/i4021e/i4021e.pdf'
			},
			{
				label:
					'University of Arizona Cooperative Extension — Aquaponics Basics: How Fish, Plants, and Microbes Work Together',
				href: 'https://www.extension.arizona.edu/publication/aquaponics-basics-how-fish-plants-and-microbes-work-together'
			},
			{
				label: 'DeLong and Losordo — How to Start a Biofilter (SRAC Publication No. 4502)',
				href: 'https://srac.msstate.edu/pdfs/Fact%20Sheets/4502%20How%20to%20Start%20a%20Biofilter.pdf',
				datePublished: '2012-02'
			}
		],
		body: `A common first-time aquaponics mistake is adding fish to a new system on day one. The bacteria that make the water safe for them have not moved into the grow bed yet, so the fish sit in their own spiking ammonia and nitrite.

## Fish don't feed greens directly—nitrifying bacteria bridge the loop

Every aquaponic setup is a three-partner team: fish, beneficial microbes, and plants. Fish gills and waste release toxic ammonia (**NH₃ / NH₄⁺**). Inside wet gravel, expanded clay, or biofilter media, ammonia-oxidizing bacteria convert ammonia into **nitrite** (still harmful to fish), and nitrite-oxidizing bacteria convert nitrite into **nitrate**—the safe nitrogen greens absorb smoothly.

According to the FAO's *Small-Scale Aquaponic Food Production* manual (Technical Paper No. 589), establishing an active biofilm dense enough to clear daily fish waste normally takes **3 to 5 weeks**. In good conditions the manual puts a complete cycle at about 25 to 40 days, and up to two months if the water is cool. Dropping fish into brand-new water on day one forces livestock to swim inside their own spiking ammonia and nitrite before bacteria exist to process it.

## How a calm fishless cycle runs

Instead of risking live fish to feed new biofilter media, circulate aerated water and dose small measured amounts of pure, unscented ammonia while checking water every 2 to 3 days with a standard freshwater test kit (FAO's rhythm; the [week-by-week log](/blog/fishless-cycling-week-by-week-log) has a sheet for it):

- **Weeks 1–2:** Dose to 1–2 mg/L ammonia (FAO's aquaponic target; SRAC 4502's 3–5 mg/L is a recirculating-aquaculture start-up dose), run steady aeration, and keep water temperatures comfortable (cold garage or winter air slows bacterial growth noticeably).
- **Weeks 2–4:** Watch as ammonia falls while **nitrite** spikes vivid purple—proof colony one has settled onto your media.
- **Weeks 4–5, or later in cool water:** Wait until a fresh test dose converts all the way down to **zero ammonia and zero nitrite** within 24 hours, showing measurable **nitrate** instead. That aquarium-style finish is stricter on ammonia than FAO's written rule, which the [week-by-week log](/blog/fishless-cycling-week-by-week-log) follows: nitrate steadily rising, nitrite 0 and ammonia below 1 mg/L. Either way, introduce hardy fish slowly.

Use pure ammonia with no detergents, colorants or other additives (FAO). Follow the product label's handling instructions.

## Before you buy fish

Keeping and raising fish can require a permit, and some species are restricted in some places. Check with your local or state fish and wildlife authority before you stock. Aevani does not sell or ship live animals.

See detailed cycling tables and startup ratios in our [aquaponic biofilter cycling guide](/guides/aquaponic-biofilter-cycling) and [small-scale aquaponics overview](/guides/small-scale-aquaponics).

## Hold the pH truce and never skimp on aeration

Aquaponics always balances three distinct preferences: fish stay comfortable near pH 6.5–8.5, nitrifiers prefer slightly above 7.0 and slow sharply below 6.0, and greens absorb micronutrients best around 6.0–6.5. Aiming right down the middle at **pH 6–7** keeps every partner productive without frantic swings, alongside continuous bubbling aeration (FAO targets **4–8 mg/L** dissolved oxygen). Respect stocking limits too—FAO's conservative small-scale ceiling sits around **20 kg of fish per 1,000 liters** of system volume paired with balanced grow beds.

Compare media beds, floating rafts, and NFT channels in [aquaponic system types](/guides/aquaponic-system-types) and match species to real seasonal water temperatures in [aquaponic fish species](/guides/aquaponic-fish-species) and map greenhouse or shed utility zones on [PlantGeo](https://plantgeo.aevani.com/). The [aquaponics catalogue](/products/aquaponics) is a preview, and nothing is for sale yet. If you fabricate bell siphons, media frames, or solids filters, [applications to sell](/sell) are open.`
	},
	{
		slug: 'fishless-cycling-week-by-week-log',
		title: 'Fishless cycling, week by week: a printable log',
		excerpt:
			'If you have cycled an aquarium, you know the order. This page gives the aquaponic timeline from FAO, a rule for each reading, and a log to print.',
		metaDescription:
			"Print a fishless cycling log for an aquaponic loop: FAO's 3 to 5 week timeline, the 1 to 2 mg/L ammonia target, and the readings that clear plants and fish.",
		publishedAt: '2026-11-29T00:00:00.000Z',
		tags: ['aquaponics', 'water', 'biofilter', 'printable'],
		safetyGuide: true,
		sources: [
			{
				label:
					'Somerville, Cohen, Pantanella, Stankus, and Lovatelli — Small-Scale Aquaponic Food Production (FAO Fisheries Technical Paper No. 589), chapters 2, 3, 5 and 8 (including sections 3.4.3, 5.4 and 8.4)',
				href: 'https://www.fao.org/4/i4021e/i4021e.pdf',
				datePublished: '2014'
			},
			{
				label: 'DeLong and Losordo — How to Start a Biofilter (SRAC Publication No. 4502)',
				href: 'https://srac.msstate.edu/pdfs/Fact%20Sheets/4502%20How%20to%20Start%20a%20Biofilter.pdf',
				datePublished: '2012-02'
			},
			{
				label:
					'Centers for Disease Control and Prevention — Ammonia, Chemical Emergencies (updated 10 June 2026)',
				href: 'https://www.cdc.gov/chemical-emergencies/chemical-fact-sheets/ammonia.html',
				datePublished: '2026-06-10'
			}
		],
		body: `If you have cycled an aquarium, you already know the order: ammonia rises and falls, nitrite follows it, and nitrate shows up last. An aquaponic loop runs the same sequence. What changes is the finish line, the numbers you aim for, and what the nitrate is for. This page sets out the timeline, a rule for each reading, and a log to print.

Aevani does not sell or ship live fish or live plants, and nothing on the site is for sale yet. This is a how-to for a system you build yourself.

## Your aquarium finish, and this page's

Think of the biofilter as the filter on a tank you have already cycled. The chemistry is the same: ammonia-oxidizing bacteria turn ammonia into nitrite, and nitrite-oxidizing bacteria turn nitrite into nitrate.

The finish line is where the comparison needs care. An aquarium-style finish is a dose of ammonia that reads zero ammonia and zero nitrite within 24 hours, which is the rule in our earlier post on [cycling your first aquaponics loop](/blog/cycling-your-first-aquaponics-loop). This page follows the rule written in FAO's aquaponics manual instead: nitrate steadily increasing, nitrite 0 mg/L and ammonia below 1 mg/L. Both are defensible. FAO's is the one this log uses because the rest of its numbers come from the same manual.

The comparison breaks in three places. First, nitrate is not waste here. FAO calls it a more accessible nutrient for plants, and the plants take it up. Second, pH. FAO gives no separate fishless target; its aquaponic target is 6 to 7, a compromise with the plants and fish. It also reports that nitrifying bacteria function from pH 6 to 8.5 and work better higher, and that a larger biofilter can offset the lost efficiency. Third, the bacteria set the pace. Their slow growth, 10 to 15 hours to double in population, is FAO's reason that cycling takes weeks.

## What to expect

These figures are from chapter 5 of FAO Technical Paper 589 unless another source is named.

- Under normal circumstances cycling takes 3 to 5 weeks.
- Within 5 to 7 days after the first ammonia, the ammonia-oxidizing bacteria start forming a colony and turn ammonia into nitrite.
- After another 5 to 7 days nitrite starts to rise, which attracts the nitrite-oxidizing bacteria. Nitrite then falls as nitrate climbs. Added together, that puts the first nitrite rise at roughly 10 to 14 days after the first dose.
- Cycling is finished when nitrate is steadily increasing, nitrite is 0 mg/L and ammonia is below 1 mg/L. In good conditions that takes about 25 to 40 days. In cool water it may take up to two months.
- Bacteria do best at 17 to 34 °C. Below 17 °C they slow, and below 10 °C their productivity can drop by half or more (chapter 2).
- Nitrification needs dissolved oxygen. The best range is 4 to 8 mg/L, and nitrification does not occur below 2 mg/L.
- The biofilter and the fish tank should be shaded from direct sunlight.
- Sharing part of the biofilter from an established aquaponic system greatly decreases the time needed for cycling.

## Before day 0

Run the empty loop for 2 to 3 days with no problems before you start cycling (FAO, chapter 8). Then check the tap water. Municipal water is often treated with chlorine or chloramines, which FAO describes as toxic to fish, plants and bacteria. Storing the water lets chlorine dissipate, which can take upwards of 48 hours. Chloramines are more stable and do not off-gas as readily. If your supplier uses chloramines, FAO says charcoal filtration or a dechlorinating product may be needed.

For the ammonia source, finely ground fresh fish food is FAO's best choice, because the amount is easy to control. Household ammonia also works if the product is 100 percent ammonia, with no detergents, colourants or other additives. SRAC specifies unscented household ammonia. Read the ingredients before you buy: a bottle that lists anything but ammonia and water, or that is scented, is the wrong one.

Use it in a ventilated space, never mix it with bleach or any other cleaner, and keep it from children and pets. Poison Help (US): 1-800-222-1222; elsewhere, your national poison centre. The CDC page says household ammonia can release gas when mixed with certain other cleaning products, and lists chlorine bleach among the things ammonia reacts with.

**SRAC worked example.** SRAC's start-up note is written for recirculating aquaculture, so its target is not this page's. Its arithmetic is still a usable starting point. SRAC says 60 ml of clear (not cloudy), unscented household ammonia (10% aqueous ammonia) raises the ammonia concentration of 3,785 litres of system water (¼ cup per 1,000 gallons) by about 1.6 mg/L. It says to start with a minimum amount, allow time for thorough mixing through the system, test, and add more in small steps. Our arithmetic from SRAC's figure, not SRAC's own: about 1.6 ml per 100 litres of 10% ammonia for each 1.6 mg/L. Make your first dose half of that, measured with an oral syringe, in the full volume of the system including sump and media. Check the label: a 5% bottle needs twice the volume and a 20% or stronger one far less. For a tank under about 50 litres the dose is a fraction of a millilitre, so dilute it first. Then test, and add in small steps.

Test before each dose. That is this page's suggestion, not FAO's: the dosing target is 1 to 2 mg/L, while the finish rule needs ammonia below 1, so a dose given on top of a reading you have not checked can overshoot.

## Rules for ammonia and nitrite

Test at 2 to 3 day intervals and record the levels on a graph, as FAO advises. Take samples from the same place at the same time each day (SRAC). Home test kits read total ammonia nitrogen: FAO notes they cannot tell the ionized form from the unionized one, so a reading can sit slightly below a figure quoted as ammonia. Add ammonia slowly and steadily. A little too little is better than too much.

| Reading | What to do |
|---|---|
| Ammonia under 1 mg/L before the cycle has finished | The target while feeding the colony is 1 to 2 mg/L. Add slowly. SRAC's 3 to 5 mg/L is for aquaculture start-up; this log uses FAO's. |
| Ammonia above 3 mg/L | Do a water exchange to dilute it, so it does not inhibit the bacteria. Use dechlorinated water (see Before day 0). FAO advises not replacing more than 10 percent of the water without testing for and removing chlorine first. |
| Finish rule met: nitrite 0, ammonia below 1, nitrate rising | Safe to stock. FAO's floor is both below 1 mg/L, but it also says fish are safest when ammonia and nitrite are at zero, and that nitrite can harm fish from 0.25 mg/L. Stock slowly. |
| After stocking: nitrite above 0.25 mg/L or ammonia above 1 mg/L | Be prepared to do water exchanges. A smaller second spike is not uncommon. (FAO's trigger is 1 mg/L for both; 0.25 is its lowest harmful nitrite figure.) |

## The log

Think of it as the log you may already keep for a tank, with two changes: a column for each dose, and a pH column you read against 6 to 7. Print this page and fill in one row at each test. Rows are 3 days apart, which fits the 2 to 3 day testing rhythm. On a printout the site chrome is hidden and the table rows have room to write in.

| Week · Day | Date | Temp °C | pH | Ammonia mg/L (total) | Nitrite mg/L | Nitrate mg/L | Dose added | Exchange, notes |
|---|---|---|---|---|---|---|---|---|
| 1 · 0 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | First ammonia |
| 1 · 3 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 1 · 6 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 2 · 9 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 2 · 12 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 3 · 15 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 3 · 18 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 4 · 21 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 4 · 24 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 4 · 27 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 5 · 30 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 5 · 33 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 6 · 36 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 6 · 39 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 7 · 42 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 7 · 45 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 7 · 48 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 8 · 51 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 8 · 54 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 9 · 57 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |
| 9 · 60 | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; | &nbsp; |

## If the log stalls

Read a stall as you would in a tank: check the conditions before blaming the bacteria. FAO names water temperature, dissolved oxygen and pH as the usual causes of poor nitrification, and says complete cycling in cool water may take up to two months, so a slow log in cool water may still be on course. The comparison stops at pH. A tank keeper may chase a higher number, but here the target stays at 6 to 7.

## After the cycle

Plants can go in a little before the cycle ends, with slow growth and deficiencies at first (FAO). Fish wait until the finish rule is met. Before you buy fish, ask the fish and wildlife or agriculture authority where you live about the species you plan to keep.

The [aquaponic biofilter cycling guide](/guides/aquaponic-biofilter-cycling) lists the FAO passages in full. Map where the tank, bed and pump go on [PlantGeo](https://plantgeo.aevani.com/). The [aquaponics catalogue](/products/aquaponics) is a preview, and nothing is for sale yet. `
	},
	{
		slug: 'dont-top-up-a-kratky-tub',
		title: 'Leave the Kratky water level alone',
		excerpt:
			'The water level in a Kratky tub is meant to fall. The roots that grow into the gap breathe there, and raising the level drowns them. Here is the rule, the one exception, and a size check.',
		metaDescription:
			"A Kratky tub's falling water level is part of the method: roots in the air gap breathe there. The Hawaiʻi rule, its one exception, and a quick size check.",
		publishedAt: '2026-11-29T00:00:00.000Z',
		tags: ['hydroponics', 'Kratky', 'beginner guides'],
		sources: [
			{
				label:
					'Kratky, B.A. — A Suspended Net-Pot, Non-Circulating Hydroponic Method for Commercial Production of Leafy, Romaine, and Semi-Head Lettuce (UH-CTAHR VC-1)',
				href: 'https://www3.ctahr.hawaii.edu/oc/freepubs/pdf/VC-1.pdf',
				datePublished: '2010-09'
			},
			{
				label:
					'Kratky, B.A. — Three non-circulating hydroponic methods for growing lettuce (Acta Horticulturae 843:65-72)',
				href: 'https://www3.ctahr.hawaii.edu/hawaii/downloads/Three_Non-circulating_Hydroponic_Methods_for_Growing_Lettuce.pdf',
				datePublished: '2009'
			},
			{
				label:
					'National Center for Home Food Preservation — Sauerkraut (adapted from USDA Agriculture Information Bulletin No. 539, revised 2015)',
				href: 'https://nchfp.uga.edu/how/ferment/recipes/sauerkraut/'
			},
			{
				label:
					'National Center for Home Food Preservation — Suitable Containers, Covers, and Weights for Fermenting Food',
				href: 'https://nchfp.uga.edu/how/ferment/general-information-on-fermenting/suitable-containers-covers-and-weights-for-fermenting-food/'
			}
		],
		body: `Picture a tub of lettuce in its fourth week. The water sits well below the net pots, and the gap between the lid and the surface looks like a leak or a mistake. The tempting move is to fill it back up. For this method that is the wrong move, and the University of Hawaiʻi publications that define it say why.

## The rule, and the one exception

In B.A. Kratky's method the tub is filled nearly to the top once, at transplanting, and the lower half inch or so of each net pot sits in the solution. Within a few weeks the level drops below the net pots. Roots in the solution keep taking up water and nutrients. Roots in the humid air between the lid and the surface become "oxygen roots": roots that grow in the damp air above the water and take up air.

Both Kratky publications state the rule in the same words: the nutrient solution level "may remain the same or be lowered, but it should not be raised, because submerging the oxygen roots will cause the plant to 'drown.'" Rain can raise it too. VC-1 says rainfall entering an unsheltered tank raises the liquid level, and plants wilt and may die. It says the tanks must be sheltered from rainfall, and that outdoor growing is recommended only for dry locations.

The exception is small and it is in the same publication. If it looks as though the tank will run out before harvest, VC-1 says to add about half an inch to one inch of water or half-strength nutrient solution. VC-1 gives this for a 5½-inch-deep tank. Keep the added water well below the net pots, and do not let it reach the oxygen roots (this caution is this page's, not VC-1's). VC-1 suggests deeper tanks if this keeps happening. Otherwise the crop is harvested before the solution is exhausted, and the tank is then cleaned and refilled with fresh solution.

## Think of it as the space at the top of a crock

Think of the gap in a Kratky tub like the empty space above the food in a fermenting crock. The National Center for Home Food Preservation's sauerkraut method asks for a container deep enough that its rim is at least 4 or 5 inches above the cabbage. In both vessels the empty space belongs to the setup: the crock's rim space is depth the recipe asks for, and the tub's gap is the method working.

The comparison breaks in four places. First, timing. A crock's space is set when you pack it. A Kratky gap opens over weeks as the plants drink. Second, direction. The same source says cabbage and cucumbers must be kept 1 to 2 inches under brine while they ferment. In a ferment the food stays under the liquid. In a Kratky tub the oxygen roots must stay above it. Third, topping up. The sauerkraut page says that if the juice does not cover the cabbage, you add boiled and cooled brine. In a crock you top up with brine to keep the food under it; in a tub, topping up is the mistake. Fourth, purpose. The sauerkraut page does not say what its rim space is for. Kratky does say what the gap is for: roots there take up air. Use the crock only to picture a vessel with deliberate empty space, and take the rules from Kratky's papers.

## Will the volume last until harvest?

The published figures let you check whether a tub holds enough for the crop. They come from lettuce grown in Hilo, Hawaii, so treat them as a starting point for your own room.

| What | Figure | Source |
|---|---|---|
| Fill per plant, model system | 4 to 8 liters of nutrient solution | Kratky 2009 |
| Typical use per plant, for 150 to 250 g heads | 3 to 6 liters | Kratky 2009 |
| One 200 g lettuce, bottle method | About 3 to 4 liters | Kratky 2009 |
| Level drop in a bottle by harvest | Typically 15 to 25 cm | Kratky 2009 |
| Time to harvest, leaf and semi-head lettuce | About 6 to 7 weeks from seeding | Kratky 2009 |
| Group sizes in the same paper | 3 or 4 plants in a 20 liter lidded bucket; 6 to 8 in a storage container or ice chest | Kratky 2009 |
| Limit of the method | Crops needing less than 2 gallons of water per plant for the whole season | VC-1 |
| Crops VC-1 lists | Leafy, romaine and semi-head lettuces, cilantro, green onions, kai choy, pak choi, watercress | VC-1 |

A warm room will use more. That is a general caution, not a sourced figure. Two gallons is about 7.6 liters. Kratky also says the container should be covered or darkened to discourage algae growth.

## A check to run today

1. Divide the liters in your tub at the fill line by the number of plants. Under 3 liters: expect to run short. 3 to 4: tight. 4 to 8: the model fill.
2. Check the crop against the VC-1 list. VC-1's list is examples. The test is the 2-gallons-per-plant limit.
3. Draw a pen line at the fill level on day 0. If the water ever sits above the line, something added water.
4. If the level is dropping below the line, leave it. That is the gap doing its job. This is where the crock comparison stops: you would top up a crock, and you do not top up this tub.
5. If the tub is running dry well before harvest, add about half an inch to an inch of water or half-strength nutrient solution (VC-1). VC-1's tanks are 5½ inches deep, so an inch there is a large share of the depth. This page's caution, not VC-1's: keep the added water well below the net pots. VC-1 suggests deeper tanks if this keeps happening. For the next crop, use a deeper tub or fewer plants.

Suppose a lidded tub holds 12 liters at the fill line and carries 3 lettuces. That gives 4 liters per plant, the bottom of the model range of 4 to 8 liters. Plant 6 lettuces in the same tub and each gets 2 liters, which is below the typical use. The arithmetic is the whole check: fewer plants or a bigger tub, not a top-up.

VC-1 does not name crops that need a different method. It sets the limit at 2 gallons of water per plant for the season and gives the crops above as examples. For a crop outside that list, start from [choosing crops for a hydroponic system](/guides/hydroponic-crop-choice), and read [DWC vs. Kratky vs. NFT](/blog/dwc-vs-kratky-vs-nft) for the aerated and nutrient film alternatives. The [Kratky method guide](/guides/kratky-method) lists the published limits. Plan the room on [PlantGeo](https://plantgeo.aevani.com/). The [hydroponics catalogue](/products/hydroponics) is a preview, and nothing is for sale yet. Checkout and payouts are not live yet; [applications to sell](/sell) are open.`
	}
];

const bySlug = new Map(cornerstoneEssays.map((essay) => [essay.slug, essay]));

/** Retired slugs. Each one 308s to its replacement and must not be listed. */
export const essayRedirects: Readonly<Record<string, string>> = {
	'nothing-for-sale-yet': '/blog/cooling-can-use-more-water-than-the-crop'
};

export function essayRedirectTarget(slug: string): string | undefined {
	return essayRedirects[slug];
}

export function cornerstoneEssayBySlug(slug: string): CornerstoneEssay | undefined {
	return bySlug.get(slug);
}

function formatEssayInline(text: string): string {
	return text
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/(?!\/)[^)\s]+)\)/g, '<a href="$2">$1</a>')
		.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
		.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
}

function tableCells(line: string): string[] {
	return line
		.split('|')
		.slice(1, -1)
		.map((cell) => cell.trim());
}

/** A pipe table: the first row is the header, a dashes row is dropped, the rest are body rows. */
function markdownTableHtml(lines: string[]): string {
	const [header, ...rest] = lines;
	const bodyRows = rest.filter((line) => !tableCells(line).every((cell) => /^:?-+:?$/.test(cell)));
	const head = tableCells(header)
		.map((cell) => `<th>${formatEssayInline(cell)}</th>`)
		.join('');
	const body = bodyRows
		.map(
			(line) =>
				`<tr>${tableCells(line)
					.map((cell) => `<td>${formatEssayInline(cell)}</td>`)
					.join('')}</tr>`
		)
		.join('');
	return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** Semantic blog blocks (headings, lists, emphasis, bold, links). The blog renderer sanitizes the result. */
export function cornerstoneEssayHtml(body: string): string {
	return body
		.trim()
		.split(/\n\s*\n/)
		.map((block) => {
			const trimmed = block.trim();
			if (trimmed.startsWith('### ')) {
				return `<h3>${formatEssayInline(trimmed.slice(4).trim())}</h3>`;
			}
			if (trimmed.startsWith('## ')) {
				return `<h2>${formatEssayInline(trimmed.slice(3).trim())}</h2>`;
			}
			const lines = trimmed.split('\n').map((line) => line.trim());
			if (lines.every((line) => line.startsWith('- '))) {
				const items = lines.map((line) => `<li>${formatEssayInline(line.slice(2))}</li>`).join('');
				return `<ul>${items}</ul>`;
			}
			if (lines.every((line) => /^\d+\.\s+/.test(line))) {
				const items = lines
					.map((line) => `<li>${formatEssayInline(line.replace(/^\d+\.\s+/, ''))}</li>`)
					.join('');
				return `<ol>${items}</ol>`;
			}
			if (lines.length >= 2 && lines.every((line) => line.startsWith('|') && line.endsWith('|'))) {
				return markdownTableHtml(lines);
			}
			return `<p>${formatEssayInline(trimmed)}</p>`;
		})
		.join('');
}

export function cornerstoneEssayRecord(essay: CornerstoneEssay) {
	return {
		page: {
			title: essay.title,
			slug: essay.slug,
			excerpt: essay.excerpt,
			content: cornerstoneEssayHtml(essay.body),
			type: 'blog_post' as const,
			metaTitle: essay.title,
			documentTitle: essay.seoTitle ?? `${essay.title} — Aevani`,
			metaDescription: essay.metaDescription ?? essay.excerpt,
			publishedAt: essay.publishedAt,
			tags: JSON.stringify(essay.tags)
		},
		author: null,
		sources: essay.sources,
		related: essay.related ?? null
	};
}
