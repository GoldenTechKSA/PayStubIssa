# PayStubIssa API (`server/`)

Phase 1 backend: server-authoritative PayPal checkout, an orders ledger, and signed
unlock tokens. See [docs/BACKEND-PLAN.md](../docs/BACKEND-PLAN.md) for the full plan.

Express 5 + TypeScript, SQLite (better-sqlite3), zod, jsonwebtoken. Self-contained:
its own `package.json`, independent of the CRA app at the repo root.

## Run locally

```bash
cd server
cp .env.example .env        # fill in PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET (sandbox) and JWT_SECRET
npm install
npm run dev                 # http://127.0.0.1:4000, restarts on change
```

From the repo root, `npm run api` does the same, and `npm start` for the React app
proxies `/api/*` to port 4000 (`"proxy"` in the root package.json), so the wizard's
Review step talks to this server with no CORS or extra config.

Generate a JWT secret:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Other scripts: `npm test` (vitest, no network), `npm run typecheck`, `npm run build`
(to `dist/`), `npm start` (runs `dist/`).

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Liveness: env, PayPal env, uptime |
| GET | `/api/payments/config` | Public client config: PayPal client id + env, currency, unit price, max qty |
| POST | `/api/payments/quote` | Price a cart `{ items: [{ type: "paystub", qty }], couponCode? }` |
| POST | `/api/payments/orders` | Quote the cart, create the PayPal order, record it. Returns `{ orderId, quote }` |
| POST | `/api/payments/orders/:id/capture` | Capture at PayPal, verify status + amount, mark COMPLETED, return `{ token, expiresAt, quote }` |
| POST | `/api/payments/unlock/verify` | Validate an unlock token and that its order completed |
| POST | `/api/telemetry` | Store a batch of anonymous client events (`204`); see Telemetry below |
| POST | `/api/admin/auth/login` | Admin sign-in `{ password, code }` (`204` and a session cookie); see Admin dashboard below |
| POST | `/api/admin/auth/logout` | End the admin session (`204`) |
| GET | `/api/admin/auth/session` | Is the admin session live (`401` when not) |
| GET | `/api/admin/visitors?range=&device=&source=` | Visitors, sources, devices, landing pages. `range` is `today`, `7d`, `30d`, `90d`, `12m` or `all` (default `30d`); `device` (`phone`, `tablet`, `desktop`, `unknown`) and `source` (`[a-z0-9:._-]`, up to 64, as sources are stored) need a range of 90 days or less (`400 FILTER_NEEDS_RAW` otherwise, `400 BAD_FILTER` for a bad value); a range of 90 days or less whose window holds more than `RAW_EVENT_LIMIT` (100,000) events answers `400 RANGE_TOO_LARGE` (`12m` and `all` read the daily totals and are never refused) |
| GET | `/api/admin/funnel?range=&device=&source=&compare=1` | Funnel stages from visit to download; `range` is `7d`, `30d` or `90d` only, default `30d` (`400 BAD_RANGE`); `compare=1` adds the previous period (left null when that period holds more than `RAW_EVENT_LIMIT` events); `400 RANGE_TOO_LARGE` when the range itself does. The Overview never refuses on size: its `visitors`, `funnel` and `buyersBySource` come back null with `tooManyVisits: true` |
| GET | `/api/admin/operations?range=` | Operations: API request counts, error rate and p50/p95 answer times, restarts, checkout and PayPal health, page-load percentiles, top errors, storage, latest webhook events and sign-in log rows. `range` is `24h`, `7d` or `30d` (default `24h`; anything else answers `400 BAD_RANGE`). Above `RAW_EVENT_LIMIT` events in the window the page-load figures and top errors come back withheld (`tooMany` flags), never as an error |
| GET | `/api/admin/overview`, `/sales`, `/orders`, `/orders/:id`, `/orders.csv` | Read-only sales and orders views (session required). Order search text goes only in the `X-Admin-Search` header (URI-encoded) on `/orders`; a `q` query parameter answers `400 BAD_SEARCH`, so buyer emails never reach URLs, history or access logs |

