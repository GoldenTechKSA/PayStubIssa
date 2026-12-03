# Admin Dashboard, Stage 3 (Operations) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the Operations section: API speed and error rate, checkout and PDF health, top errors, webhook events, server resources, sign-in log.

**Architecture:** A small in-memory request counter flushed once a minute into `api_request_stats`; boot and job-run markers; one read-only metrics module and one page on stage 1's router and shell.

**Tech Stack:** as stage 1.

**Spec:** `docs/superpowers/specs/2026-12-02-admin-dashboard-design.md` sections 6.4, 7 (Operations, attention table), 8. **Prerequisite:** stages 1 and 2 merged.

## Global Constraints

Stage 1's Global Constraints apply. In addition:

- Request timing stores a route **pattern** (`/api/payments/orders/:id/capture`), a status class and durations. Never an IP address, a path parameter, a query string or an id.
- `/api/admin/*` and `/api/health` are not measured.
- The timing middleware must not be able to fail a request: all of its work is in try/catch, and the flush runs on an unref'd timer outside the request.
- `api_request_stats` is kept 30 days.
- Intake counters store counts only, never the scrubbed keys or values.
- Branch `admin-dashboard-stage-3`; commits only with the owner's go-ahead.

## Review Focus

1. **Requests that never match a route** (scanners probing `/api/wp-login.php`, thousands of distinct paths): all recorded under one pattern `unmatched`, so the table cannot grow without bound. Test in Task 1.
2. **Process killed between flushes** (PM2 reload on every deploy): at most one minute of counts is lost, and the flush on `SIGTERM` saves the rest. Test in Task 1.
3. **A platform without `fs.statfs`, or a `:memory:` database**: disk and database size come back as `null` and the page shows "—". Test in Task 2.
4. **Quiet periods** (no requests for an hour): charts show zeros, not gaps misread as an outage, and percentiles are `null`, not 0. Tests in Tasks 2 and 3.
5. **An error message that is very long or contains markup**: grouped by its first 120 characters and rendered as text. Tests in Tasks 2 and 3.

---

### Task 1: Request timing, intake counters, process markers

**Files:** Modify `server/src/db.ts` (migration 7), `server/src/app.ts`, `server/src/index.ts`, `server/src/routes/telemetry.ts`, `server/src/services/telemetry.ts`, `server/src/admin/rollup.ts`. Create `server/src/admin/request-stats.ts`, `server/src/admin/job-runs.ts`. Tests: `server/test/request-stats.test.ts`, `job-runs.test.ts`.

**Produces:**
```sql
-- migration 7
CREATE TABLE api_request_stats (minute TEXT NOT NULL, route TEXT NOT NULL, status_class TEXT NOT NULL, count INTEGER NOT NULL, sum_ms REAL NOT NULL, max_ms REAL NOT NULL, buckets_json TEXT NOT NULL, PRIMARY KEY (minute, route, status_class));
CREATE TABLE process_starts (at TEXT PRIMARY KEY);
CREATE TABLE job_runs (id INTEGER PRIMARY KEY, job TEXT NOT NULL, at TEXT NOT NULL, detail TEXT);
CREATE INDEX job_runs_job ON job_runs (job, at);
```
```ts
// request-stats.ts
export const BUCKET_EDGES_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const; // last bucket = above 5000
export class RequestStats {
  constructor(deps: { db: Database.Database; now?: () => Date });
  middleware(): express.RequestHandler;    // records on res 'finish'; route = req.baseUrl + req.route.path, or 'unmatched'
  flush(): void;                           // upsert-adds the in-memory minute buckets, then clears them
  start(): void; stop(): void;             // 60 s unref'd timer; stop() flushes
  prune(): void;                           // rows older than 30 days
}
export function percentile(edges: readonly number[], buckets: number[], p: number): number | null; // upper edge of the bucket holding the p-th request
// job-runs.ts
export function recordJob(db: Database.Database, job: 'telemetry_prune' | 'orders_prune' | 'rollup' | 'request_stats_prune', detail?: string, now?: Date): void;
export function lastJob(db: Database.Database, job: string): { at: string; detail: string | null } | null;
```
Status classes: `2xx`, `3xx`, `4xx`, `5xx`. `AppDeps` gains `requestStats?: RequestStats`; the middleware is the first `app.use`. `index.ts` inserts a `process_starts` row at boot, starts and stops `RequestStats`, and records job runs after each prune and rollup (`detail` = rows deleted or days written). Intake counters: `TelemetryService` keeps in-memory counts of `[2002]` and `[2003]`; the rollup writes them to `daily_stats` as `telemetry_batches_rejected` and `telemetry_scrubbed` for the current day (added to the stored value) and resets them.

