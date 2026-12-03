# Admin Dashboard, Stage 1 (Sign-in, Overview, Sales, Orders) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A private, read-only `/admin` area with password + authenticator sign-in showing Overview, Sales and Orders from data the server already stores, plus template names recorded from now on.

**Architecture:** New `server/src/admin/` module (auth service, read-only metric queries, one Express router under `/api/admin`) reading the existing SQLite file through a read-only connection. A lazy-loaded React chunk under `src/components/admin/` calls it with a session cookie. Nothing in the payment, webhook or telemetry-intake paths changes behaviour except two small additions: `templateKey` on orders and events, and the telemetry opt-out flag.

**Tech Stack:** Express 5, better-sqlite3, zod, `node:crypto` (scrypt, HMAC-SHA1), vitest + supertest; React 19, MUI 7, `@mui/x-charts`, react-router 7, Jest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-02-admin-dashboard-design.md` (read sections 3, 5, 6.1, 6.5, 7, 8 before starting). Stages 2 and 3 have their own plans: `2026-12-02-admin-dashboard-stage-2.md`, `-stage-3.md`.

## Global Constraints

- Read-only: no admin route changes an order, a code, a price or a coupon. All data routes are `GET`.
- Admin not configured (`ADMIN_PASSWORD_HASH` or `ADMIN_TOTP_SECRET` missing) → every `/api/admin/*` route answers 404 and the API still boots.
- Every admin response carries `Cache-Control: no-store`. Nothing admin-related goes into localStorage or sessionStorage except the telemetry opt-out flag.
- Admin handlers never throw into the app: a failing query answers 500 JSON; checkout, webhook and telemetry intake are unaffected.
- No dollar amount literal anywhere under `src/` (code, comments, tests, fixtures): `price-context.test.tsx` fails on one. Fixtures hold cents; assertions format with the same helper the UI uses.
- No new third-party origin: charts and fonts are bundled. No CSP change.
- Style with `sx` and theme tokens; status is always a coloured dot plus a word.
- Days are calendar days in `ADMIN_TIMEZONE` (default `America/Los_Angeles`).
- Paid orders count only when `paypal_env === config.PAYPAL_ENV`; free corrections (`paypal_env = 'none'`, `corrects_order_id` set) are counted separately and never as paid orders, coupon uses or funnel "paid".
- Telemetry: one emit site per code, registry entry first, prop keys allow-listed in both `src/telemetry/codes.ts` and `server/src/telemetry/scrub.ts`. Never emit form values.
- Policy text changes bump `POLICIES_LAST_UPDATED` and `POLICIES_VERSION` together.
- Git: work on a new branch `admin-dashboard-stage-1`. Per the owner's standing rule, commit only once the owner has said commits are allowed for this plan; ask once before Task 1. Never push to `master`, never merge.
- Run `npm test -- --watchAll=false <pattern>` for client tests and `npm run api:test -- <file>` (or `npx vitest run <file>` in `server/`) for server tests.

## Review Focus

1. **Empty database** (fresh install, no orders, no events): every endpoint answers 200 with zeros and nulls, no `NaN`, no division by zero; the UI shows "—". Tests in Tasks 6, 7, 8.
2. **Malformed stored JSON** (`capture_json`, `quote_json`, `client_meta_json` that is null, truncated or of an unexpected shape, as webhook-completed orders and corrections have): the row is still listed with the fields that could be read; no 500. Tests in Tasks 6 and 7.
3. **Local development over http**: the session cookie must not be `Secure` outside production or sign-in silently fails on `localhost:3000`. Test in Task 4.
4. **The API answering HTML** (Apache SPA fallback when the API is down or not yet deployed): the admin client shows "The admin service is unavailable", not a JSON parse crash or an endless spinner. Test in Task 10.
5. **Email search input** with upper case, surrounding spaces, or SQL `LIKE` wildcards (`%`, `_`): matched exactly and case-insensitively, wildcards are literal, and a partial address finds nothing. Test in Task 7.

---

## File Structure

**Server (create)**
- `server/src/admin/password.ts`: scrypt hash and verify.
- `server/src/admin/totp.ts`: RFC 6238 codes, base32, otpauth URI.
- `server/src/admin/auth-service.ts`: sessions, lockout, audit.
- `server/src/admin/time.ts`: time-zone day math and range bounds.
- `server/src/admin/types.ts`: response shapes (mirrored on the client).
- `server/src/admin/order-facts.ts`: tolerant readers of an order row's JSON columns.
- `server/src/admin/metrics/sales.ts`, `orders.ts`, `overview.ts`, `attention.ts`: read-only queries.
- `server/src/routes/admin.ts`: router.
- `server/scripts/admin-setup.js`: prints a password hash and a TOTP secret.
- Tests: `server/test/admin-*.test.ts`, `server/test/admin-fixtures.ts`.

**Server (modify)**: `config.ts`, `db.ts` (migration 5), `app.ts`, `index.ts`, `routes/schemas.ts`, `telemetry/codes.ts`, `telemetry/scrub.ts`, `services/telemetry.ts`, `test/helpers.ts`.

**Client (create)** under `src/components/admin/`: `admin-app.tsx`, `admin-api.ts`, `admin-auth.tsx`, `api-types.ts`, `format.ts`, `sign-in-form.tsx`, `admin-shell.tsx`, `range-picker.tsx`, `stat-tile.tsx`, `status-label.tsx`, `bar-table.tsx`, `trend-chart.tsx`, `attention-panel.tsx`, `pages/overview-page.tsx`, `pages/sales-page.tsx`, `pages/orders-page.tsx`, `pages/order-page.tsx`; `src/utils/telemetry-optout.ts`; tests `src/__test__/admin-*.test.tsx`.

**Client (modify)**: `components/app.tsx`, `constants/page-meta.ts`, `components/common/route-meta.tsx`, `services/telemetry-service.ts`, `services/payments-api.ts`, `telemetry/codes.ts`, `components/wizard/steps/TemplateStep.tsx`, `components/wizard/steps/ReviewStep.tsx`, `components/wizard/PaystubWizard.tsx`, `components/common/privacy-policy.tsx`, `constants/business-info.ts`, `__test__/sitemap.test.ts`, `__test__/page-meta.test.tsx`.

**Docs (modify)**: `CLAUDE.md`, `server/README.md`, `docs/deploy/BACKEND-DEPLOY.md`.

---

### Task 1: Admin configuration

**Files:** Modify `server/src/config.ts`, `server/test/helpers.ts`, `server/src/app.ts`. Test: `server/test/admin-config.test.ts`.

**Interfaces — Produces** on `Config`:
`ADMIN_PASSWORD_HASH?: string`, `ADMIN_TOTP_SECRET?: string`, `ADMIN_SESSION_IDLE_MINUTES: number` (default 30), `ADMIN_SESSION_MAX_HOURS: number` (default 12), `ADMIN_TIMEZONE: string` (default `America/Los_Angeles`), `adminConfigured: boolean`.

- [ ] **Step 1: Failing tests** in `admin-config.test.ts` using `loadConfig({...minimalEnv})`:
  - neither admin variable set → `adminConfigured === false`, no throw.
  - both set and well-formed → `true`.
  - only one set → `adminConfigured === false` and a `console.warn` naming the missing one.
  - `ADMIN_PASSWORD_HASH` not starting with `scrypt$` → `ConfigError` mentioning `ADMIN_PASSWORD_HASH`.
  - `ADMIN_TOTP_SECRET` not matching `/^[A-Z2-7]{32,}$/` → `ConfigError`.
  - `ADMIN_TIMEZONE=Not/AZone` → `ConfigError` (validate with `new Intl.DateTimeFormat('en-US', { timeZone })`).
- [ ] **Step 2:** Run `npx vitest run test/admin-config.test.ts` in `server/`; expect FAIL.
- [ ] **Step 3:** Add the five keys to the zod schema (empty string → `undefined`, like `PAYPAL_WEBHOOK_ID`) and compute `adminConfigured` in `loadConfig`. Add the fields to `testConfig` in `helpers.ts` with `adminConfigured: false` and both secrets `undefined`. In `app.ts` add `admin: config.adminConfigured` to the `/api/health` body.
- [ ] **Step 4:** Run the new test and `npx vitest run test/app.test.ts`; expect PASS.
- [ ] **Step 5:** Commit `feat(server): admin configuration and health flag`.

### Task 2: Password hashing and TOTP

**Files:** Create `server/src/admin/password.ts`, `server/src/admin/totp.ts`. Test: `server/test/admin-crypto.test.ts`.

**Interfaces — Produces:**
```ts
// password.ts — stored form: scrypt$<N>$<r>$<p>$<saltBase64>$<hashBase64>, N=32768 r=8 p=1, 16-byte salt, 64-byte key
export function hashPassword(password: string): string;
export function verifyPassword(password: string, stored: string): boolean; // constant-time; false on any malformed input
// totp.ts — SHA-1, 6 digits, 30 s step
export function generateTotpSecret(): string;                 // 32 base32 chars (20 random bytes)
export function totpAt(secretBase32: string, timeMs: number): string;
/** Returns the matched time step (floor(time/30s) with ±1 tolerance) when `code` is valid and its step is > lastUsedStep; otherwise null. */
export function verifyTotp(secretBase32: string, code: string, nowMs: number, lastUsedStep: number): number | null;
export function otpauthUri(secretBase32: string, account: string, issuer: string): string;
```

- [ ] **Step 1: Failing tests**
  - `verifyPassword('correct horse', hashPassword('correct horse'))` true; wrong password false; `verifyPassword('x', 'garbage')` false; two hashes of one password differ.
  - RFC 6238 vectors with secret `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`: `totpAt(s, 59_000) === '287082'`, `totpAt(s, 1111111109_000) === '081804'`, `totpAt(s, 1234567890_000) === '005924'`.
  - `verifyTotp` accepts the previous and next step's code, rejects two steps away, rejects a non-6-digit string, and returns `null` when the matched step is `<= lastUsedStep` (replay).
  - `otpauthUri(s, 'owner', 'PayStubIssa Admin')` starts with `otpauth://totp/` and contains `secret=` + s and `issuer=PayStubIssa%20Admin`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement with `crypto.scryptSync` (pass `maxmem` high enough for N=32768), `crypto.timingSafeEqual`, `crypto.createHmac('sha1')`. No new dependency.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(server): scrypt password hash and RFC 6238 codes for admin sign-in`.

