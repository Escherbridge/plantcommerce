# Aevani QA Summary

Last consolidated: **2026-12-31** (from `plantapp/QA-TEST-PLAN.md` v1.0 dated 2026-01-09 and `plantapp/QA-PUBLIC-FLOW-MATRIX.md` updated 2026-07-22).

Conductor (`conductor/tracks.md`) remains release truth. This flat summary keeps the test-case inventory, public-flow verification matrix, evidence snapshot, and safety boundaries in one place.

---

## 1. Test Plan Coverage Summary (262 Cases)

| Feature Category              | Total | Critical | High | Medium | Low |
| ----------------------------- | ----: | -------: | ---: | -----: | --: |
| Authentication & Registration |    21 |       16 |    4 |      1 |   0 |
| Product Catalog               |    29 |        0 |   19 |     10 |   0 |
| Shopping Cart                 |    13 |       13 |    0 |      0 |   0 |
| Checkout & Orders             |    23 |       13 |   10 |      0 |   0 |
| Affiliate Program             |    24 |        7 |   13 |      3 |   1 |
| Admin Dashboard               |    40 |       15 |   15 |     10 |   0 |
| Content Pages                 |    16 |        0 |    0 |      8 |   8 |
| File Management               |    13 |        0 |    8 |      5 |   0 |
| User Profile                  |    12 |        0 |    0 |      8 |   4 |
| Authorization & Security      |    17 |        8 |    9 |      0 |   0 |
| Responsive Design & UI        |    18 |        8 |    0 |     10 |   0 |
| Performance & Load            |    12 |        0 |    0 |      8 |   4 |
| Cross-Browser                 |     6 |        0 |    6 |      0 |   0 |
| Accessibility                 |     9 |        0 |    0 |      9 |   0 |
| Audit Logging                 |     9 |        0 |    0 |      0 |   9 |
| **TOTAL**                     | **262** | **80** | **84** | **72** | **26** |

### Execution Phases & Exit Criteria

1. **Phase 1 — Critical Path:** Auth (`REG-*`, `LOGIN-*`, `SESS-*`), Cart (`CART-*`), Checkout (`CHCK-*`), RBAC/Security (`AUTH-*`, `SEC-*`).
2. **Phase 2 — Core Functionality:** Products (`PROD-*`), Orders (`ORD-*`), Affiliates (`AFF-*`), Admin (`ADM-*`), Files (`FILE-*`), Cross-Browser (`BROW-*`).
3. **Phase 3 — Extended Coverage:** Content (`CONT-*`), Profiles (`PROF-*`), UI (`UI-*`), Performance (`PERF-*`), Accessibility (`A11Y-*`).
4. **Phase 4 — Low-Priority & Load:** Audit logs (`AUDIT-*`), static pages, load/concurrency (`LOAD-*`).

**Exit criteria:** All Critical and High cases pass; zero open Critical/High defects; fewer than 5 Medium defects; core flows verified across Chrome, Firefox, Safari, Edge, and mobile viewports.

### Test Case ID Prefixes

- `REG-001..009`, `LOGIN-001..008`, `SESS-001..005`, `EMAIL-001..004` — Registration, login, sessions, email verification
- `PROD-001..024` — Catalog listing, detail pages, categories
- `CART-001..013` — Guest/auth carts, stock checks, affiliate tracking, header badge
- `CHCK-001..013`, `ORD-001..015` — Checkout, tax/shipping totals, customer & admin order management
- `AFF-001..030` — Affiliate onboarding, links, tracking, commissions, analytics, materials
- `ADM-001..047` — Dashboard analytics, users, products, content, files
- `CONT-001..016`, `FILE-001..013`, `PROF-001..012` — Public content, uploads/signed URLs, user profile
- `AUTH-001..008`, `SEC-001..009` — RBAC, XSS/SQLi, HTTP-only cookies, CSRF, rate limits
- `RESP-001..008`, `UI-001..010`, `PERF-001..008`, `LOAD-001..004`, `BROW-001..006`, `A11Y-001..009`, `AUDIT-001..009`

