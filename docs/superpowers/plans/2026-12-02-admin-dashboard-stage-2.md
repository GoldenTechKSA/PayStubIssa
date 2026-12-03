# Admin Dashboard, Stage 2 (Visitors and Funnel) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record where each visit came from and on what device, keep permanent daily totals, and add the Visitors and Funnel sections.

**Architecture:** One new client event `[1006] visit.started` per session; the server turns it into a `telemetry_visits` row (source, device, bot flag). A `RollupService` writes identifier-free counts into `daily_stats` from inside the telemetry prune path. Two new read-only metric modules and two pages reuse stage 1's router, shell, range picker and chart components.

**Tech Stack:** as stage 1.

**Spec:** `docs/superpowers/specs/2026-12-02-admin-dashboard-design.md` sections 5.3, 6.2, 6.3, 7 (Visitors, Funnel), 8. **Prerequisite:** stage 1 merged (`2026-12-02-admin-dashboard-stage-1.md`); names below from `server/src/admin/` and `src/components/admin/` are defined there.

## Global Constraints

All of stage 1's Global Constraints apply. In addition:

- `telemetry_visits` holds no IP address and no full URL: referrer **host** only, landing **path** only.
- `daily_stats` never holds a visitor id, session id, order id, user agent or free-text message. `dim` values come from fixed vocabularies; anything else is written as `other`.
- The rollup runs ahead of every telemetry delete. The prune has three triggers (boot, daily timer, every 1000 batches in `ingest`); all go through `TelemetryService.prune()`, so the hook lives there.
- Ranges up to `90d` read raw events and support the device and source filters; `12m` and `all` read `daily_stats` and the filters are disabled.
- Sessions with no `telemetry_visits` row (before this release) are reported with source `unknown` and device `unknown`, and are still bot-filtered by stage 1's `BOT_UA_PATTERNS`.
- The Privacy Policy change ships in the same pull request as `[1006]`.
- Branch `admin-dashboard-stage-2`; commits only with the owner's go-ahead.

## Review Focus

1. **Hostile or odd referrer and campaign values** (`utm_source=<script>`, 2,000-character values, non-ASCII, a referrer that is not a URL): the visit is still recorded, with the bad field dropped, never a 400 for the whole batch. Tests in Tasks 1 and 2.
2. **A session that never sent `[1006]`** (old tab open across the deploy, blocked beacon): counted once as `unknown`, not dropped and not doubled. Tests in Tasks 3 and 4.
3. **Rollup run twice, or after a missed night**: totals are identical to a single run and missing days inside the window are filled. Test in Task 3.
4. **Late events** (a beacon for yesterday arriving today): yesterday's totals are corrected on the next run. Test in Task 3.
5. **A range crossing the 90-day edge or the stage 2 release date**: the page says which part has no source/device data instead of showing a misleading drop to zero. Tests in Tasks 4 and 6.

---

### Task 1: `[1006] visit.started` in the browser

**Files:** Modify `src/telemetry/codes.ts`, `src/services/telemetry-service.ts` or `src/contexts/telemetry-context.tsx` (wherever `[1001]` is emitted), `server/src/telemetry/scrub.ts`. Create `src/utils/visit-origin.ts`. Tests: `src/__test__/visit-origin.test.ts`, extend `telemetry-service.test.ts` and both `telemetry-codes` tests, `server/test/telemetry-scrub.test.ts`.

**Produces:**
```ts
// src/utils/visit-origin.ts
export interface VisitOrigin { referrerHost?: string; utmSource?: string; utmMedium?: string; utmCampaign?: string; landingPath: string; automated?: true }
export function visitOrigin(input: { referrer: string; href: string; ownHost: string; webdriver?: boolean }): VisitOrigin;
// T.VISIT_STARTED = { code: 1006, name: 'visit.started', level: 'info', props: ['referrerHost','utmSource','utmMedium','utmCampaign','landingPath','automated'] }
```
Rules: `referrerHost` = lower-cased host of `referrer`, omitted when empty, unparseable, longer than 100 characters, or equal to `ownHost` (ignoring a leading `www.`); each `utm*` kept only when it matches `/^[A-Za-z0-9_.-]{1,64}$/`; `landingPath` = pathname only. Emitted once per session id: guard with a sessionStorage key `paystubissa.telemetry.visit` holding the session id it was sent for, so a reload does not repeat it and an idle rollover (new session id) sends a new one. The six keys join both allow lists.