### Task 3: Sessions, lockout and audit

**Files:** Modify `server/src/db.ts` (append migration 5), `server/src/telemetry/codes.ts`, `server/src/services/telemetry.ts`. Create `server/src/admin/auth-service.ts`. Test: `server/test/admin-auth-service.test.ts`.

**Interfaces — Consumes:** Task 2 functions; `HttpError` from `lib/errors`.

**Produces:**
```sql
-- migration 5
CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ip TEXT, user_agent TEXT);
CREATE TABLE admin_audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, ip TEXT, user_agent TEXT, order_id TEXT);
CREATE INDEX admin_audit_time ON admin_audit (at);
CREATE TABLE admin_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```
```ts
export type AuditEvent = 'login_ok' | 'login_failed' | 'locked_out' | 'logout' | 'order_viewed';
export interface AuditRow { at: string; event: AuditEvent; ip: string | null; userAgent: string | null; orderId: string | null }
export interface AdminAuthDeps { db: Database.Database; passwordHash: string; totpSecret: string; idleMinutes: number; maxHours: number; now?: () => Date; log?: (site: SiteCode, props?: Props) => void }
export class AdminAuthService {
  /** Throws HttpError(401,'ADMIN_SIGN_IN_FAILED') or HttpError(429,'ADMIN_LOCKED'). */
  login(input: { password: string; code: string; ip?: string; userAgent?: string }): { token: string };
  /** True and refreshes last_seen when the token names a live session. */
  check(token: string | undefined): boolean;
  logout(token: string | undefined, who?: { ip?: string; userAgent?: string }): void;
  audit(event: AuditEvent, who?: { ip?: string; userAgent?: string; orderId?: string }): void;
  recentAudit(limit: number): AuditRow[];
  prune(): void; // audit rows older than 90 days, expired sessions
}
```
Server codes (printed, not stored): `ADMIN_LOGIN_OK 2201 admin.login.ok info`, `ADMIN_LOGIN_FAILED 2202 warn`, `ADMIN_LOCKED_OUT 2203 warn`, `ADMIN_LOGOUT 2204 info`, `ADMIN_ORDER_VIEWED 2205 info`. Rules: token = 32 random bytes base64url, stored as SHA-256 hex; one session at a time (login deletes others); idle = `idleMinutes`, absolute = `maxHours`; lockout = 5 `login_failed` from one IP in 15 min → that IP refused for 15 min from its last failure; 30 `login_failed` from all IPs in 60 min → everyone refused for 15 min; last used TOTP step kept in `admin_state` under `totp_last_step`; password and code are both always evaluated so timing does not reveal which was wrong.