---

## 2. Public-Flow QA Matrix (Last Evidence: 2026-07-22)

Status key: **PASS** (evidence matched), **EXPECTED** (status-release guard behaved as designed), **PARTIAL** (core proof only), **BLOCKED** (safety/data conflict), **NOT RUN** (no current evidence).

Mutation modes: **Guest RO** (cookie-free requests + read-only DB `SELECT`), **UI-only** (no form submission), **Local validation** (synthetic client-side only).

| Stable ID        | Flow / routes                                                                    | Local status                                    | Production status                | Evidence / gap                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| PUB-HOME-001     | Homepage `/`                                                                     | **PASS**                                        | **PASS (browser + HTTP)**        | Release `1843bc6` rendered banner, main, and footer cleanly at desktop, 768 px, and 375 px with HTTP 200 and no horizontal overflow.                |
| PUB-NAV-001      | Desktop header, footer, logo, internal nav                                       | **PASS (sampled)**                              | **PASS (browser + HTTP)**        | Internal destinations resolve; user menu supports click, Escape focus restore, and ArrowDown navigation.                                            |
| PUB-NAV-002      | Mobile menu (375 px) & tablet nav (768 px)                                       | **PASS at 375 px; 768 px partial**              | **PASS (browser)**               | 44 px opener/close targets, focus wrap, Escape restore, background inertness, no overflow.                                                          |
| PUB-CAT-001      | `/products` and category routes                                                  | **PASS**                                        | **PASS (HTTP guard)**            | Catalog-closed contract with no mock fallback or sale claim; `/products` returns 200 and category routes redirect.                                  |
| PUB-CART-001     | `/cart`                                                                          | **PASS**                                        | **EXPECTED**                     | Closed/status cart renders safely without mutation; local GET 200.                                                                                  |
| PUB-CHK-001      | `/checkout`, `/checkout/success`                                                 | **PASS/EXPECTED**                               | **EXPECTED**                     | `/checkout` redirects 303 to `/cart`; `/checkout/success` shows protected informational state.                                                      |
| PUB-AUTH-001     | `/login`, `/register`                                                            | **PASS (rendering)**                            | **PASS (HTTP)**                  | Labels, required fields, and login autocomplete hints verified; no submission performed.                                                            |
| PUB-AUTH-002     | Forgot/reset/verify entry routes                                                 | **PASS (safe entry states)**                    | **PASS (browser + HTTP)**        | Safe missing/malformed token states, HTTP 200, single `<main>` landmark on forgot/reset.                                                            |
| PUB-INFO-001     | `/about`, `/careers`, `/press`, `/sustainability`, `/accessibility`              | **PASS (HTTP); PARTIAL (visual)**               | **PASS (HTTP)**                  | All HTTP 200; `/about` visually inspected.                                                                                                          |
| PUB-INFO-002     | `/faq`, `/help`, `/support`, `/shipping`, `/returns`, `/warranty`, `/size-guide` | **PASS (HTTP); PARTIAL (interaction)**          | **PASS (HTTP)**                  | All HTTP 200; full accordion keyboard coverage remains open.                                                                                        |
| PUB-INFO-003     | `/privacy`, `/terms`, `/cookies`, `/affiliate/terms`                             | **PASS (HTTP)**                                 | **PASS (HTTP)**                  | All HTTP 200; no consent/affiliate mutation exercised.                                                                                              |
| PUB-CONTENT-001  | `/blog`, `/resources`, `/guides`, `/courses`, `/learn`, `/instructor`            | **PASS/EXPECTED (HTTP)**                        | **PASS/EXPECTED (HTTP)**         | Five public routes HTTP 200; `/instructor` redirects 303 to login.                                                                                  |
| PUB-FORM-001     | Contact/help/auth/newsletter controls                                            | **BLOCKED by Railway-backed runtime**           | **NOT RUN by policy**            | No form submission or external delivery invoked against Railway-backed runtime.                                                                     |
| PUB-LINK-001     | Internal, external, mail/tel, download controls                                  | **PASS (internal HTTP); PARTIAL (external UI)** | **PASS (internal destinations)** | Exposed internal links resolved; external navigation/download not triggered.                                                                        |
| PUB-RESP-001     | 375 px, 768 px, and desktop public surfaces                                      | **PARTIAL**                                     | **PASS (core sample)**           | Core routes overflow-free; full every-route/viewport visual sweep remains open.                                                                     |
| PUB-A11Y-001     | Keyboard, focus, landmarks, labels, contrast, alt text, reduced motion           | **PARTIAL**                                     | **PARTIAL (core browser proof)** | Drawer trapping/restore, skip link, 44 px targets, and landmark structure passed; automated axe and full contrast sweep remain open.                |
| PUB-CONSOLE-001  | Browser console, first-party failures, server logs                               | **PASS (integrated gate)**                      | **PASS (browser + logs)**        | Empty browser error/warning log; no 5xx in Railway logs.                                                                                            |
| PUB-SEO-001      | `/sitemap.xml`, `/robots.txt`, canonical/robots meta                             | **PASS locally**                                | **PASS (Railway origin)**        | Sitemap HTTP 200 for indexable public pages; private/capability routes blocked and `noindex/nofollow`.                                              |
| PUB-SMOKE-001    | Public/status route smoke                                                        | **PASS**                                        | **PASS (final release)**         | 40 expected local responses; production 200/303/307 guards matched expectations.                                                                    |
| PUB-HEALTH-001   | `/api/health`                                                                    | **PASS**                                        | **PASS**                         | `status=ready`, `releaseMode=status`, database connected, schema ready (0003–0008 baseline verified).                                               |
| PUB-AUTHHOME-001 | Authenticated homepage `/`                                                       | **NOT RUN**                                     | **NOT RUN after migration**      | `user.pending_email` schema blocker resolved by 0004; no auth GET run because session validation can mutate session rows.                           |
| PUB-SEED-001     | Production launch-candidate catalog reconcile                                    | **BLOCKED by data conflicts**                   | **BLOCKED; no seed write**       | 35 unmanaged collisions (33 products, 2 categories); reconciler refused to overwrite. UAT/default-admin/CMS fixtures remain local/disposable-only.    |