- [ ] **Step 1: Failing tests**
  - three requests to `/api/payments/config` and one to `/api/payments/orders/ABC/capture` then `flush()` → two rows, the second with route `/api/payments/orders/:id/capture`; no row contains `ABC`.
  - `/api/wp-login.php` and `/api/x/y/z` both land in `unmatched` (Review Focus 1).
  - `/api/health` and `/api/admin/auth/session` produce no row.
  - two flushes in the same minute add up in one row (upsert).
  - `stop()` flushes pending counts (Review Focus 2).
  - a `db` that throws on write does not make a request fail: the response is still 200.
  - `percentile(BUCKET_EDGES_MS, [0,0,10,0,0,0,0,0,0,0], 0.5) === 50`; all-zero buckets → `null`.
  - `recordJob` / `lastJob` round-trip; `process_starts` gains a row per boot.
  - intake counters reach `daily_stats` and are not double-counted by a second rollup.
- [ ] **Step 2–4:** Run (FAIL), implement, run with `app`, `telemetry-route`, `webhooks`, `admin-rollup` tests (PASS).
- [ ] **Step 5:** Commit `feat(server): aggregate request timing, job markers and intake counters`.

### Task 2: Operations metrics and remaining attention rules

**Files:** Create `server/src/admin/metrics/operations.ts`. Modify `routes/admin.ts`, `admin/types.ts`, `metrics/attention.ts`. Test: `server/test/admin-operations.test.ts`.