- [ ] **Step 1: Failing tests** (in-memory db via `openDatabase(':memory:')`, injected `now`, secret from `generateTotpSecret()`, codes from `totpAt`):
  - right password + right code → token; `check(token)` true; `admin_audit` has `login_ok` with the ip.
  - wrong password, right code → 401; right password, wrong code → 401; same error code and message for both.
  - same valid code used twice → second is 401.
  - 5 failures from ip A → 6th attempt from A is 429 even with correct credentials; ip B still succeeds; A succeeds 15 min later.
  - 30 failures spread over 30 IPs within an hour → a correct sign-in from a new IP is 429.
  - `check` false after `idleMinutes` without use; true if used every 10 min until `maxHours`, then false.
  - second login invalidates the first token; `logout` invalidates and records `logout`.
  - `prune` removes audit rows older than 90 days and keeps newer ones.
  - `telemetry-codes.test.ts` still passes with the new codes; a `TelemetryService.log(S.ADMIN_LOGIN_OK)` call stores **no** row.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. In `services/telemetry.ts` change the persistence rule from `code >= 2100` to `2100 <= code <= 2199` (add `PERSISTED_SERVER_CODE_MAX = 2199`).
- [ ] **Step 4:** Run `npx vitest run test/admin-auth-service.test.ts test/telemetry-codes.test.ts test/telemetry-service.test.ts test/orders.test.ts`; expect PASS (orders.test covers migrating an old database).
- [ ] **Step 5:** Commit `feat(server): admin sessions, lockout and audit trail`.

### Task 4: Admin router and wiring

**Files:** Create `server/src/routes/admin.ts`. Modify `server/src/app.ts`, `server/src/index.ts`, `server/test/helpers.ts`. Test: `server/test/admin-route.test.ts`.

**Interfaces — Consumes:** `AdminAuthService`.

**Produces:**
```ts
export interface AdminCtx { tz: string; paypalEnv: 'sandbox' | 'live'; tiers: PriceTier[]; now: () => Date }
export interface AdminDeps { auth: AdminAuthService; readDb: Database.Database; ctx: AdminCtx; siteOrigins: string[]; secureCookie: boolean; idleMinutes: number }
export function adminRouter(deps: AdminDeps | null): express.Router; // null → every path 404
export const ADMIN_COOKIE = 'psi_admin';
```
`AppDeps` gains `admin: AdminDeps | null`. Routes in this task: `POST /api/admin/auth/login` (body `{password: string 1..200, code: /^\d{6}$/}` → 204 + cookie `psi_admin`; `HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=maxHours`; `Secure` only when `secureCookie`), `POST /api/admin/auth/logout` → 204 and clears the cookie, `GET /api/admin/auth/session` → `{ signedIn: true, env, tz, idleMinutes }` or 401 `ADMIN_SIGNED_OUT`. A `requireAdmin` middleware guards everything not under `/auth`. `POST` requests whose `Origin` header is present and not in `siteOrigins` → 403 `BAD_ORIGIN`. Own `express-rate-limit` (60 requests/min per IP for the router; 10/min for `/auth/login`). A router-level error handler turns anything but `HttpError` into 500 `ADMIN_ERROR`. `Cache-Control: no-store` on all.

- [ ] **Step 1: Failing tests** (supertest; extend `helpers.ts` with `makeAdmin(db, overrides?)` returning `{ deps, password, secret, codeNow() }` and let the existing app factory accept `admin`):
  - `admin: null` → `GET /api/admin/auth/session` and `POST /api/admin/auth/login` are 404 with the app's normal not-found body.
  - login success → 204, `Set-Cookie` has `HttpOnly`, `SameSite=Strict`, `Path=/api/admin`, and **no** `Secure` when `secureCookie: false`; has `Secure` when true (Review Focus 3).
  - session with the cookie → 200 body `{signedIn: true, env: 'sandbox', tz: 'America/Los_Angeles', idleMinutes: 30}`; without → 401.
  - login with `Origin: https://evil.example` → 403; with `Origin` equal to a listed origin → 204.
  - a data route that throws (mount a test-only handler through `deps`) → 500 JSON `ADMIN_ERROR`, and `GET /api/health` and `GET /api/payments/config` still 200.
  - every response has `cache-control: no-store`.
  - an unauthenticated `GET /api/admin/anything` → 401, not 404, when configured.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement the router. Parse the cookie header by hand (no cookie-parser dependency). Mount in `app.ts` after `express.json` and before `/api/payments`. In `index.ts`, when `config.adminConfigured`: build `AdminAuthService`; open `readDb` as `new Database(config.databasePath, { readonly: true })` (for `:memory:` reuse `db`); `siteOrigins` = `https://paystubissa.com`, `https://staging.paystubissa.com`, plus `http://localhost:3000` outside production; `secureCookie = NODE_ENV === 'production'`; call `auth.prune()` at boot and daily on an unref'd timer; close `readDb` on shutdown. Log `admin=on|off` in the listening line.
- [ ] **Step 4:** Run `npx vitest run test/admin-route.test.ts test/app.test.ts`; expect PASS.
- [ ] **Step 5:** Commit `feat(server): /api/admin router with cookie sessions`.

### Task 5: Time-zone day math

**Files:** Create `server/src/admin/time.ts`. Test: `server/test/admin-time.test.ts`.

**Produces:**
```ts
export type RangeKey = 'today' | '7d' | '30d' | '90d' | '12m' | 'all';
export const RANGE_KEYS: readonly RangeKey[];
export function localDay(iso: string, tz: string): string;            // 'YYYY-MM-DD' in tz
export function dayStartUtc(day: string, tz: string): string;         // ISO instant of local midnight
export interface RangeBounds { from: string | null; to: string; prevFrom: string | null; prevTo: string | null; days: string[] } // ISO instants; days = local days covered, oldest first ([] for 'all')
export function rangeBounds(key: RangeKey, now: Date, tz: string): RangeBounds;
export function threeFullMonthsBefore(now: Date, tz: string): { from: string; to: string }; // previous three full calendar months
```
A range of N days = today plus the N−1 local days before it; `12m` = the current month and the 11 before, from the 1st; `all` has `from: null` and no previous period. The previous period is the equally long span ending at `from`.