Errors are JSON: `{ error: { code, message, details? } }`. Codes the client acts on:
`VALIDATION`, `INVALID_QTY`, `INVALID_COUPON`, `ORDER_NOT_FOUND`, `INSTRUMENT_DECLINED`
(buyer may retry with another funding source), `PAYMENT_PENDING`, `PAYMENT_NOT_VERIFIED`,
`ORDER_FAILED`, `TOKEN_EXPIRED`, `TOKEN_INVALID`, `PAYPAL_ERROR`, `RATE_LIMITED`.

## How a payment flows

1. The browser's PayPal button calls `POST /orders`. The server prices the cart from
   the `PRICE_TIERS` table (never from the client), creates the PayPal order with its
   secret, and inserts a `CREATED` row.
2. After the buyer approves, the browser calls `POST /orders/:id/capture`. The server
   captures, then checks that PayPal reports `COMPLETED` **and** the captured amount and
   currency equal the quote. Only then does the row become `COMPLETED` and an HS256 JWT
   (subject = order id, `UNLOCK_TOKEN_TTL_MINUTES`) is issued.
3. Capture is idempotent: a repeat call on a `COMPLETED` order re-issues a token without
   touching PayPal; concurrent calls for one order are serialized. A mismatched amount
   marks the order `FAILED` permanently. A `PENDING` capture (eCheck) leaves it `CREATED`
   so a later capture can reconcile.
4. The browser keeps the token in `sessionStorage` and re-verifies it on reload.

## Pricing and coupons

`src/services/pricing.ts` is the only place money is computed (integer cents). It
accepts `couponCode` and returns an itemized quote (lines, discounts, subtotal, total).

The price of one pay stub depends on how many are in the order. The table is the
`PRICE_TIERS` env var, `MINQTY:CENTS,...` (default `1:899,2:799,5:699,9:599`), parsed at
boot by `parsePriceTiers` in `src/config.ts`. Every stub in the order is charged at the
tier the quantity falls in (`unitCentsFor`); a coupon's percentage comes off that
subtotal. There must be at least two tiers, the first must start at 1, quantities must rise and stay within
`MAX_STUBS_PER_ORDER`, and the price must fall from tier to tier, because the site's
Offers page says "Best value" and "Save $X" on the strength of it; a table that breaks a
rule stops the API at boot. `GET /config` publishes the table as `tiers` (each with the
last quantity it covers) and the site reads every price from there. To change a price:
edit `PRICE_TIERS` in the VPS `.env` and restart the API. The old `PRICE_PER_STUB_CENTS`
is ignored, with a warning at boot if it is still set. If the quantity ranges move away
from 1 / 2–4 / 5–8 / 9–12 the Offers page falls back to plain "N–M pay stubs" cards.

Coupons come from the `COUPONS` env var, parsed at boot by `parseCoupons` in
`src/config.ts`: `COUPONS=FRIEND:25,LAUNCH:10` is two percent-off codes. Percent only,
whole numbers 1–99 — a 100% code is refused at startup because a $0 order cannot go
through PayPal. Codes are matched case-insensitively, an unknown code is a `400
INVALID_COUPON`, and the applied code is stored on the order row (`coupon_code`). The
Review step has a "Coupon code" field that re-quotes with the code and sends it with the
order. Adding or revoking a code is a `.env` edit plus `pm2 restart <app> --update-env`;
a fixed-amount kind and a coupons table can slot into the same registry later.

### Correction codes

When a customer's pay stub had a mistake, support can give them one free re-issue. On the VPS:

```bash
node scripts/correction-code.js <orderId>
# FIX-ABCDE23456  covers up to 2 pay stubs, expires 2026-12-02
```

The order must be a `COMPLETED` one (otherwise the command prints a one-line message and
exits 1). The code is single use, covers at most as many stubs as that order did, and
expires after `CORRECTION_CODE_TTL_DAYS` (default 14). Email it to the customer by hand;
nothing sends it automatically. The customer types it into the Review step's "Coupon code"
field: it quotes to zero, and the server completes the order itself with no PayPal call
(`paypal_env = 'none'`, `corrects_order_id` pointing at the original order, logged as
`[2105]`). Only a correction code may produce a zero-total order; `COUPONS` stay 1–99%.
The daily prune deletes a code, used or not, once its expiry is more than
`ORDER_RETENTION_DAYS` in the past.