---

## 3. Release Evidence & Safety Boundaries

- **Pre-baseline backup:** PostgreSQL 18 custom dump validated at `C:\tmp\aevani-railway-pre-baseline-20260722.dump`.
- **Migrations:** Source-only migrations `0003–0008` applied in dependency order; one legacy dual-identity cart reconciled preserving two items. Verified `pending_email=1`, `lms_unique=1`, `cart_identity_check=1`.
- **Deployments:** Commits `670b499` and `1843bc6` deployed to Railway (`008dc051-9591-4b15-a0f6-5c728a088136`, `070b61a9-00bf-4d9c-a889-9e77cd70a5d9`, `SUCCESS`). Storefront served at `aevani.com` (catalogue-preview mode) and `https://aevani-web-production.up.railway.app`.
- **Do NOT without explicit authorization:**
  - rerun migrations `0003–0008`, run `db:migrate`/`db:push`, or alter Drizzle journal history;
  - bypass disposable-DB guards in `db:seed:uat` or run local fixtures against production;
  - force/adopt/delete the 35 unmanaged catalog collisions;
  - enable gated capability flags or submit forms/orders/Stripe flows against production;
  - treat authenticated or `/aff/[linkCode]` GET requests as read-only (they can mutate DB state).
- **Maintenance:** Keep stable `PUB-*` IDs unchanged, distinguish HTTP proof from browser proof, and never turn source inspection into a `PASS`.
