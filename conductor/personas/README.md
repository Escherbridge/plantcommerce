---
type: index
title: Aevani reader profiles
status: hypothesis
updated: 2026-11-29
---

# Aevani reader profiles

Seven profiles for the content loop. They are **composites built from repo evidence plus labelled hypotheses**, not research subjects. No interviews, surveys or analytics have been run; nothing here quotes a real person.

| File | Role | One line |
|---|---|---|
| [kitchen-counter-grower.md](kitchen-counter-grower.md) | buyer / grower | Home cook who wants greens from a spare corner and thinks in recipes and timers |
| [tank-keeper.md](tank-keeper.md) | buyer / grower | Freshwater aquarium keeper moving into aquaponics; already knows the nitrogen cycle |
| [tunnel-market-gardener.md](tunnel-market-gardener.md) | buyer / grower | Small commercial grower in a high tunnel; former trades worker who sizes everything |
| [seed-keeper-seller.md](seed-keeper-seller.md) | seller | Seed saver who runs a church or library seed swap and wants to sell a small line |
| [bench-toolmaker-seller.md](bench-toolmaker-seller.md) | seller | Smith or woodworker who builds broadforks and garden hand tools in small batches |
| [classroom-garden-affiliate.md](classroom-garden-affiliate.md) | affiliate | Teacher who runs a school garden and a small blog; distrusts anything that smells of sales |
| [stream-builder-affiliate.md](stream-builder-affiliate.md) | affiliate | Hobby video creator who documents builds the way a gamer documents a playthrough |

## Evidence base (what the repo actually says)

- Segments: `conductor/product.md` § Target Users lists hobbyist gardeners, commercial farmers, educators and institutions, and affiliate marketers and content creators.
- Location and operator: `plantapp/src/lib/config/site.ts:40-45` (Escherbridge, LLC, Boise, Idaho). Local data in `plantapp/src/lib/content/research/hydroponics-intermountain.md`.
- Seller economics: `VENDOR-AGREEMENT.md` 1.4, 4.1, 4.2, 4.5; `plantapp/src/lib/server/services/sellerEarnings.ts`.
- Seller kinds named in copy: "small nursery, seed saver, or toolmaker" (`plantapp/src/lib/content/essays.ts`, a-flat-eight-percent post); "$50 heirloom seed box or a $180 broadfork" (same file).
- Pre-launch state: `plantapp/src/lib/content/prelaunchPolicy.ts` ("Nothing on Aevani is for sale yet"); footer "Affiliate program (not open)" (`plantapp/src/routes/+layout.svelte:215`); live animals and plants not shipped (`plantapp/src/lib/catalog/placeholderListing.ts:14-17`).
- Affiliate rules: `AFFILIATE-AGREEMENT.md` §§ 3-7 (no rate set publicly, FTC disclosure, no false claims). Policy values come from environment (`plantapp/src/lib/server/services/affiliateCommissionPolicy.test.ts`, `plantapp/src/lib/server/AGENTS.md`).

In each profile, "Who they are" separates **Evidenced** from **Hypothesis** bullets, and every other section carries a one-line *Hypothesis* label; "Product facts that matter" cites its files. All hypothesis material should be tested (see each file's "How to test" line). Status moves to `evidenced` only when a real signal exists: seller applications, support email, search-console queries, or opt-in conversations with consent.