## PayPal webhook

`POST /api/payments/webhook` is PayPal calling the server on its own, without the customer's
browser (`src/services/webhooks.ts`, `src/routes/webhook.ts`). It is refused with 503 until
`PAYPAL_WEBHOOK_ID` is set; `GET /api/health` reports `"webhook": true` once it is.

Every delivery is checked with PayPal's `verify-webhook-signature` API (the body is passed back
byte for byte, never re-serialised), recorded once in `paypal_webhook_events` by its event id,
and then applied:

| Event | What the server does |
| --- | --- |
| `PAYMENT.CAPTURE.COMPLETED` | A `CREATED` order with the quoted amount becomes `COMPLETED` (the browser never reported it: closed tab, or a pending payment that settled later). Already completed: nothing. |
| `PAYMENT.CAPTURE.DENIED` / `DECLINED` | A `CREATED` order becomes `FAILED`. |
| `PAYMENT.CAPTURE.REFUNDED` | `orders.refunded_cents` (running total) and `refunded_at`. |
| `PAYMENT.CAPTURE.REVERSED` | `orders.reversed_at` (chargeback or bank reversal). |
| `CUSTOMER.DISPUTE.CREATED` | `orders.disputed_at`. |
| anything else | Recorded as `ignored`. |

A refund, reversal or dispute is **recorded only**: the order stays `COMPLETED` and its unlock
keeps working. Taking access away after a refund is a business decision that has not been made.