- [ ] **Step 1: Failing tests**
  - `https://www.google.com/search?q=x` → `referrerHost: 'www.google.com'`; own-site and empty referrers → omitted; `'not a url'` → omitted.
  - `?utm_source=reddit&utm_medium=social&utm_campaign=dec-2026` kept; `utm_source=<script>` and a 65-character value dropped while the others stay (Review Focus 1).
  - `landingPath` for `https://paystubissa.com/offers?stubs=5#x` is `/offers`.
  - `webdriver: true` → `automated: true`; otherwise the key is absent.
  - the service emits `[1006]` once on start, not again on a second `start()` or reload with the same session, and again after the session id rolls over.
  - not emitted when opted out or on `/admin`.
  - scrubber keeps all six keys.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5:** Commit `feat(telemetry): record how a visit started`.

### Task 2: `telemetry_visits` on the server

**Files:** Modify `server/src/db.ts` (migration 6), `server/src/services/telemetry.ts`. Create `server/src/admin/visit-classify.ts`. Tests: `server/test/visit-classify.test.ts`, `server/test/telemetry-visits.test.ts`.

**Produces:**
```sql
-- migration 6
CREATE TABLE telemetry_visits (session_id TEXT PRIMARY KEY, visitor_id TEXT NOT NULL, started_at TEXT NOT NULL, local_day TEXT NOT NULL,
  referrer_host TEXT, source TEXT NOT NULL, utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, landing_path TEXT, device TEXT NOT NULL, is_bot INTEGER NOT NULL);
CREATE INDEX telemetry_visits_day ON telemetry_visits (local_day);
CREATE TABLE daily_stats (day TEXT NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL DEFAULT '', value REAL NOT NULL, PRIMARY KEY (day, metric, dim));
```
```ts
// visit-classify.ts
export type Device = 'phone' | 'tablet' | 'desktop' | 'unknown';
export function deviceOf(userAgent: string | null | undefined): Device;
export function isBotUa(userAgent: string | null | undefined): boolean;       // uses BOT_UA_PATTERNS from stage 1
/** 'campaign:<utm_source>' | 'google' | 'bing' | 'duckduckgo' | 'yahoo' | 'facebook' | 'instagram' | 'reddit' | 'x' | 'tiktok' | 'direct' | <referrer host without www.> */
export function sourceOf(v: { referrerHost?: string | null; utmSource?: string | null }): string;
export function sourceLabel(source: string): string;                           // 'Google search', 'Direct / typed in', 'Campaign: reddit', …
```
`TelemetryServiceDeps` gains `timeZone: string`. In `ingest`, for each event with code 1006, `INSERT OR IGNORE` a visit row (props re-validated here with the same patterns as Task 1; a failing field is stored as null) inside the batch's transaction. `prune()` also deletes `telemetry_visits` rows older than the retention.

- [ ] **Step 1: Failing tests**
  - `deviceOf` for an iPhone, an Android phone, an iPad, an Android tablet (no `Mobile` token), Windows Chrome, and `null` (`unknown`).
  - `sourceOf`: tagged → `campaign:reddit` even with a Google referrer; `www.google.com` and `google.co.uk` → `google`; `l.facebook.com`, `m.facebook.com` → `facebook`; `t.co` → `x`; none → `direct`; `www.someblog.com` → `someblog.com`.
  - ingesting a batch with `[1006]` creates one row with the right `source`, `device`, `local_day` (time zone applied) and `is_bot = 1` for a Googlebot user agent or `automated: true`.
  - a second `[1006]` for the same session does not change the row.
  - a `[1006]` whose `referrerHost` is 300 characters is stored with `referrer_host` null and `source = 'direct'`, and the rest of the batch is stored (Review Focus 1).
  - `prune` removes visits past retention.
