---
type: guideline
title: Aevani editorial rules
status: active
updated: 2026-11-29
---

# Editorial rules

Every post, guide, newsletter and social caption must pass these before publishing. Source of the failures these rules prevent: content review of 2026-11-29 (issues B1-B3, H2-H8, M1-M2).

## 1. Allegory and metaphor
1.1 A metaphor or allegory is always framed as one ("think of it like...", "picture...") and is never presented as a real customer, seller, grower, school or event.
1.2 Every metaphor states where it breaks, in the post. Use `conductor/personas/metaphor-bridges.md`.
1.3 The factual core stays literal: numbers, rates, ranges and rules are stated plainly with their source, not inside the metaphor.

## 2. Nothing invented
2.1 No invented people, quotes, anecdotes, testimonials, reviews, case studies, harvest counts, yields or statistics.
2.2 No "A situation like this" scenarios presented as events (review B1). A hypothetical is labelled "Suppose" and kept to one paragraph.
2.3 No test or bench claims ("we grew this", "ran a full cycle on our benches") unless a dated log of that test exists in the repo (review B3).

## 3. Product claims match the live state
Check before every publish. As of 2026-11-29:
- Verify the live site on publish day; `.env.example` shows only the default, not production.
- Checkout is OFF (`SECURE_CHECKOUT_ENABLED` off). Nothing is for sale (`plantapp/src/lib/content/prelaunchPolicy.ts`).
- The catalogue is a preview of example listings. Aevani does not sell or ship live animals or live plants (`plantapp/src/lib/catalog/placeholderListing.ts`).
- Seller payouts are unproven end to end. The affiliate programme is not open.
- ALLOWED now: seller-side templates (listing, returns, warranty checklists) and seller-fee explainers, written in the future tense with a visible pre-launch note ("Checkout and payouts are not live yet").
- GATED until live and proven: buyer-facing buying and returns posts, any payout-timing post, and anything describing the affiliate programme.

## 4. Fee facts (exact wording)
Per the current draft agreement (template, pending counsel). Before any post states a payout figure, reconcile `VENDOR-AGREEMENT.md` 1.7 (Payment Processor fees deducted from Payout) with 4.1 (card processing included in the 8%).
- Seller fee: 8% of the item price only. Card processing included; no listing, monthly or ad fees (`VENDOR-AGREEMENT.md` 4.1).
- Shipping passes 100% to the seller; the fee is never charged on shipping or tax (1.4, 4.2).
- Refunds (including refunded shipping), reversals and chargebacks come out of the seller's payout (4.2, 4.5).
- Worked examples use one stated basis, e.g. "$35 item + $5 shipping: fee $2.80; seller receives $37.20 before any refund and before processor fees on refunds (4.5)".
- Affiliate: the owner decided on 2026-11-28 on 2.5% commission, 60-day attribution, $50 payout minimum and a 14-day hold after delivery, and these are set as variables on the live service. The repo's code leaves them unset by default, test fixtures use other values, `AFFILIATE-AGREEMENT.md` 1.6, 1.9, 3.1, 4.1 and 5.4 state no rate, window or minimum, and `conductor/product.md:32` ("30-day") is stale. Publish none of these numbers until the published agreement states them.
- Never write "you keep 92%" or any present-tense payout statement.

## 5. Sources
5.1 Every external source is fetched on the day of writing and says what the post says it says. Record the fetch date.
5.2 Primary sources first: extension services, USDA, NOAA, FAO, FDA, state agencies. No forum threads as sources (review M10).
5.3 Food-safety statements, fish stocking and possession legality, and any chemical rate (sanitiser, ammonia dose, pesticide) need a primary source and a named jurisdiction. Do not decide a reader's regulatory status ("covered farm").
5.4 Household ammonia mentions carry the handling note: ventilate, never mix with bleach or cleaners, keep from children and pets.
5.5 Competitor fees carry "checked on <date>" and the primary page link, or they are cut.

## 6. Reader-visible text
6.1 No drafting notes, process notes or instructions to the writer ("this page does not invent...", "labeled FAO", "was not opened for this piece") (review B1, H3).
6.2 No absolutes the sources do not support ("no exceptions", "always", "in every garden").
6.3 Voice: `conductor/product-guidelines.md`. Short sentences, active voice, explain a term at first use.

## 7. Money and calls to action
7.1 No earnings or income promises, examples or screenshots for sellers or affiliates.
7.2 Calls to action only to pages that work and do what the link says. Today: guides, blog posts, `/sell` (applications open), PlantGeo sample plan. Not: cart, checkout, product pages as "buy", `/affiliate/join`.
7.3 At most one seller aside per page; none in safety or legal guides (review M6).

## Pre-publish checklist
- [ ] Persona and bridge named in the brief; every metaphor framed and its break stated.
- [ ] No invented people, events, quotes, numbers or tests.
- [ ] Every product claim checked against §3 today; gated topics confirmed live or the post held.
- [ ] Fee wording matches §4 exactly; one basis per worked example.
- [ ] Every external link fetched today, returns 200, and supports the sentence that cites it.
- [ ] Food-safety, fish-legality and chemical-rate lines have a primary source and jurisdiction.
- [ ] Search the text for: "invent", "labeled", "not opened", "we tested", "you keep", "guaranteed", "no exceptions", "always", "every". Each hit of "always" or "every" is sourced or rewritten; zero hits for the rest.
- [ ] Every CTA clicked; it lands on a working page that does what the CTA says.
- [ ] Title under 60 characters for the document title; meta description under 160.
- [ ] A second person (or a review agent in a separate context) has read it against this list; verdict recorded in the PR.
