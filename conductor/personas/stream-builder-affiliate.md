---
type: persona
name: Stream builder affiliate
role: affiliate
product: Aevani
status: hypothesis
segment: affiliate marketers and content creators (conductor/product.md)
---

# Stream builder affiliate

## Who they are
A hobby creator who posts build videos and long-form logs (a DIY hydroponic shelf, an IBC-tote aquaponics loop) the way they post game playthroughs or speedrun notes. Hypothesis: small audience, high trust, likely earns little or nothing from it today.

- **Evidenced:** "Affiliate Marketers & Content Creators" segment and "Monetization for Creators" problem in `conductor/product.md`; affiliate dashboard, links, materials and payouts routes exist (`plantapp/src/routes/affiliate/`); programme closed; FTC and prohibited-conduct rules (`AFFILIATE-AGREEMENT.md` §§ 6-7).
- **Hypothesis:** the gaming habit and the build-log format.

## What they are trying to get done
Make better build content; understand any programme's terms before joining; protect their audience's trust.

## What they already know deeply (metaphor source)
- **Gaming (hypothesis):** patch notes, tick rates, cooldowns, resource economies, save files, min-maxing, "meta" shifts, speedrun splits.
- **Video production:** B-roll, edit timelines, thumbnails, analytics dashboards.

## Vocabulary
*Hypothesis: not yet evidenced by the repo; test it.*

"Build", "series", "patch", "setup tour", "link in bio", "sponsored", "disclosure". Comfortable with numbers and dashboards.

## Fears and distrust
*Hypothesis: not yet evidenced by the repo; test it.*

Fears: links that stop attributing (`plantapp/src/lib/server/AGENTS.md` notes no attribution cookie when the window is unset); a programme that changes terms; audience backlash over undisclosed links. Distrusts: earnings screenshots, "make $X a month".

## What would make them share a post
*Hypothesis: not yet evidenced by the repo; test it.*

Accurate, fact-checked build references they can link instead of re-explaining chemistry; a clear rules page they can show viewers.

## Product facts that matter
Owner decision of 2026-11-28: 2.5% commission, 60-day attribution, $50 payout minimum, 14-day hold after delivery, set as variables on the live service. The repo's code leaves these unset by default, test fixtures use other values (`affiliateCommissionPolicy.test.ts`), `AFFILIATE-AGREEMENT.md` 1.6, 1.9, 3.1, 4.1 and 5.4 state no rate, window or minimum, and `conductor/product.md:32` ("30-day") is stale. Publish none of these numbers until the published agreement states them. Every affiliate-terms post is GATED. No earnings examples, ever.

## How to test
Affiliate wait-list sign-ups when they exist; inbound creator email.