- [ ] **Step 1: Failing tests** with `tz = 'America/Los_Angeles'`:
  - `localDay('2026-12-02T07:59:59Z')` → `2026-12-01`; `…T08:00:00Z` → `2026-12-02`.
  - `dayStartUtc('2026-07-01')` → `2026-07-01T07:00:00.000Z` (daylight time); `dayStartUtc('2026-12-02')` → `2026-12-02T08:00:00.000Z`.
  - `rangeBounds('7d', new Date('2026-12-02T20:00:00Z'))` → `days` is the seven days `2026-11-26 … 2026-12-02`, `from` = start of Nov 26, `prevFrom` = start of Nov 19, `prevTo === from`.
  - a 30-day range spanning the November 1, 2026 clock change has exactly 30 entries, no duplicate.
  - `threeFullMonthsBefore(new Date('2026-12-02T20:00:00Z'))` → Sep 1 to Dec 1 local midnights.
  - `rangeBounds('all', …)` → `from: null`, `prevFrom: null`, `days: []`.
- [ ] **Step 2–4:** Run (FAIL), implement with `Intl.DateTimeFormat` (`formatToParts`), run (PASS).
- [ ] **Step 5:** Commit `feat(server): time-zone day and range helpers for admin reports`.

### Task 6: Order facts and Sales metrics

**Files:** Create `server/src/admin/types.ts`, `server/src/admin/order-facts.ts`, `server/src/admin/metrics/sales.ts`, `server/test/admin-fixtures.ts`. Modify `server/src/routes/admin.ts`. Test: `server/test/admin-sales.test.ts`.

**Interfaces — Consumes:** `AdminCtx`, `rangeBounds`, `threeFullMonthsBefore`, `localDay`, `OrderRow`.