Stored per event: id, type, time, outcome, our order id, PayPal's capture id and an amount. The
body is not stored (a dispute carries the buyer's name and messages), and the rows are deleted
with the orders after `ORDER_RETENTION_DAYS`. Log lines: `[2106]` processed, `[2107]` rejected,
`[2108]` needs a look (reversal, dispute, denied, amount mismatch, or paid-but-`FAILED`).
Read them with `node scripts/query.js webhooks` and `node scripts/query.js refunds`.

Only `PAYMENT.CAPTURE.COMPLETED` is confirmed against PayPal's published sample. The refund,
reversal, denial and dispute shapes follow PayPal's REST resource schemas and have not been seen
in a real delivery; an unmatched one is recorded as `no_order`, never an error.

Setup in the PayPal dashboard is in [docs/deploy/BACKEND-DEPLOY.md](../docs/deploy/BACKEND-DEPLOY.md).

## Data

`DATABASE_PATH` (default `server/data/orders.sqlite`, gitignored). The `orders` table
holds the quote, PayPal order/capture ids, captured amount, raw capture JSON (which carries
the payer's name and email) and the client's checkout record: attestation timestamp, the
Terms version agreed to, IP address and user agent. Back this file up with the VPS; it is the
sales ledger. Rows older than `ORDER_RETENTION_DAYS` (default `1095`, three years) are
deleted at boot and daily; the Privacy Policy states the same period, so change both together.

A second table, `telemetry_events`, and the `telemetry_sessions` view hold the usage
telemetry described next. Two more tables serve the admin dashboard's traffic pages:

- `telemetry_visits`: one row per browser session, written with the visit's first event
  (`[1006] visit.started`): `session_id` (primary key), `visitor_id`, `started_at`, `local_day`,
  `referrer_host` (host only), `source` (`campaign:<utm_source>`, else a search/social family name or the referrer host, else `direct`),
  `utm_source`, `utm_medium`, `utm_campaign`, `landing_path` (path only), `device` (class from the
  user agent) and `is_bot`. It carries `visitor_id` too, so it is not anonymous. No IP address and no
  full URL. Deleted after `TELEMETRY_RETENTION_DAYS` with the events (`started_at` is never later than
  the server's receipt time).
- `daily_stats(day, metric, dim, value)`: permanent daily totals with no identifier in them, written
  by the roll-up just before old events are deleted (`day` is a local calendar day, or `YYYY-MM` for
  `visitors_month`). A named traffic source keeps its name on a day only when at least 3 distinct visitors came from it
  that day (`MIN_SOURCE_VISITORS`), otherwise it is stored as `other`; `direct` and `unknown` are exempt;
  each by-source metric keeps only its own top 50 named sources per day, ranked by that metric's
  values (the rest go to `other`). A campaign tag or referrer host shaped like the site's visitor or
  session ids is stored as `other`. `template_confirmed` keeps the top 60 template keys a day and
  `errors` the top 200 codes; the rest are summed under `other`. The roll-up runs before every prune
  and on an hourly timer, so the `12m` and `all` views lag the raw events by an hour at most; a day
  that fails is logged (`[rollup] could not total <day>: <message>`) and the others are still written.
  The Visitors page calls a long range `partial` only for a missing day from the first day with totals
  through yesterday. An order page's "Came from" uses the session of the order's earliest `[2102]`,
  as the roll-up does.

Four more tables serve the Operations page (migrations 8 and 9). None holds an IP address, a path
parameter, a query string or any person's, order's or session's id (`job_runs.id` is only a row number):

- `api_request_stats(minute, route, status_class, count, sum_ms, max_ms, buckets_json)`: request timing per
  UTC minute (`2026-12-03T07:45Z`), route pattern and status class (`2xx`..`5xx`). `route` is an allow-listed
  mount plus the route's definition (`/api/payments/orders/:id/capture`), or `unmatched`; `/api/admin/*` and
  `/api/health` are not measured. `buckets_json` is ten counts for answers up to 10, 25, 50, 100, 250, 500,
  1000, 2500 and 5000 ms and slower. Flushed once a minute; kept 30 days.
- `api_request_hourly(hour, route, status_class, count, sum_ms, max_ms, b0..b9)`: the same sums per whole hour,
  built from the minute rows once an hour has been over for five minutes; kept 30 days.
- `process_starts(at)`: one row per API boot; `job_runs(id, job, at, detail)`: one row per run of `rollup`
  (only when it wrote days), `telemetry_prune`, `orders_prune` or `request_stats_prune`. Both kept 90 days.

The roll-up's intake counters (`telemetry_batches_rejected`, `telemetry_scrubbed`, `dim` empty) are counts in
`daily_stats`, added by the minute flush; the roll-up's rewrite of a day leaves them alone.

```bash
node scripts/query.js --sql "SELECT route, SUM(count) AS requests FROM api_request_stats GROUP BY route ORDER BY requests DESC"
node scripts/query.js --sql "SELECT * FROM process_starts ORDER BY at DESC LIMIT 5"
```

Telemetry props are scrubbed for email addresses, SSN/EIN shapes and long digit runs; the three
campaign tags of `[1006]` (`utmSource`, `utmMedium`, `utmCampaign`), when inside their character set,
are checked for an email address only, so a numeric ad campaign id is kept.

The first start after this release builds the daily totals once from the existing events and adds
two indexes on `telemetry_events` (a few seconds on a large table).

```bash
node scripts/query.js --sql "SELECT * FROM telemetry_visits ORDER BY started_at DESC LIMIT 10"
node scripts/query.js --sql "SELECT source, COUNT(*) AS visits FROM telemetry_visits WHERE is_bot = 0 GROUP BY source ORDER BY visits DESC"
node scripts/query.js --sql "SELECT DISTINCT metric FROM daily_stats"
node scripts/query.js --sql "SELECT dim, value FROM daily_stats WHERE metric = 'sessions_by_source' AND day = '2026-12-03'"
```

## Admin dashboard

A private, read-only dashboard at `/admin` on the site, backed by `/api/admin/*` (all `GET` apart
from sign-in and sign-out, all `Cache-Control: no-store`). It is off, and every `/api/admin/*`
path answers 404, until **both** `ADMIN_PASSWORD_HASH` and `ADMIN_TOTP_SECRET` are set; `/api/health`
shows `"admin":true` once it is on. Optional: `ADMIN_SESSION_IDLE_MINUTES` (30),
`ADMIN_SESSION_MAX_HOURS` (12), `ADMIN_TIMEZONE` (`America/Los_Angeles`).

Make the two secrets with `node scripts/admin-setup.js` in a terminal: it asks for a password
(at least 12 characters, not echoed, never in argv or the environment), then prints the two `.env`
lines and an `otpauth://` address for an authenticator app. It writes no file and refuses piped
input. Sign-in needs the password and the current 6-digit code; five failures from one IP in 15
minutes (or 30 from anywhere in an hour) lock sign-in for 15 minutes. Sign-ins, failures, lockouts
and order views are recorded in `admin_audit` for 90 days. Setup and rotation steps:
[docs/deploy/BACKEND-DEPLOY.md](../docs/deploy/BACKEND-DEPLOY.md).

## Telemetry

The web app reports anonymous usage events (page views, wizard steps completed, template
choice, payment outcome, print/PDF, JavaScript errors) to `POST /api/telemetry`. The
payments router adds its own milestones (order created / captured / failed) under the same
session id, which the browser sends as `X-Telemetry-Session` / `X-Telemetry-Visitor` headers.

Every row carries a **site code** `[NNNN]` that identifies the one place in the code that
emitted it: client codes `1000–1999` live in `src/telemetry/codes.ts` of the web app, server
codes `2000–2999` in `src/telemetry/codes.ts` here. Console/PM2 lines use the same format,
e.g. `[2102] payments.order.captured {"orderId":"…"}`.

Privacy: the client never sends form values, and `src/telemetry/scrub.ts` drops or redacts
anything that looks like a name, SSN/EIN, address or wage before insert. A `[2003]
telemetry.scrubbed` line in the logs means the client leaked something — treat it as a bug.

| Env var | Default | Meaning |
| --- | --- | --- |
| `TELEMETRY_ENABLED` | `true` | `false` accepts batches and discards them (kill switch) |
| `TELEMETRY_RETENTION_DAYS` | `90` | Rows older than this are deleted at boot and daily |
| `TELEMETRY_MAX_ROWS` | `2000000` | Hard ceiling on stored rows; the oldest are deleted beyond it (daily and every 1000 batches) |

### Reading it

`scripts/query.js` runs SQL through the already-installed `better-sqlite3`, so the VPS does
not need the `sqlite3` CLI. The starter queries live in `sql/telemetry-queries.sql`.

```bash
ssh paystubissa@<vps>
cd /home/paystubissa/apps/production/server     # or /home/paystubissa/apps/staging/server
node scripts/query.js sessions                  # last 7 days, one row per visit with funnel flags
node scripts/query.js timeline s_xxxxxxxx       # everything one session did, in order
node scripts/query.js funnel                    # per day: sessions → wizard → review → payment → paid
node scripts/query.js errors                    # error-level events in the last 24 h by code
node scripts/query.js paid                      # paid sessions cross-checked against orders
node scripts/query.js --sql "SELECT * FROM telemetry_sessions WHERE paid = 1"
node scripts/query.js --json funnel             # JSON output
```

`telemetry_sessions` columns: `session_id, visitor_id, started_at, last_seen_at, events,
entered_wizard, max_step_completed (0–5), picked_template, started_payment, paid, order_id,
printed_or_downloaded, errors`.

## Deploy (per environment)

Two PM2 processes, each its own checkout and `.env`:

| Env | PM2 name | Port | PayPal | Apache vhost |
| --- | --- | --- | --- | --- |
| staging | `paystub-api-staging` | 4001 | sandbox | `staging.paystubissa.com.conf` |
| production | `paystub-api` | 4000 | live | `paystubissa.com.conf` |

`ecosystem.config.cjs` defines both. The GitHub Actions workflows build here and ship
`dist/` plus the manifests to the VPS, run `npm ci --omit=dev` there, and
`pm2 startOrReload`. One-time VPS setup (Node, PM2, `.env`, Apache proxy include) is
in [docs/deploy/BACKEND-DEPLOY.md](../docs/deploy/BACKEND-DEPLOY.md).

Deploy order matters: the API must be proxied **before** a client build that calls it
goes live, otherwise the SPA fallback answers `/api/*` with HTML and checkout shows
"temporarily unavailable".
