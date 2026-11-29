---
type: plan
title: Aevani editorial calendar
status: proposed
updated: 2026-11-29
---

# Editorial calendar: 16 briefs, ranked by value to the community

Rules: `conductor/content/editorial-rules.md`. Bridges: `conductor/personas/metaphor-bridges.md`. Review ideas cited as "R#" (rank in content review 2026-11-29 §5). READY: can be written now and pass the rules. HOLD-FETCH: write only after the named primary sources are fetched and read. HOLD-OWNER: needs an owner decision. GATED: waits on a live feature, named.

| Rank | Working title | Persona | Bridge | Status |
|---|---|---|---|---|
| 1 | The Treasure Valley growing year: a printable calendar | Tunnel market gardener, kitchen-counter grower | C5, G4 | READY |
| 2 | Fishless cycling, week by week: a printable log | Tank keeper | T1, A5 | READY |
| 3 | Before you stock: checking fish rules in your state | Tank keeper | T4 | HOLD-FETCH |
| 4 | Don't top up a Kratky tub | Kitchen-counter grower | K1 | READY |
| 5 | Size the vent for the worst hour, not the average day | Tunnel market gardener | G1 | READY |
| 6 | Read the ledger: what one sale nets a seller, line by line | Seed keeper | S2, S4 | READY (pre-launch wording) |
| 7 | Heavy goods and the fee that ignores freight | Bench toolmaker | B1, B4 | READY (pre-launch wording) |
| 8 | Write the returns spec before the first sale | Bench toolmaker, seed keeper | B2, S4 | READY (pre-launch wording, seller template) |
| 9 | What a seed listing should carry, and which parts are law | Seed keeper | S3 | HOLD-FETCH |
| 10 | Disclosure is a citation: honest recommending for teachers and creators | Classroom garden affiliate | C1 | READY |
| 11 | A cooling-water budget for one hoop house | Tunnel market gardener | G2 | READY |
| 12 | Root rot and the sourdough rule | Kitchen-counter grower | K4 | READY |
| 13 | Live fish and plants on Aevani: where things stand | Tank keeper, kitchen-counter grower | T4 | HOLD-OWNER |
| 14 | Build logs as speedrun splits: documenting a system honestly | Stream builder affiliate | A5, A4 | READY |
| 15 | How the Aevani affiliate programme works | Stream builder, classroom affiliate | A1, A2, C2, C3 | GATED |
| 16 | From order to bank: seller payouts step by step | Seed keeper, bench toolmaker | S2 | GATED |

## Briefs

### 1. The Treasure Valley growing year: a printable calendar
- **Persona / bridge:** tunnel market gardener and kitchen-counter grower; C5 (frost date as a probability), G4 (punch list).
- **Thesis:** A frost date is a likelihood, not a day, so a local calendar is a list of checks keyed to months and risk. One page, soil test in November to seed order in February to tunnel venting in March, makes the year plannable.
- **Facts and sources:** ZIP 83702 zone 7a, 83716 zone 6b (USDA 2023 map, PRISM CSV as cited in repo); NOAA normals in `research/hydroponics-intermountain.md`; `research/frost-dates-hardiness.md`; `fall-soil-test` post sources; add University of Idaho Extension pages (fetch).
- **Links:** `/blog/fall-soil-test`, `/blog/pre-spring-grower-checklist`, `/guides/frost-dates-hardiness`, https://plantgeo.aevani.com/plan/sample-ada-county.
- **Status:** READY. Community piece; refresh yearly. (R1, R10, R18)