**Produces:**
```ts
// order-facts.ts — every reader returns null instead of throwing on missing or malformed JSON
export interface OrderFacts { qty: number | null; unitCents: number | null; discountCents: number; templateKey: string | null; termsVersion: string | null; attestedAt: string | null; buyer: { name: string | null; email: string | null } | null; feeCents: number | null; isCorrection: boolean }
export function factsOf(row: OrderRow): OrderFacts;
export type OrderState = 'paid' | 'created' | 'failed' | 'refunded' | 'reversed' | 'disputed' | 'correction';
export function stateOf(row: OrderRow): OrderState; // disputed > reversed > refunded > correction > paid/created/failed
export function isPaid(row: OrderRow, env: string): boolean; // COMPLETED, env match, not a correction

// types.ts
export interface Delta { value: number; previous: number | null }
export interface DayPoint { day: string; value: number; previous: number | null }
export interface NamedCount { key: string; label: string; orders: number; cents: number }
export interface SalesResponse {
  range: RangeKey;
  grossCents: Delta; refundedCents: number; refundedOrders: number; netCents: number; feesCents: number | null;
  paidOrders: Delta; corrections: number; stubs: number; stubsPerOrder: number | null;
  couponDiscountCents: number; couponOrders: number;
  revenueByDay: DayPoint[];
  tiers: NamedCount[];                       // one per ctx.tiers entry, key = minQty, label e.g. '2–4 stubs'
  coupons: NamedCount[];                     // cents = revenue; plus discountCents
  correctionCodes: { issued: number; used: number; expired: number };
  weekdays: { day: 0|1|2|3|4|5|6; orders: number }[]; // 0 = Monday, in tz
  templates: { templateKey: string | null; paid: number; confirmed: number | null }[]; // key null = before tracking by name; confirmed = sessions with [1202] in range, null for ranges over 90d (stage 2 fills those from daily totals)
  dispute: { windowFrom: string; windowTo: string; disputedCents: number; soldCents: number; rate: number | null; thresholdRate: 0.015; disputes: number; reversals: number; refunds: number; refundRate: number | null };
}
export function salesSummary(db: Database.Database, ctx: AdminCtx, range: RangeKey): SalesResponse;
```
Definitions: an order belongs to a range by `captured_at`; gross = sum `captured_cents` of paid orders; refunded = sum `refunded_cents` + `captured_cents` of orders with `reversed_at`, both dated in range; net = gross − refunded; `feesCents` = sum of `feeCents` when **every** paid order in range has one, else `null`; coupon orders = paid orders with `coupon_code`; `discountCents` read from the quote (find the field in `services/pricing.ts`'s quote type); tier = the `ctx.tiers` entry the order's own `qty` falls in; dispute rate = captured cents of orders with `disputed_at` or `reversed_at` inside `threeFullMonthsBefore` ÷ captured cents of paid orders captured in that window, `null` when the denominator is 0; `refundRate` = refunded orders ÷ paid orders in range, `null` under 20 paid orders. `feeCents` path: inspect a real sandbox capture row and `server/test/webhooks.test.ts` fixtures for `seller_receivable_breakdown.paypal_fee.value`; read it from wherever the stored JSON has it, tolerate absence.
Route: `GET /api/admin/sales?range=<RangeKey>` (default `30d`, invalid → 400 `BAD_RANGE`).

- [ ] **Step 1:** Write `admin-fixtures.ts`: `seedOrder(db, partial)` inserting a full `orders` row with sensible defaults (COMPLETED, sandbox, qty 1, unit 899) and helpers `seedCorrection`, `seedEvent(db, {code, sessionId, ts, props, userAgent})`.
- [ ] **Step 2: Failing tests** (`now` fixed at `2026-12-02T20:00:00Z`, `paypalEnv: 'sandbox'`):
  - three paid orders in range (899, 1598 qty 2, 3495 qty 5) + one `paypal_env: 'live'` + one correction + one `CREATED` → `grossCents.value === 5992`, `paidOrders.value === 3`, `corrections === 1`, `stubs === 8`.
  - previous-period order of 899 → `grossCents.previous === 899`.
  - an order captured at `2026-12-02T07:30:00Z` appears under day `2026-12-01` in `revenueByDay`; `revenueByDay.length === 30` for `30d` with zero-filled days.
  - refund of 899 and a reversed 1598 order → `refundedCents === 2497`, `netCents === gross − 2497`.
  - `coupon_code: 'WELCOME10'` paid order and a correction with `coupon_code: 'FIX-ABC'` → `coupons` has only WELCOME10; `couponOrders === 1`.
  - tiers: counts land in `1`, `2`, `5`, `9` buckets with the default table.
  - `templates`: two orders with `client_meta_json.templateKey = 'template-simple'`, one with only `templateId: 3`, three sessions with `[1202] {templateKey:'template-simple'}` and one with `template-modern` → `template-simple` has `paid: 2, confirmed: 3`, `template-modern` has `paid: 0, confirmed: 1`, the `null` row has `paid: 1, confirmed: 0`; for `range=12m` every `confirmed` is `null`.
  - dispute: one disputed 2397 order and 100000 cents sold in Sep–Nov → `rate` ≈ 0.02397; no sales in window → `rate === null`.
  - empty database → all zeros, `stubsPerOrder === null`, `feesCents === null`, no `NaN` anywhere (`JSON.stringify` contains no `null` where a number is required by type, and no `NaN`) (Review Focus 1).
  - a paid order whose `quote_json` is `'{'` and `capture_json` is `null` → still counted in gross and orders; `stubs` ignores it (Review Focus 2).
  - route: 401 without session; 200 with; `?range=bogus` → 400.
- [ ] **Step 3–4:** Run (FAIL), implement (load the range's rows once and aggregate in JS; volumes are small), run (PASS).
- [ ] **Step 5:** Commit `feat(server): admin sales metrics`.

### Task 7: Orders list, search, detail and CSV

**Files:** Create `server/src/admin/metrics/orders.ts`. Modify `routes/admin.ts`, `admin/types.ts`. Test: `server/test/admin-orders.test.ts`.

**Produces:**
```ts
export type OrderFilter = 'all' | 'paid' | 'created' | 'failed' | 'refunded' | 'disputed' | 'corrections' | 'not_downloaded';
export interface OrderListItem { id: string; at: string; stubs: number | null; cents: number; state: OrderState; downloaded: boolean | null } // downloaded null = activity older than retention or unknown
export interface OrdersListResponse { items: OrderListItem[]; nextCursor: string | null } // 50 per page, newest first
export interface TimelineItem { at: string; code: number; text: string }
export interface OrderDetailResponse {
  id: string; state: OrderState; env: string; createdAt: string; capturedAt: string | null;
  cents: number; stubs: number | null; unitCents: number | null; couponCode: string | null; discountCents: number;
  buyer: { name: string | null; email: string | null } | null;
  captureId: string | null; templateKey: string | null; termsVersion: string | null; attestedAt: string | null;
  refundedCents: number | null; refundedAt: string | null; reversedAt: string | null; disputedAt: string | null;
  correctsOrderId: string | null; correctedByOrderIds: string[];
  correctionCodes: { code: string; createdAt: string; expiresAt: string; usedAt: string | null }[];
  timeline: TimelineItem[] | null;   // null when no telemetry remains for the order's session
  webhookEvents: { at: string; eventType: string; outcome: string; cents: number | null }[];
  correctionCommand: string;         // 'node scripts/correction-code.js <id>'
}
export function listOrders(db, ctx, q: { filter: OrderFilter; search?: string; cursor?: string }): OrdersListResponse;
export function orderDetail(db, ctx, id: string): OrderDetailResponse | null;
export function ordersCsv(db, ctx, range: RangeKey): string; // header: order_id,captured_at,status,stubs,amount_cents,coupon,template,refunded_cents — no buyer columns
```
Rules: `search` is trimmed; if it contains `@` it is an email compared with `lower(json_extract(capture_json,'$.payer.email_address')) = lower(?)` (also the `payment_source.paypal.email_address` path), never `LIKE`; otherwise it matches `id = ?` or `capture_id = ?` exactly. Sandbox/live rule as in Global Constraints (`created`/`failed` rows of the other env are hidden too). `downloaded`: find the session of the `[2102]` event whose `orderId` is this order; true when that session has `[1401]` or `[1403]`. `not_downloaded` = paid, captured over 1 hour ago, `downloaded === false`. Timeline text comes from a code→phrase map in this file (e.g. 1101 "Started the wizard", 1103 "Finished step: <name>", 1302 "Opened PayPal", 2102 "Payment captured", 1403 "Downloaded PDF (<pages> pages)"); unknown codes show the event name.
Routes: `GET /api/admin/orders?filter=&q=&cursor=`, `GET /api/admin/orders/:id` (validates with `orderIdParam`; 404 `ORDER_NOT_FOUND`; calls `auth.audit('order_viewed', {orderId, ip, userAgent})`), `GET /api/admin/orders.csv?range=` (`text/csv`, `Content-Disposition: attachment`).

- [ ] **Step 1: Failing tests**
  - list is newest first, 50 per page, `nextCursor` walks to the end without repeats.
  - each filter returns exactly its seeded rows; `corrections` includes the `paypal_env: 'none'` row; other-env rows never appear.
  - search by id, by capture id, by `'  Jordan@Example.com '` (stored `jordan@example.com`) each find the one order; `'jordan@'`, `'%@example.com'`, `'j_rdan@example.com'` find nothing (Review Focus 5).
  - list items have no `buyer` key at all (assert on `Object.keys`).
  - detail of a browser-completed order has buyer name and email; of a webhook-completed order (capture resource only) `buyer === null`; of a correction `buyer === null`, `correctsOrderId` set, and the corrected order lists it in `correctedByOrderIds` (Review Focus 2).
  - timeline: seeded 1101, 1103, 1302, 2102, 1403 events in one session come back in time order with phrases; no events → `timeline === null`, `downloaded === null`.
  - opening detail writes one `order_viewed` audit row with that order id; listing writes none.
  - CSV: first line is the header above; no row contains the buyer email; amounts are integer cents.
  - empty database → `{items: [], nextCursor: null}` (Review Focus 1).
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5:** Commit `feat(server): admin order list, search, detail and CSV`.

### Task 8: Overview and Needs attention

**Files:** Create `server/src/admin/metrics/attention.ts`, `server/src/admin/metrics/overview.ts`. Modify `routes/admin.ts`, `admin/types.ts`. Test: `server/test/admin-overview.test.ts`.

**Produces:**
```ts
export type AttentionLevel = 'critical' | 'serious' | 'warning';
export interface AttentionItem { level: AttentionLevel; key: string; text: string; link: { section: 'orders' | 'sales' | 'operations'; orderId?: string } | null }
export const ATTENTION = { disputeDays: 30, webhookAttentionDays: 7, disputeRate: 0.01, spikeWindowHours: 24, spikeMinCount: 3, spikeFactor: 3, spikeBaselineDays: 14, quietHours: 48, notDownloadedDays: 7, codeExpiryDays: 3, signInFailures24h: 5, lockoutDays: 7 } as const;
export function attentionItems(db, ctx, extra: { webhookConfigured: boolean; audit: AuditRow[] }): AttentionItem[]; // critical first
export const BOT_UA_PATTERNS: readonly string[]; // lower-case substrings: 'bot','crawl','spider','headless','lighthouse','pingdom','uptime','monitor'
export interface OverviewResponse {
  range: RangeKey; attention: AttentionItem[];
  revenueCents: Delta; paidOrders: Delta; visitors: Delta; conversion: { rate: number | null; buyers: number; visitors: number };
  averageOrderCents: number | null; stubsPerOrder: number | null; refundedCents: number; refundedOrders: number;
  revenueByDay: DayPoint[];
  funnel: { stage: 'visited' | 'started' | 'review' | 'paypal' | 'paid'; sessions: number }[];
  latestOrders: OrderListItem[]; // 5
}
export function overview(db, ctx, range: RangeKey, extra): OverviewResponse;
```
Rules implemented in this stage (spec section 7 table): dispute/reversal within 30 days (text `Dispute opened on <local date>, check PayPal's Resolution Center`, link to the order); `[2108]` within 7 days; dispute rate ≥ 1.0%; spikes of `[1404]`, `[2103]`, `[1307]` (last 24 h count > 3 **and** > 3× the daily average of the 14 days before); no completed order in 48 h while the previous 14 days averaged ≥ 1 a day; webhook not configured or a `[2107]` in 7 days; paid-not-downloaded in 7 days; a correction code unused and expiring within 3 days; ≥ 5 `login_failed` in 24 h or any `locked_out` in 7 days. Visitors = distinct `visitor_id` of client events in range whose session has no user agent containing a `BOT_UA_PATTERNS` entry; funnel sessions counted the same way: started = `[1101]`, review = `[1103]` with `step = 4`, paypal = `[1302]`, paid = a `[2102]` whose `orderId` is a paid order (not a correction). Visitor and funnel numbers exist only for ranges up to `90d`; for `12m` and `all` both `visitors` and `funnel` are `null` (so their types above are `Delta | null` and `… | null`, and `conversion.rate` is `null`); the client then shows "Visitor data is kept for 90 days."
Route: `GET /api/admin/overview?range=`; the router passes `webhookConfigured` and `auth.recentAudit(200)`.

- [ ] **Step 1: Failing tests** — one per rule, each with a matching and a just-below-threshold case; plus:
  - a session with user agent `Mozilla/5.0 (compatible; Googlebot/2.1)` is not a visitor and not in the funnel.
  - a session whose only order is a correction (events 1304 + 2105) is not in `paid`.
  - items are ordered critical → serious → warning; an order disputed 31 days ago produces none.
  - `range=12m` → `visitors === null`, `funnel === null`, revenue present.
  - empty database → `attention` contains only "webhook not configured" when `webhookConfigured: false`, else `[]`; `conversion.rate === null` (Review Focus 1).
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5:** Commit `feat(server): admin overview and needs-attention rules`.

### Task 9: Template key on orders and events

**Files:** Modify `server/src/routes/schemas.ts`, `server/src/telemetry/scrub.ts`, `src/telemetry/codes.ts`, `src/components/wizard/steps/TemplateStep.tsx`, `src/components/wizard/steps/ReviewStep.tsx`, `src/components/wizard/PaystubWizard.tsx`. Create `src/utils/template-key.ts`. Tests: `src/__test__/template-key.test.ts`, extend `wizard-telemetry.test.tsx`, `telemetry-codes.test.ts` (both sides), `server/test/telemetry-scrub.test.ts`, `server/test/app.test.ts`.

**Produces:**
```ts
// src/utils/template-key.ts
/** '/configs/template-simple/paystub-config.xml' → 'template-simple'; null when the path has no template-<name> folder. */
export function templateKeyOf(configPath: string | undefined | null): string | null;
```
`templateKey` (string ≤ 64, `/^template-[a-z0-9-]+$/`) added to: the order `meta` zod object; `ALLOW_KEYS` / `ALLOWED_PROP_KEYS`; props of `T.TEMPLATE_SELECTED` and `T.PAYMENT_SUCCEEDED`; and a new `T.TEMPLATE_CONFIRMED = { code: 1202, name: 'template.confirmed', level: 'info', props: ['templateKey'] }` emitted once, in `PaystubWizard.tsx` where the Template step (index 4) is completed, with `templateKeyOf(appSettings.configPath)`. `templateId` stays everywhere it is today.

- [ ] **Step 1: Failing tests**
  - `templateKeyOf` for the path above, for `/configs/template-blue-panels/paystub-config.xml`, for `undefined` and for `/x/y.xml` (null).
  - selecting a template emits `[1201]` with both `templateId` and `templateKey`.
  - completing the Template step without clicking any card emits `[1202]` with `templateKey: 'template-simple'`.
  - the order request's `meta` carries `templateKey`; the server accepts it and stores it in `client_meta_json`; `meta.templateKey: 'Bad Key!'` → 400.
  - `scrubProps({templateKey: 'template-simple'})` keeps it.
- [ ] **Step 2–4:** Run (FAIL), implement, run the touched suites plus `review-attestation` and `review-paid-lock` (PASS).
- [ ] **Step 5:** Commit `feat(templates): orders and analytics carry the template's name`.

### Task 10: Client foundation — route, sign-in, shell, telemetry silence

**Files:** Create `src/components/admin/{admin-app,admin-api,admin-auth,api-types,format,sign-in-form,admin-shell,range-picker,stat-tile,status-label,bar-table}.tsx|ts`, `src/utils/telemetry-optout.ts`. Modify `src/components/app.tsx`, `src/constants/page-meta.ts`, `src/components/common/route-meta.tsx`, `src/services/telemetry-service.ts`, `src/services/payments-api.ts`, `src/__test__/sitemap.test.ts`, `src/__test__/page-meta.test.tsx`. Tests: `src/__test__/admin-shell.test.tsx`, `admin-format.test.ts`, `telemetry-optout.test.ts`.

**Produces:**
```ts
// constants/page-meta.ts
export const PRIVATE_ROUTES: readonly string[] = ['/admin/*'];   // routed, never in the sitemap, always noindex
// pageMetaFor('/admin…') → { meta: { title: `Admin | ${BRAND_NAME}`, description: '' }, canonicalPath: null }

// utils/telemetry-optout.ts
export const OPTOUT_KEY = 'paystubissa.telemetry.optout';
export function isOptedOut(): boolean; export function setOptedOut(on: boolean): void;

// admin/api-types.ts — copies of the server's RangeKey, Delta, DayPoint, NamedCount, SalesResponse, OrderListItem, OrdersListResponse, OrderDetailResponse, OverviewResponse, AttentionItem, OrderState
// admin/admin-api.ts
export class AdminApiError extends Error { constructor(message: string, public code: string, public status: number) }
export const adminApi: {
  session(): Promise<{ signedIn: true; env: 'sandbox' | 'live'; tz: string; idleMinutes: number } | null>; // null on 401 and on 404 (admin not configured)
  login(password: string, code: string): Promise<void>; logout(): Promise<void>;
  overview(range: RangeKey): Promise<OverviewResponse>; sales(range: RangeKey): Promise<SalesResponse>;
  orders(q: { filter: string; q?: string; cursor?: string }): Promise<OrdersListResponse>; order(id: string): Promise<OrderDetailResponse>;
  ordersCsvUrl(range: RangeKey): string;
};
// admin/admin-auth.tsx
export function AdminAuthProvider(props: { children: React.ReactNode }): JSX.Element;
export function useAdminAuth(): { status: 'loading' | 'signedOut' | 'signedIn' | 'unavailable'; env?: string; tz?: string; login(p: string, c: string): Promise<void>; logout(): Promise<void>; onUnauthorized(): void };
// admin/format.ts
export function formatCents(cents: number | null | undefined, currency?: string): string; // Intl.NumberFormat; '—' for null
export function formatRate(numerator: number, denominator: number, minDenominator?: number): string; // '—' under 20 by default, else one decimal percent
export function formatDelta(d: { value: number; previous: number | null }): { text: string; direction: 'up' | 'down' | 'flat' } | null;
export function formatWhen(iso: string, tz: string): string;
// admin/range-picker.tsx
export function useRange(defaultKey?: RangeKey): [RangeKey, (k: RangeKey) => void]; // stored in ?range=
export function RangePicker(props: { options: RangeKey[]; value: RangeKey; onChange(k: RangeKey): void }): JSX.Element;
// admin/admin-app.tsx — default export; routes: index → Overview, 'sales', 'orders', 'orders/:id'; unknown → Overview
```
Behaviour: `app.tsx` adds `<Route path="/admin/*" element={<Suspense fallback={null}><AdminApp /></Suspense>} />` with `const AdminApp = React.lazy(() => import('./admin/admin-app'))`, and hides `AppHeader`/`AppFooter` when the path starts with `/admin`. `admin-api` sends `credentials: 'same-origin'`; a non-JSON answer throws `AdminApiError(…, 'UNAVAILABLE', status)` with message "The admin service is unavailable."; a 401 on a data call invokes `onUnauthorized`. `TelemetryService.emit` returns early when `isOptedOut()` or `window.location.pathname` starts with `/admin`; `payments-api.ts` omits both telemetry headers when `isOptedOut()`. A successful `login` calls `setOptedOut(true)`. The shell is the mockup's left navigation (Overview, Sales, Orders; Visitors, Funnel, Operations listed disabled with "Coming in stage 2 / 3"), an environment badge, "Sign out", and collapses to a top bar under the `md` breakpoint.

- [ ] **Step 1: Failing tests**
  - `/admin` with `session()` → null renders the sign-in form (password field, 6-digit code field with `inputMode="numeric"` and `autoComplete="one-time-code"`), and no public header or footer.
  - submitting calls `login`; on success the shell and Overview heading appear and `localStorage[OPTOUT_KEY]` is set; on `AdminApiError` 401 shows "Sign-in failed. Check your password and code."; on 429 shows "Too many attempts. Try again in 15 minutes."
  - `fetch` answering `text/html` 200 → the page shows "The admin service is unavailable." (Review Focus 4).
  - a data call answering 401 returns the screen to the sign-in form.
  - `RouteMeta` at `/admin/orders` sets `meta[name="robots"]` to `noindex` and title starting `Admin`.
  - sitemap test and page-meta test pass with routes filtered by `PRIVATE_ROUTES`; add an assertion that `/admin` is **not** in `sitemap.xml` and `robots.txt` does not contain `admin`.
  - `telemetry.emit` queues nothing when the path is `/admin/sales`, nothing when opted out, and one event otherwise; `payments-api` request headers lack `X-Telemetry-Session` when opted out.
  - `formatCents(123456)` equals `new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(1234.56)`; `formatCents(null) === '—'`; `formatRate(3, 19) === '—'`; `formatRate(1, 20) === '5.0%'`.
- [ ] **Step 2–4:** Run (FAIL), implement, run these plus `route-telemetry`, `telemetry-service`, `price-context` (PASS).
- [ ] **Step 5:** Commit `feat(admin): private /admin route, sign-in and shell`.

### Task 11: Overview page

**Files:** Create `src/components/admin/{trend-chart,attention-panel}.tsx`, `pages/overview-page.tsx`. Modify `package.json` (add `@mui/x-charts`). Test: `src/__test__/admin-overview.test.tsx`.

**Produces:** `TrendChart(props: { series: { label: string; points: DayPoint[]; muted?: boolean }[]; format(v: number): string; height?: number })` — a line chart, one y-axis, crosshair tooltip, legend only when two series; `AttentionPanel(props: { items: AttentionItem[] })`.

- [ ] **Step 1:** `npm install @mui/x-charts` and confirm `npm test -- --watchAll=false admin-shell` and `npm run build` still pass. If the library cannot be made to work with React 19 / MUI 7 / CRA's Jest, write `TrendChart` as hand-drawn SVG instead (the mockup's `line()` function is a working reference) and remove the dependency.
- [ ] **Step 2: Failing tests** (mock `adminApi.overview` with a fixture in cents):
  - six tiles render with values from the fixture formatted by `formatCents` / `formatRate`; a `Delta` with `previous: null` shows no arrow.
  - attention items render in order, each with its level word ("Critical", "Serious", "Warning") as text, and an item with `link.orderId` links to `/admin/orders/<id>`.
  - empty `attention` → "Nothing needs attention."
  - `visitors: null` and `funnel: null` → those two cards show "Visitor data is kept for 90 days."
  - the latest-orders rows link to their order pages and show a status word.
  - changing the range chip calls `adminApi.overview` with the new key and updates `?range=`.
  - a rejected fetch shows an inline error with a "Try again" button.
- [ ] **Step 3–4:** Run (FAIL), implement following the mockup's Overview layout (the "Where buyers came from" card is stage 2), run (PASS).
- [ ] **Step 5:** Commit `feat(admin): overview page`.

### Task 12: Sales page

**Files:** Create `pages/sales-page.tsx`. Test: `src/__test__/admin-sales.test.tsx`.

- [ ] **Step 1: Failing tests** (mock `adminApi.sales`):
  - tiles: gross, refunded/reversed, net (label "before PayPal fees" when `feesCents === null`, otherwise a "PayPal fees" line), paid orders "+ N free corrections", stubs, coupon discounts.
  - `TrendChart` receives two series ("This period", "Previous period") when previous values exist, one otherwise.
  - Risk card shows the rate, the text "1.5%" threshold line, the sentence "Estimate. PayPal's Resolution Center is the authority.", and "—" when `rate === null`.
  - tiers, coupons, weekdays render as `BarTable`s; correction codes show issued / used / expired.
  - templates: a row per `templateKey` with the display title looked up from `/configs/template-configs.json` (fetch mocked), "Confirmed" and "Paid" columns (confirmed shows "—" when `null`), gallery templates with no row listed under "Not chosen in this period", a final row "Before tracking by name" for `null`, and when there are no named rows the note "Template names are recorded from this release on."
  - "Export CSV" is a link to `adminApi.ordersCsvUrl(range)`.
  - ranges offered: 7d, 30d, 90d, 12m, all.
- [ ] **Step 2–4:** Run (FAIL), implement per the mockup's Sales layout, run (PASS).
- [ ] **Step 5:** Commit `feat(admin): sales page`.

### Task 13: Orders list and order page

**Files:** Create `pages/orders-page.tsx`, `pages/order-page.tsx`. Test: `src/__test__/admin-orders.test.tsx`.

- [ ] **Step 1: Failing tests** (mock `adminApi.orders` / `order`):
  - the list renders date, short id, stubs, amount, status word; no element contains an `@`.
  - typing in the search box and pressing Enter calls `orders({filter, q})`; each filter chip calls with its filter; "Load more" passes `nextCursor`; empty result shows "No orders match."
  - the order page shows the buyer line when `buyer` is set and "Buyer not recorded; see PayPal" with the capture id when `null`.
  - amount line reads `<stubs> stubs × <unit> = <total>` built with `formatCents`.
  - `timeline: null` → "Activity details are kept for 90 days."; otherwise items in order with local times.
  - a correction shows a link to the order it corrects; a corrected order lists its correction orders and codes.
  - a disputed order shows "Dispute opened on <date>, check PayPal's Resolution Center".
  - the correction command is shown in monospace with a "Copy" button that calls `navigator.clipboard.writeText` with `correctionCommand`.
  - an unknown id (API 404) shows "Order not found" and a link back to the list.
- [ ] **Step 2–4:** Run (FAIL), implement per the mockup's Orders layout (list and detail are separate routes; on wide screens the list may stay beside the detail), run (PASS).
- [ ] **Step 5:** Commit `feat(admin): orders list and order page`.

### Task 14: Setup script, Privacy Policy, documentation

**Files:** Create `server/scripts/admin-setup.js`. Modify `src/components/common/privacy-policy.tsx`, `src/constants/business-info.ts`, `CLAUDE.md`, `server/README.md`, `docs/deploy/BACKEND-DEPLOY.md`. Test: `server/test/admin-setup-script.test.ts`; existing `legal-copy.test.tsx`.

- [ ] **Step 1: Failing test:** `require('../scripts/admin-setup.js')` exports `makeHash(password)` and `makeSecret()`; `verifyPassword('pw', makeHash('pw'))` is true and `verifyTotp(makeSecret(), totpAt(sameSecret, t), t, 0)` is non-null. (The script is plain CommonJS and self-contained like `query.js`, so it runs on a dist-only deploy; this test keeps its format in step with `password.ts`.)
- [ ] **Step 2:** Implement. Run as `node scripts/admin-setup.js`: prompts for the password twice without echo (minimum 12 characters), then prints `ADMIN_PASSWORD_HASH=…`, `ADMIN_TOTP_SECRET=…`, the `otpauth://` address, and three lines of instructions (paste into `server/.env`, add the secret to an authenticator app, `pm2 reload … --update-env`). It writes no file.
- [ ] **Step 3: Privacy Policy.** In the analytics paragraph replace "it is not linked to your name or email." with: "it is not linked to your name or email unless you make a purchase. An order is then associated with the activity of the visit it was made in, so that we can see what happened if you ask us for help." In the same paragraph's list and in the orders row of the data table, add "the name of the template you chose". Set `POLICIES_LAST_UPDATED` and `POLICIES_VERSION` to the release date. Run `npm test -- --watchAll=false legal-copy review-attestation`.
- [ ] **Step 4: Docs.** `CLAUDE.md`: a new "Admin dashboard" section (route, `PRIVATE_ROUTES`, read-only rule, sign-in env vars, audit table, opt-out flag, `templateKey`, "no dollar literals in admin tests"), routing bullet updated. `server/README.md`: admin endpoints and `admin-setup.js`. `BACKEND-DEPLOY.md`: a numbered "Admin dashboard" section (run setup script on the VPS, edit `.env`, reload, check `/api/health` shows `"admin":true`, optional `X-Robots-Tag` Apache line, how to rotate the password or secret, what to do when locked out).
- [ ] **Step 5:** Commit `docs+legal: admin setup, policy wording for order activity, deploy steps`.

### Task 15: Whole-stage verification

- [ ] **Step 1:** `npm run api:test` → all pass. `cd server && npm run typecheck` → clean.
- [ ] **Step 2:** `npm test -- --watchAll=false` → all pass (includes sitemap, page-meta, price-context, legal-copy).
- [ ] **Step 3:** `npm run build` → succeeds; confirm the admin code is in its own chunk (the main bundle does not contain the string `ADMIN_SIGNED_OUT`).
- [ ] **Step 4: Local run.** Generate credentials with the setup script into `server/.env`, `npm run api` and `npm start`, open `http://localhost:3000/admin`: sign in; wrong code five times shows the lockout message; make a sandbox purchase in another browser profile and see it on Overview, Sales and Orders within a minute; open the order (buyer shown, timeline shown); search by the sandbox buyer email; download the CSV; sign out. Check a phone-width window.
- [ ] **Step 5:** Report results to the owner. Pushing the branch, opening the pull request and deploying to staging happen only on the owner's word; the lawyer's look at the new policy sentence comes before production.