**Produces:**
```ts
export type OpsRange = '24h' | '7d' | '30d';
export interface OperationsResponse {
  range: OpsRange;
  api: { startedAt: string; restarts: number; requests: number; errors5xx: number; errorRate: number | null; p50Ms: number | null; p95Ms: number | null };
  paypal: { env: 'sandbox' | 'live'; webhookConfigured: boolean; lastWebhookAt: string | null };
  pageLoad: { p50Ms: number | null; p75Ms: number | null; samples: number };
  storage: { databaseBytes: number | null; diskUsedShare: number | null; processRssBytes: number };
  errorsOverTime: { at: string; browser: number; server: number }[];   // hourly for 24h, daily otherwise, zero-filled
  checkout: { ordersStarted: number; captured: number; captureFailed: number; createFailed: number; buttonsFailed: number; pdfGenerated: number; pdfFailed: number; pdfFailedAboveNormal: boolean; mismatchShown: number };
  topErrors: { code: number; name: string; message: string; count: number; sessions: number; lastAt: string }[]; // top 20; message = first 120 chars
  webhookEvents: { at: string; eventType: string; outcome: string; cents: number | null }[];                      // latest 20
  intake: { webhookRejected: number; batchesRejected: number; scrubbed: number };
  audit: AuditRow[];                                                                                              // latest 20
  retention: { oldestTelemetryDay: string | null; oldestOrderAt: string | null; lastPrune: string | null; lastRollup: string | null };
  slowRoutes: { route: string; requests: number; p95Ms: number | null; errors5xx: number }[];
}
export function operationsSummary(db, ctx, range: OpsRange, extra: { webhookConfigured: boolean; audit: AuditRow[]; databasePath: string }): OperationsResponse;
```
Route: `GET /api/admin/operations?range=`. Attention additions: Serious when the API 5xx rate over the last hour is above 5% with at least 20 requests; Warning when `diskUsedShare > 0.8`; Warning when more than one process start in the last 24 h that is not within 5 minutes of another (a crash loop rather than a deploy) (as built: a Warning at 4 or more restart events in 24 hours, where starts within 5 minutes of an event's first start count as one event).

- [ ] **Step 1: Failing tests** — a hand-counted fixture per field; plus:
  - `:memory:` path and a stubbed failing `statfs` → `databaseBytes: null`, `diskUsedShare: null` (Review Focus 3).
  - no request rows → `errorRate: null`, `p50Ms: null`, `errorsOverTime` has 24 zero entries for `24h` (Review Focus 4).
  - two `[1901]` events whose 500-character messages share their first 120 characters group into one row whose `message` is 120 characters long (Review Focus 5).
  - each new attention rule has a matching and a just-below case; five boots within five minutes (a deploy retry) raise nothing.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5:** Commit `feat(server): operations metrics and health attention rules`.

### Task 3: Operations page

**Files:** Create `src/components/admin/pages/operations-page.tsx`. Modify `admin-app.tsx`, `admin-shell.tsx`, `admin-api.ts`, `api-types.ts`, `format.ts`. Test: `src/__test__/admin-operations.test.tsx`.

**Produces:** `formatBytes(n: number | null): string`, `formatMs(n: number | null): string` (`'—'` for null; under 1000 as `84 ms`, otherwise seconds with one decimal).

- [ ] **Step 1: Failing tests**
  - six status tiles render; null speed, disk and database values show "—" (Review Focus 3, 4).
  - the API tile reads "Running since <time>" and shows "N restarts in this period" when above 0.
  - errors chart has two series with a legend ("In the browser", "On the server").
  - checkout health lists every count; `pdfFailedAboveNormal` adds the words "above normal".
  - top errors show `[code]`, name and message; a message containing `<img src=x onerror=alert(1)>` appears as literal text and creates no `img` element (Review Focus 5).
  - webhook events, intake counters, slow routes and the sign-in log (time, event in words, IP, browser) render; an `order_viewed` row links to that order.
  - retention card shows the four facts with "—" for null.
  - ranges offered: 24 hours, 7 days, 30 days.
- [ ] **Step 2–4:** Run (FAIL), implement per the mockup's Operations layout, run (PASS).
- [ ] **Step 5:** Commit `feat(admin): operations page`.

### Task 4: Policy line, docs, verification

- [ ] **Step 1: Policy.** In the server-logs paragraph of `privacy-policy.tsx`, after "browser type", add a sentence: "We also measure how long the server takes to answer, as totals per minute that contain no address and no identifier." (as built, the published sentence is: "We also measure how long the server takes to answer requests, as totals per minute and per hour that contain no IP address and no identifier.") Bump both policy constants; run `legal-copy` and `review-attestation` tests.
- [ ] **Step 2: Docs.** `CLAUDE.md`: request-timing rules (pattern only, `unmatched`, 30 days), `job_runs`, `process_starts`. `server/README.md`: the tables and the endpoint. `BACKEND-DEPLOY.md`: note that a deploy shows as one restart.
- [ ] **Step 3:** Full suites: `npm run api:test`, `cd server && npm run typecheck`, `npm test -- --watchAll=false`, `npm run build`.
- [ ] **Step 4: Local run.** Use the site for a few minutes, wait one minute, open Operations: request counts and speeds appear; stop and start the API and see one restart; `node scripts/query.js --sql "SELECT DISTINCT route FROM api_request_stats"` lists patterns only.
- [ ] **Step 5:** Commit `docs+legal: request timing in the Privacy Policy`; report to the owner. Push, pull request and staging deploy on the owner's word.

---

## Amendments after stages 1 and 2 (2026-12-03)

Stages 1 and 2 shipped (PR #69, PR #70) with names and rules that differ from what this plan assumed. Where a task above conflicts with this section, this section wins.

- **Migration number.** Migrations 6 (`telemetry_visits`, `daily_stats`) and 7 (indexes on `telemetry_events`) exist. This stage's tables are **migration 8**.
- **Pages are flat.** `src/components/admin/operations-page.tsx` (no `pages/` folder). Routes in `admin-app.tsx`; the shell's Operations nav entry in `admin-shell.tsx` loses its "soon" note and becomes a link.
- **Wiring.** `TelemetryService`, `RollupService` and the timers are built and started in `server/src/index.ts` (`startPruneTimer`, `startHourlyRollup`); the admin area is wired in `server/src/admin/wire.ts` on a **read-only** connection. `RequestStats` and `recordJob` write, so they take the main (writable) connection; `operations.ts` reads through the read-only handle. `AdminCtx { tz; paypalEnv; tiers; now(); rawEventLimit }` is the context every metric function takes; every "now / N hours ago" comes from `ctx.now()`.
- **The roll-up as built.** `RollupService.run()` gates itself to once an hour, writes each day in its own transaction by **deleting that day's rows and inserting them again**, freezes days at or before the prune watermark, and catches errors per day. The intake counters therefore cannot be "added to the stored value" inside the day rewrite. Instead: `TelemetryService` keeps the two in-memory counts; a small function (in `request-stats.ts` or a sibling) upsert-adds them to `daily_stats` under `telemetry_batches_rejected` and `telemetry_scrubbed` (`dim` `''`) for the current local day and resets them, called from the same once-a-minute flush as the request counters and from `stop()`. `rollupDay`'s delete must leave these two metrics alone (a named constant listing "additive metrics" that the day rewrite never deletes or writes), and the freeze/watermark rules do not apply to them. Test: a roll-up run after a flush does not remove or double the counts.
- **Job markers.** `recordJob('rollup', …)` only when a run actually did work (not when the hourly gate skipped it); `recordJob('telemetry_prune' | 'orders_prune' | 'request_stats_prune', …)` after each. `job_runs` is pruned to 90 days in the same pass as `api_request_stats` (30 days) and `process_starts` (90 days). A failing `recordJob` never throws into its caller.
- **Never block or fail a request.** The timing middleware is the first `app.use`, ahead of the webhook route (whose body must stay byte-for-byte untouched: the middleware reads no body), does all work in try/catch on `res` `'finish'`, and keeps at most one in-memory entry per (route pattern, status class): the key space is bounded by the app's routes plus `unmatched`. Route pattern = `req.baseUrl + req.route.path` when a route matched, else `unmatched`; never `req.originalUrl`, `req.path` or `req.url`.
- **Reading events cheaply.** Operations reads `telemetry_events` only through SQL aggregates that use the existing indexes (`(code, ts)`, `(ts)`, `(session_id, ts)`); it never loads a window's rows into JS (stage 2's lesson: admin requests share the event loop with checkout). Ranges are at most 30 days. Page-load percentiles come from an SQL `ORDER BY … LIMIT 1 OFFSET` or from bucketed counts, not from sorting in JS.
- **Existing helpers to reuse; never a second copy.** `capturedOf`, `isPaid`, `isCorrectionRow` (`server/src/admin/order-facts.ts`); `rangeBounds`, `localDay`, `dayStartUtc`, `dayClock` (`server/src/admin/time.ts`); `BOT_UA_PATTERNS` / `isBotUa` (`visit-classify.ts`); the attention rules and their severity shape in `metrics/attention.ts`; the audit log and `AuditRow` from stage 1's auth module; the telemetry code registries (`src/telemetry/codes.ts`, `server/src/telemetry/codes.ts`) for code names — verify every code number this plan mentions (`[1901]`, `[2002]`, `[2003]`, the checkout and PDF codes) against the registries and use the registry's numbers if they differ.
- **Types are mirrored by hand.** Every type added to `server/src/admin/types.ts` is copied into `src/components/admin/api-types.ts` in Task 3, unions spelled out.
- **Client conventions.** `adminApi` + `AdminApiError`, `useRange`/`RangePicker` (this page offers `24h`, `7d`, `30d` only; any other range in the URL falls back to the default without a request), `StatTile`, `BarTable`, `StatusLabel`, `TrendChart` (the only line chart; two series get a legend), `format.ts` (`formatRate` shows "—" under 20). Page pattern (loading skeleton, inline error with "Try again", 401 → sign-in, stale-reply guard with a generation ref) as in `visitors-page.tsx`. No dollar amount literal under `src/`, tests included. Error messages, route patterns, user agents and event types are rendered as React text only.
- **Sign-in log.** The audit rows already hold IP address and user agent (disclosed in the Privacy Policy since stage 1); the page shows them only inside the admin area and they appear in no other response.
- **Policy.** `POLICIES_LAST_UPDATED` / `POLICIES_VERSION` are set to the day Task 4 is done. The new sentence must be literally true of the table as built (columns: minute, route pattern, status class, counts and durations). The lawyer's look comes before production.
- **Deploy guide.** Commands are run as the deploy user (`paystubissa`), never root; keep that warning intact.
- **Jest.** Do not change `src/setupTests.ts` or the Jest config in `package.json`.