- [ ] **Step 2–4:** Run (FAIL), implement, run with `telemetry-service`, `telemetry-route`, `orders` tests (PASS).
- [ ] **Step 5:** Commit `feat(server): visits table with source, device and bot flag`.

### Task 3: Daily totals

**Files:** Create `server/src/admin/rollup.ts`. Modify `server/src/services/telemetry.ts`, `server/src/index.ts`. Test: `server/test/admin-rollup.test.ts`.

**Produces:**
```ts
export const FUNNEL_STAGES = ['visited','started','step1','step2','step3','step4','step5','agreed','paypal','paid','downloaded'] as const;
export type FunnelStage = typeof FUNNEL_STAGES[number];
export interface RollupDeps { db: Database.Database; tz: string; paypalEnv: string; retentionDays: number; now?: () => Date }
export class RollupService {
  /** Recomputes the last three local days and any day inside the retention window with no rows; returns the days written. */
  run(): string[];
  rollupDay(day: string): void; // deletes that day's rows, then writes them, in one transaction
}
```
Metrics written per day (dim in brackets): `visitors`, `sessions`, `new_visitors`, `one_page_sessions`, `page_views` [route path from the app's known routes, else `other`], `landings` [same], `sessions_by_source` [source], `sessions_by_device` [device], `started_by_source`, `funnel_stage` [FunnelStage], `wizard_exit_step` [0–5], `orders_by_source`, `revenue_cents_by_source`, `orders_by_device`, `template_confirmed` [templateKey], `errors` [site code], `page_load_ms_p50`, `page_load_ms_p75`, `pdf_generated`, `pdf_failed`. Monthly row: `day = 'YYYY-MM'`, metric `visitors_month`, recomputed for the current and previous month while raw data covers them. Bot sessions are excluded from everything. Source and device for a session come from `telemetry_visits`, else `unknown`. Stage definitions: step N = `[1103]` with `step = N−1`; agreed = `[1301]` with `attested = true`; paypal = `[1302]`; paid = `[2102]` for a paid, non-correction order; downloaded = `[1401]` or `[1403]`. `TelemetryServiceDeps` gains `beforePrune?: () => void`, called at the top of `prune()` inside a try/catch that logs and continues; `index.ts` passes `() => rollup.run()`.

- [ ] **Step 1: Failing tests** (fixtures from stage 1's `admin-fixtures.ts`, extended with `seedVisit`):
  - a seeded day produces the expected value for each metric above (one assertion per metric, small hand-counted fixture).
  - a session without a visit row lands in `sessions_by_source|unknown` exactly once (Review Focus 2).
  - `run()` twice → table contents identical (Review Focus 3).
  - a day inside the window with no rows is filled by `run()`; a day older than retention is left untouched.
  - an event for yesterday inserted after a first `run()` changes yesterday's totals on the next `run()` (Review Focus 4).
  - no value in `dim` matches `/^[vs]_/`, contains `@`, or exceeds 64 characters, and the table has only the five columns.
  - `prune()` calls `beforePrune` before deleting: seed an event at retention + 1 day, call `prune()`, and its day's `sessions` row exists while the raw event is gone.
  - a throwing `beforePrune` does not stop the prune.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5:** Commit `feat(server): permanent daily totals, written ahead of every prune`.

### Task 4: Visitors and Funnel metrics

**Files:** Create `server/src/admin/metrics/visitors.ts`, `server/src/admin/metrics/funnel.ts`. Modify `routes/admin.ts`, `admin/types.ts`, `metrics/overview.ts`, `metrics/orders.ts`. Tests: `server/test/admin-visitors.test.ts`, `admin-funnel.test.ts`.

**Produces:**
```ts
export interface VisitFilter { device?: Device; source?: string }
export interface SourceRow { source: string; label: string; sessions: number; started: number; buyers: number; revenueCents: number }
export interface VisitorsResponse {
  range: RangeKey; fromRollup: boolean; untrackedBefore: string | null; // first local day with any telemetry_visits row, when it falls inside the range
  visitors: Delta; sessions: number; newVisitors: number; returningVisitors: number; pagesPerSession: number | null; medianSessionSeconds: number | null;
  onePageShare: { count: number; of: number }; returningBuyers: { count: number; of: number } | null; // null when fromRollup
  byDay: { day: string; visitors: number; started: number }[];   // for 12m/all: one point per month, visitors = visitors_month
  devices: { device: Device; sessions: number; buyers: number }[];
  hours: number[] | null;                                         // 24 counts in tz; null when fromRollup
  sources: SourceRow[]; campaigns: SourceRow[];
  pages: { path: string; views: number; landings: number; exits: number | null }[];
}
export function visitorsSummary(db, ctx, range: RangeKey, filter: VisitFilter): VisitorsResponse;

export interface FunnelResponse {
  range: '7d' | '30d' | '90d'; stages: { stage: FunnelStage; sessions: number; previous: number | null }[];
  biggestLoss: { from: FunnelStage; to: FunnelStage; lost: number; of: number } | null; // largest share lost, ignoring visited→started
  medianSecondsToPay: number | null; slowestStep: { step: number; medianSeconds: number } | null; draftResumedBuyers: { count: number; of: number };
  checkout: { cancelled: number; failed: number; couponApplied: number; couponRejected: number; paidNotDownloaded: number; opened: number };
  exits: { step: number; left: number; wentBack: number }[];
  offers: { key: string; label: string; clicks: number; buyers: number; averageOrderCents: number | null }[]; // bundle placements and offer cards
}
export function funnelSummary(db, ctx, range: '7d' | '30d' | '90d', filter: VisitFilter, compare: boolean): FunnelResponse;
```
Routes: `GET /api/admin/visitors?range=&device=&source=`, `GET /api/admin/funnel?range=&device=&source=&compare=1` (`12m`/`all` → 400 `BAD_RANGE` for funnel; filters with a rollup range → 400 `FILTER_NEEDS_RAW`). `OverviewResponse` gains `buyersBySource: SourceRow[] | null`; `salesSummary` fills `templates[].confirmed` from `daily_stats` (`template_confirmed`) for `12m` and `all`; `OrderDetailResponse` gains `cameFrom: { sourceLabel: string; device: Device } | null`.

- [ ] **Step 1: Failing tests** — a hand-counted fixture per field; plus:
  - a returning visitor (events in the previous period and this one) counts under `returningVisitors`.
  - device and source filters narrow every number; an unknown filter value → 400.
  - `12m` reads `daily_stats` (`fromRollup: true`, `hours: null`, monthly points) and matches a seeded rollup.
  - range containing days before the first visit row → `untrackedBefore` is that first day (Review Focus 5).
  - funnel stage counts are non-increasing only where the product guarantees it (do **not** assert monotonic; a draft resumer can skip stages) — instead assert each stage against the fixture.
  - `biggestLoss` ignores visited→started and is `null` on an empty database.
  - a session with only a correction is not `paid`.
  - no events → zeros and nulls, no `NaN`.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5:** Commit `feat(server): visitors and funnel metrics`.

### Task 5: Visitors page

**Files:** Create `src/components/admin/pages/visitors-page.tsx`, `src/components/admin/filter-select.tsx`. Modify `admin-app.tsx`, `admin-shell.tsx`, `admin-api.ts`, `api-types.ts`, `pages/overview-page.tsx`, `pages/order-page.tsx`. Test: `src/__test__/admin-visitors.test.tsx`.

- [ ] **Step 1: Failing tests**
  - tiles, per-day chart with two series and a legend, device table, hour bars, sources, campaigns and pages render from a fixture; rates use `formatRate` (so a source with 12 sessions shows "—" for "Bought").
  - choosing a device or source refetches with the filter and writes it to the URL.
  - `fromRollup: true` disables both filters with the note "Filters need visit-level data, which is kept for 90 days." and hides the hours card.
  - `untrackedBefore` set → a note "Traffic source and device are recorded from <date>; earlier visits show as Unknown." (Review Focus 5).
  - the "Don't count this browser" switch reflects and sets `OPTOUT_KEY`.
  - the footnote "Bots and opted-out browsers are left out. Returning buyers are counted per browser." is present.
  - Overview shows the "Where buyers came from" card when `buyersBySource` is non-null; the order page shows "Came from" when `cameFrom` is set.
- [ ] **Step 2–4:** Run (FAIL), implement per the mockup's Visitors layout, run (PASS).
- [ ] **Step 5:** Commit `feat(admin): visitors page`.

### Task 6: Funnel page

**Files:** Create `pages/funnel-page.tsx`, `src/components/admin/funnel-bars.tsx`. Modify `admin-app.tsx`, `admin-shell.tsx`, `admin-api.ts`. Test: `src/__test__/admin-funnel.test.tsx`.

- [ ] **Step 1: Failing tests**
  - eleven rows with plain-language labels ("Visited the site", "Started the wizard", "1 Company done", … "Downloaded or printed"), each with its count and "▼ N% lost"; the `biggestLoss` row is emphasised with text, not colour alone.
  - "Biggest leak" card states the two stage labels, the share and the count; hidden when `null`.
  - speed, checkout detail, exits and offers cards render; an offers row with under 20 clicks shows "—" for "Then bought".
  - only 7d / 30d / 90d are offered; "Compare to previous period" refetches with `compare` and shows previous counts.
  - a fixture where a later stage exceeds an earlier one (draft resumers) renders "—" instead of a negative loss.
- [ ] **Step 2–4:** Run (FAIL), implement per the mockup's Funnel layout, run (PASS).
- [ ] **Step 5:** Commit `feat(admin): funnel page`.

### Task 7: Privacy Policy, docs, verification

**Files:** Modify `src/components/common/privacy-policy.tsx`, `src/constants/business-info.ts`, `CLAUDE.md`, `server/README.md`.

- [ ] **Step 1: Policy.** In the analytics table row and paragraph add: "the website that referred you (its domain name only), any campaign tags in the link you followed, the first page you opened, and whether you are on a phone, tablet or computer". After "kept on our server for up to 90 days and then deleted" add: "Before deletion they are reduced to daily totals (for example, how many visits came from a search engine) that contain no identifier and cannot be traced to a visit; we keep those totals." Bump both policy constants. Run `legal-copy` and `review-attestation` tests.
- [ ] **Step 2: Docs.** `CLAUDE.md`: `[1006]`, `telemetry_visits`, `daily_stats` with the "no identifiers" rule and the "rollup runs inside prune" rule; `server/README.md`: the two tables and endpoints.
- [ ] **Step 3:** Full suites: `npm run api:test`, `cd server && npm run typecheck`, `npm test -- --watchAll=false`, `npm run build`.
- [ ] **Step 4: Local run.** Open `http://localhost:3000/?utm_source=test&utm_medium=plan` in a browser that is not opted out, walk the wizard to Review; in the admin browser see the visit under Campaigns and the funnel stages move. Check the database: `node scripts/query.js --sql "SELECT * FROM telemetry_visits"` has no IP and no URL; `SELECT DISTINCT metric FROM daily_stats` lists the metrics after a restart.
- [ ] **Step 5:** Commit `docs+legal: traffic source and daily totals in the Privacy Policy`; report to the owner. Push, pull request and staging deploy on the owner's word.

---

## Amendments after stage 1 (2026-12-03)

Stage 1 shipped (PR #69) with a few names and rules that differ from what this plan assumed. Where a task above conflicts with this section, this section wins.

- **Pages are flat.** Admin pages live in `src/components/admin/` (no `pages/` folder): `visitors-page.tsx`, `funnel-page.tsx`; `overview-page.tsx` and `order-page.tsx` are the files to modify. Routes go in `admin-app.tsx`; the shell's nav entries for Visitors and Funnel in `admin-shell.tsx` lose their "Coming in stage 2" note and become links.
- **Wiring.** The telemetry service is built in `server/src/index.ts`; the admin area is wired in `server/src/admin/wire.ts` on a **read-only** connection. `RollupService` writes, so it takes the main (writable) connection and is constructed where `TelemetryService` is; the metric modules keep reading through the read-only handle. `AdminCtx { tz; paypalEnv; tiers; now() }` is the context every metric function takes; every "today / N days ago" comes from `ctx.now()` (rollup: its own injectable `now`).
- **Bot detection.** `BOT_UA_PATTERNS` is exported from `server/src/admin/metrics/attention.ts` and used by a per-row user-agent scan in `metrics/overview.ts`. Task 2 moves the list into `visit-classify.ts` (re-exported from `attention.ts` so nothing breaks) and replaces the bare `'bot'` substring with patterns that do not match the phone maker "Cubot" (`'bot/'`, `'bot;'`, `'bot '`, `'googlebot'`, `'bingbot'`, plus the existing others). Task 4 makes Overview's visitor and funnel counts use `telemetry_visits.is_bot` when a session has a visit row and fall back to the user-agent scan only for sessions without one, and a session is a bot session whatever range its bot event falls in.
- **Money and environment helpers.** `capturedOf`, `isPaid(row, env)`, `isCorrectionRow`, `factsOf`, `stateOf` in `server/src/admin/order-facts.ts`; ranges through `rangeBounds` in `server/src/admin/time.ts` (`to` is exclusive). Reuse; never a second copy.
- **Types are mirrored by hand.** Every type added to `server/src/admin/types.ts` is copied into `src/components/admin/api-types.ts` in the same pull request (Task 4 adds server types; Tasks 5 and 6 add the client copies).
- **No user text in a URL.** The device filter is a fixed vocabulary and may be a query parameter. The source filter value comes from referrer hosts and campaign tags, so it is validated against `/^[a-z0-9:._-]{1,80}$/` on both sides and anything else answers 400 `BAD_FILTER`; it may be a query parameter because it holds no personal data.
- **Charts.** `TrendChart` (`@mui/x-charts`, `series: TrendSeries[]`, points `{ day, value: number | null }`) is the only line chart; funnel bars are plain MUI boxes (`funnel-bars.tsx`), not a second chart type. Tests pass `width` because jsdom has no layout.
- **Client conventions.** `adminApi` + `AdminApiError`, `useRange`/`RangePicker`, `StatTile`, `BarTable`, `StatusLabel`, `format.ts` (`formatRate` shows "—" under 20). Page pattern (loading, inline error with "Try again", 401 → sign-in, stale-reply guard with a generation ref) as in `orders-page.tsx`. No dollar amount literal under `src/`, tests included.
- **Telemetry opt-out.** `isOptedOut` / `setOptedOut` / `OPTOUT_KEY` in `src/utils/telemetry-optout.ts`; `isAdminPath` in `src/constants/page-meta.ts`. `[1006]` follows the same two silences as every other event.
- **Order page "Came from".** `cameFrom` is resolved from the same session the timeline uses (the `[2102]` session, else `[1302]`).
- **Sales templates.** `templates[].confirmed` for `12m` / `all` comes from `daily_stats` (`template_confirmed`); for ranges up to `90d` it stays as stage 1 computes it.
- **Policy version.** `POLICIES_LAST_UPDATED` / `POLICIES_VERSION` are set to the day Task 7 is done; the owner re-dates at release if later. The lawyer's look at the new wording comes before production.
- **Jest.** The chart needs the setup already in `src/setupTests.ts` and `package.json` (`transformIgnorePatterns`); do not change them.