### 2. Fishless cycling, week by week: a printable log
- **Persona / bridge:** tank keeper; T1, A5.
- **Thesis:** If you have cycled an aquarium you already know the order; aquaponics changes the pH target and adds plants as a nitrate sink. A daily log, one timeline (FAO: 3 to 5 weeks; the guide's FAQ gives 25 to 40 days), makes the invisible visible.
- **Facts:** FAO Technical Paper 589 ranges; "nitrite-oxidizing bacteria"; household ammonia handling note (rules §5.4).
- **Links:** `/blog/cycling-your-first-aquaponics-loop`, `/guides/aquaponic-biofilter-cycling`.
- **Status:** READY. (R2; fixes M4, H8)

### 3. Before you stock: checking fish rules in your state
- **Persona / bridge:** tank keeper; T4 (quarantine as a habit, permit as a duty).
- **Thesis:** Whether you may keep tilapia, trout or other species is set by your state, not by a stocking chart. Check the agency before you buy, every time.
- **Facts:** Idaho Department of Fish and Game and Idaho State Department of Agriculture aquaculture pages (fetch; quote only what they say), plus a pointer pattern for other states. No legal conclusions beyond the agency text.
- **Links:** `/guides/aquaponic-fish-species`.
- **Status:** HOLD-FETCH: agency pages fetched and confirmed first. (R3)

### 4. Don't top up a Kratky tub
- **Persona / bridge:** kitchen-counter grower; K1.
- **Thesis:** A Kratky tank starts filled nearly to the top and the gap opens as plants drink; the roots that grow into it breathe there, much as a ferment jar's headspace does a job. Topping up drowns those roots, so knowing this prevents the commonest first failure and tells you which crops fit the volume.
- **Facts:** UH Kratky publications as summarised in `research/kratky-method.md` (volume per plant).
- **Links:** `/blog/dwc-vs-kratky-vs-nft`, `/guides/kratky-method`.
- **Status:** READY. (R4)

### 5. Size the vent for the worst hour, not the average day
- **Persona / bridge:** tunnel market gardener; G1.
- **Thesis:** HVAC is sized for design conditions, and a tunnel should be too: a sunny day in early March can be the case that cooks crops. A short worksheet turns guide data into an opening plan.
- **Facts:** USU observation that a tunnel exceeded 120°F, stated as one observation; `research/greenhouse-ventilation-heat.md`, `high-tunnels-hoop-houses.md`.
- **Links:** those guides, `/blog/pre-spring-grower-checklist`.
- **Status:** READY. (fixes M1)

### 6. Read the ledger: what one sale nets a seller, line by line
- **Persona / bridge:** seed keeper; S2, S4.
- **Thesis:** A good treasurer's ledger lets anyone rebuild the balance; Aevani's payout formula is meant to work the same way. One worked example on one basis, including what a refund does.
- **Facts:** `VENDOR-AGREEMENT.md` 1.4, 4.1, 4.2, 4.5, 4.8. Example: $35 item + $5 shipping, fee $2.80, seller receives $37.20 before refunds and before processor fees on refunds (4.5). Per the current draft agreement (template, pending counsel); reconcile 1.7 vs 4.1 before stating any payout figure. All future tense; "checkout and payouts are not live yet" visible.
- **Links:** `/sell`, vendor terms (once placeholders are filled, review L8).
- **Status:** READY with pre-launch wording; replaces the faulty table (R5, H2). Gate any "paid on day X" line.

### 7. Heavy goods and the fee that ignores freight
- **Persona / bridge:** bench toolmaker; B1, B4.
- **Thesis:** Fees charged on shipping hurt heavy, bulky tools most. Aevani's fee will apply to item price only, so freight passes through, but it still has to be priced, and refunded shipping comes back out.
- **Facts:** 1.4, 4.2, 4.5. Competitor fee bases only with "checked on <date>" and primary links.
- **Links:** `/sell`, post 6.
- **Status:** READY (pre-launch wording, seller fee explainer).

### 8. Write the returns spec before the first sale
- **Persona / bridge:** toolmaker and seed keeper; B2, S4.
- **Thesis:** A heat-treat spec decides every piece the same way; a written returns and warranty policy does that for customer cases. A fill-in template for small sellers.
- **Facts:** sellers set their own terms (`prelaunchPolicy.ts`); 4.5 refund recovery; FTC pages on warranties (fetch) for federal basics, no state-law conclusions.
- **Links:** `/sell`, `/returns`, `/warranty`.
- **Status:** READY (pre-launch wording, seller template). Community printable.

### 9. What a seed listing should carry, and which parts are law
- **Persona / bridge:** seed keeper; S3.
- **Thesis:** A library record lets a stranger trust a book; a seed listing needs the same record. Some of it is good practice and some is required by state seed law.
- **Facts:** Idaho State Department of Agriculture seed program and the federal Seed Act summary from USDA AMS (fetch). Name the jurisdiction on every legal line.
- **Links:** post 6, `/sell`.
- **Status:** HOLD-FETCH: seed-law pages fetched and read first. (R6)

### 10. Disclosure is a citation
- **Persona / bridge:** classroom garden affiliate (also stream builder); C1.
- **Thesis:** Students cite sources so readers can judge them; recommenders disclose relationships for the same reason, and the FTC requires it. Useful whether or not anyone ever joins a programme.
- **Facts:** FTC Endorsement Guides and "Disclosures 101" (fetch); `AFFILIATE-AGREEMENT.md` §7. No programme terms, no earnings.
- **Links:** guides a teacher would cite.
- **Status:** READY (does not describe the closed programme).

### 11. A cooling-water budget for one hoop house
- **Persona / bridge:** tunnel market gardener; G2.
- **Thesis:** Evaporative cooling is a water line item, sometimes bigger than the crop. A worksheet with the Tucson figures as one site and blanks for your own.
- **Facts:** cooling post sources (780 vs 1,450 L/m²); Boise 54.8 days ≥90°F; no extrapolated savings.
- **Links:** `/blog/cooling-can-use-more-water-than-the-crop`, `/guides/greenhouse-ventilation-heat`.
- **Status:** READY. (R7)

### 12. Root rot and the sourdough rule
- **Persona / bridge:** kitchen-counter grower; K4.
- **Thesis:** A starter goes off when conditions favour the wrong microbes; so does a root zone. The fix is oxygen and temperature, not a kitchen cleaner.
- **Facts:** `research/deep-water-culture.md`, `hydroponic-troubleshooting-root-rot.md` sources; no sanitiser rates without a primary source.
- **Links:** those guides.
- **Status:** READY.

### 13. Live fish and plants on Aevani: where things stand
- **Persona / bridge:** tank keeper; T4.
- **Thesis:** State the present fact: Aevani does not currently sell or ship live animals or live plants. Reasons and any future change are for the owner to confirm; no motive is stated until then.
- **Facts:** `placeholderListing.ts:14-17`; `retiredClaims.ts`.
- **Links:** `/guides/aquaponic-fish-species`, post 3.
- **Status:** HOLD-OWNER (GATED): owner to confirm reasons. (R8)

### 14. Build logs as speedrun splits
- **Persona / bridge:** stream builder affiliate; A5, A4.
- **Thesis:** Splits make a run checkable; dated readings make a build checkable. A template for creators to document systems without implying results they did not measure.
- **Facts:** cycling and EC/pH ranges with sources; FTC disclosure basics. No programme terms.
- **Links:** post 2, `/guides/hydroponic-ec-ph-nutrients`.
- **Status:** READY.

### 15. How the Aevani affiliate programme works
- **Persona / bridge:** stream builder and classroom affiliate; A1, A2, C2, C3.
- **Thesis:** Commission, attribution window, minimum and hold explained with the honest breaks (attribution is not guaranteed; balances roll forward). No earnings examples.
- **Facts:** published agreement values only. The owner decision of 2026-11-28 (2.5%, 60 days, $50, 14-day hold after delivery) is set as live-service variables, but repo code leaves them unset by default and `AFFILIATE-AGREEMENT.md` 1.6, 1.9, 3.1, 4.1, 5.4 state none; `conductor/product.md:32` "30-day" is stale.
- **Status:** GATED: programme open, `AFFILIATE-AGREEMENT.md` updated to state these values, a payout proven end to end. (R15)

### 16. From order to bank: seller payouts step by step
- **Persona / bridge:** seed keeper, bench toolmaker; S2.
- **Thesis:** Follow one order through the ledger to a bank deposit.
- **Facts:** 4.2-4.5, processor holds, a proven Stripe payout run.
- **Status:** GATED: checkout flag on and a seller payout proven end to end. (R16; R17 returns-for-buyers is held behind the same gate)

## Coverage check
- Sellers: 6, 7, 8, 9 (+16 gated). Affiliates: 10, 14 (+15 gated); 10 and 14 serve affiliates without promising income.
- Community pieces: 1 (local calendar), 2 (printable log), 3 and 9 (legal checks), 8 (printable template), 11 (worksheet).
