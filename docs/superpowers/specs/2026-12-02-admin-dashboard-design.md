# Admin dashboard — design

Date: 2026-12-02 · Status: awaiting owner approval (revised after a builder's review against the code) · Mockup: `.superpowers/brainstorm/333-1796263450/content/dashboard-v1.html` (gitignored; approved by the owner as shown, "keep everything")

Items marked **(owner)** were decided by the owner in the design conversation. Items marked **(my call)** are the designer's choices and can be changed.

## 1. Intent

The owner runs paystubissa.com alone and today reads the business from a terminal (`node scripts/query.js …` on the VPS). He wants one private page that answers, at a glance and in depth:

- **Daily health:** what sold yesterday, is anything broken, does PayPal need an answer.
- **Growth:** where visitors come from, where they drop out, which templates and offers sell.
- **Money and risk:** revenue trends, refunds, disputes, coupon cost.
- **Support:** find one customer's order and see what happened to it.
- **Visitors:** how many people come to the site, new or returning, on what device.

## 2. Goals, non-goals, anti-goals

**Goals**

- A read-only admin area at `/admin` on the existing site, six sections: Overview, Visitors, Funnel, Sales, Orders, Operations. **(owner)**
- Sign-in with a password plus an authenticator-app code. **(owner)**
- Traffic source and device per visit, collected minimally. **(owner)**
- Long-term history through permanent daily totals that contain no visitor ids. **(owner)**
- A "Needs attention" panel instead of email alerts. **(owner)**
- Buyer name and email visible only on a single order's page; orders searchable by email. **(owner)**
- Delivered in three stages (section 9). **(owner)**

**Non-goals (this project)**

- Any action from the dashboard: issuing correction codes, refunds, editing coupons or prices. The order page only shows the terminal command to copy.
- Email or push alerts, daily digests.
- More than one admin account, roles.
- Visitor geography, search keywords (Google Search Console covers keywords; it is a separate free tool).
- External uptime monitoring. If the API is down the dashboard is down too; an outside monitor is a later, separate decision.

**Anti-goals: the project has failed if any of these happen**

- A broken or bypassed sign-in exposes buyer names, emails or revenue.
- The Privacy Policy stops being true: something new is stored that it does not describe, or visitor-level data outlives 90 days.
- The dashboard slows or breaks checkout. Payments, the webhook and telemetry intake must be unaffected when admin code throws or a query is slow.
- Pay stub form values reach the server. Nothing in this project changes the rule that they never do.
- Numbers that look precise but are wrong (bots counted as visitors, sandbox orders counted as revenue, the owner's own visits inflating the funnel).

## 3. Constraints from the existing project

- Server: Express 5 + better-sqlite3 in `server/`, one SQLite file, PM2, bound to 127.0.0.1 and reached only through Apache's `/api` proxy. Deploy user has no sudo; the owner installs Apache includes by hand.
- Client: CRA + React 19 + MUI 7, one theme; style with `sx` and theme tokens.
- CSP is enforced and lists only the site and PayPal. The admin area must load nothing from another domain.
- `price-context.test.tsx` fails on any dollar amount literal under `src/`. Admin code formats money from cents at run time and its tests and fixtures must not spell a dollar amount either.
- `sitemap.test.ts` and `page-meta.test.tsx` expect every route to be in the sitemap with marketing meta. `/admin` needs an explicit exemption in both and a `noindex` meta.
- Telemetry rules: one emit site per `[NNNN]` code, registry entry first, allow-listed prop keys mirrored between `src/telemetry/codes.ts` and `server/src/telemetry/scrub.ts`, never form values.
- Policy changes bump `POLICIES_LAST_UPDATED` and `POLICIES_VERSION` together.
- Telemetry events are deleted after `TELEMETRY_RETENTION_DAYS` (90); orders after `ORDER_RETENTION_DAYS` (1095).
- Server codes 2001–2003 (telemetry intake) are printed, never stored.
- A template is identified today by its **position in the gallery** (`templateId: index` in `TemplateStep.tsx`, sent with the order and with `[1201]`). The gallery has been rebuilt several times, so the number is not a stable identity (section 6.5).
- A free correction is an `orders` row with `paypal_env = 'none'`, no `capture_json`, its `FIX-…` code in `coupon_code`, and it also emits `[1304]` in the browser.
- An order completed by the webhook stores the capture resource only, which may carry no payer name or email.
- The telemetry prune runs from three places: at boot, daily, and every 1000 accepted batches.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **1 (chosen)** | `/admin` route inside the existing React app, lazy-loaded chunk, MUI + a chart library, data from new `/api/admin/*` endpoints | One codebase and deploy, same look, no CSP change. The screen's code (not its data) is publicly downloadable; route must be kept out of sitemap and search engines. |
| 2 | Separate small admin app served only by the Node API | Nothing admin-related ships publicly. Costs a second build, deploy step and set of security headers. |
| 3 | Server-rendered HTML pages with static chart images | Smallest. Every filter reloads the page; no interactive charts. |

The owner picked approach 1. Reason: data is protected by the server-side sign-in in every option, so hiding the screen code buys little against the ongoing cost of a second pipeline.

Rejected earlier: an on-demand HTML report script (not live, needs a terminal) and an off-the-shelf tool such as Metabase or Grafana (a second service to run and secure on a shared VPS).

## 5. Architecture

```
Browser /admin (lazy chunk) ──fetch, cookie──▶ Apache /api proxy ──▶ Express
                                                   /api/admin/auth/*   sign-in, sign-out, session
                                                   /api/admin/*        read-only JSON (requires session)
                                                         │
                                                         ▼
                                   AdminMetricsService ─ reads ─ orders, telemetry_events,
                                                         telemetry_visits (new), daily_stats (new),
                                                         paypal_webhook_events, correction_codes,
                                                         api_request_stats (new, stage 3)
                                   RollupService ─ nightly ─ writes daily_stats
```

- The admin router is mounted after the webhook and telemetry routers and has its own rate limit. Its handlers are wrapped so an error returns a 500 JSON and never propagates.
- All admin queries use a **separate read-only** better-sqlite3 connection (`readonly: true`) so no admin code path can write to orders. Session and audit writes go through the normal connection in the auth service only.
- If `ADMIN_PASSWORD_HASH` or `ADMIN_TOTP_SECRET` is missing, every `/api/admin/*` route answers 404 and `/api/health` reports `admin: false`. The API still boots; payments are never blocked by admin configuration.
- Every admin response carries `Cache-Control: no-store`.

### 5.1 Sign-in **(owner: password + authenticator code; details my call)**

- One account. Secrets live in the VPS `.env`: `ADMIN_PASSWORD_HASH` (scrypt via `node:crypto`, no new dependency), `ADMIN_TOTP_SECRET` (base32), `ADMIN_SESSION_IDLE_MINUTES` (default 30), `ADMIN_SESSION_MAX_HOURS` (default 12).
- `node scripts/admin-setup.js` (run in `server/`, plain CommonJS like `query.js`) asks for a password, prints the hash line and a new TOTP secret with its `otpauth://` address to type or paste into an authenticator app. It writes nothing itself.
- TOTP is RFC 6238 (SHA-1, 6 digits, 30 s, ±1 step) implemented on `node:crypto`; a used time step is remembered so a code cannot be replayed.
- `POST /api/admin/auth/login {password, code}` → on success creates a row in `admin_sessions` (random 256-bit id stored hashed, created_at, last_seen_at, ip, user_agent) and sets a cookie: `HttpOnly; Secure; SameSite=Strict; Path=/api/admin`. Nothing admin-related is kept in localStorage or sessionStorage.
- Failure answers are identical whichever factor was wrong. Five failures in 15 minutes from one IP address lock that address out for 15 minutes; 30 failures in an hour from all addresses together lock sign-in for 15 minutes. A stranger therefore cannot keep the owner out by failing five times, and the second factor makes guessing within those limits hopeless. If the owner is ever locked out, the terminal tools still work. Comparisons are constant-time. **(my call)**
- `POST` routes check the `Origin` header against the site's own origin. All data routes are `GET`.
- Signing in ends any other session (one session at a time). `POST /api/admin/auth/logout` deletes the session.
- Audit: a dedicated table `admin_audit(id, at, event, ip, user_agent, order_id)` records sign-in succeeded, sign-in failed, locked out, signed out and **order page opened**. It does not depend on `TELEMETRY_ENABLED`, is kept 90 days, and is the only place an IP is stored by this project. Each event also prints a `22xx` site-code line to the log (printed only, like `20xx`). The Operations section lists the last 20 with IP and browser. This is how the owner would notice someone else in the admin area. **(my call)**

### 5.2 Client

- `React.lazy` chunk for everything under `src/components/admin/`; the public bundle gains only the route entry.
- `/admin` renders its own shell (left navigation as in the mockup) without the public header and footer. Not signed in → the sign-in form.
- `RouteMeta` gives `/admin` a plain title and `<meta name="robots" content="noindex, nofollow">`. It is not added to `sitemap.xml` and not mentioned in `robots.txt` (a Disallow line would advertise it).
- Telemetry is silent on `/admin` (`RouteTelemetry` and `emit` skip it).
- **"Don't count this browser"**: a localStorage flag that turns the telemetry client off in that browser. Set automatically on a successful admin sign-in, switchable on the Visitors page. While it is set, `payments-api.ts` also leaves out the `X-Telemetry-Session` / `X-Telemetry-Visitor` headers, so the owner's test purchases create no funnel rows. A real purchase by the owner is still a real order and counts as revenue. **(my call)**
- Charts: `@mui/x-charts` (MIT community edition), bundled, no CDN. If it does not work with the installed React/MUI versions the builder may use Recharts or hand-drawn SVG instead. **(my call)**
- Chart conventions: one y-axis per chart, thin marks, single blue for a single series, a legend for two or more, hover tooltips, status always as coloured dot **plus** a word, never colour alone.
- Date-range control per section as in the mockup; the choice is kept in the URL query so a view can be bookmarked.
- Usable on a phone: the navigation collapses to a top bar and grids stack.

### 5.3 Reporting rules that apply to every number

- **Time zone:** days are calendar days in `ADMIN_TIMEZONE` (default `America/Los_Angeles`, the operator's state). **(my call)**
- **Environment:** paid orders are counted only when `paypal_env` equals the server's `PAYPAL_ENV`; free corrections (`paypal_env = 'none'`) are always included in their own counts. The header shows a "Live" or "Sandbox" badge. The Live/Sandbox switch in the mockup becomes this badge, since each environment has its own database. **(my call)**
- **Revenue** = `captured_cents` of `COMPLETED` orders. Free corrections (`corrects_order_id` set) are counted separately and never as paid orders, in the funnel as well: a session whose only completed order is a correction did not reach "paid" (join `[1304]`/`[2102]` to the order, or exclude sessions with `[2105]`; the existing `telemetry_sessions` view is not corrected by this project and is not used for the funnel).
- **Coupons** are orders with a `coupon_code` and no `corrects_order_id`; correction codes share that column and are reported under corrections.
- **Buyer details** come from the stored capture JSON when it has a payer. Webhook-completed orders and corrections may have none: the order page then says "Buyer not recorded; see PayPal" with the capture id, and such orders are found by order id or capture id, not by email. A correction's page links to the order it corrects, which has the buyer. No PayPal lookup is added to the payment path. **(my call)**
- **Net revenue** = revenue − `refunded_cents` − reversed orders' amounts. If the stored PayPal capture JSON carries the fee breakdown, also show PayPal fees and net after fees; otherwise label net as "before PayPal fees". Builder checks which is the case.
- **Bots** are excluded everywhere (section 6.2). The owner's opted-out browsers send nothing.
- **Change vs previous period** compares with the equally long period immediately before.
- Every rate shows its numerator and denominator on hover, and a tile shows "—" instead of a percentage when the denominator is under 20.

## 6. Data

### 6.1 Already stored, used as is

`orders` (status, amounts, `quote_json` with quantity and unit price, `coupon_code`, `client_meta_json` with `templateId`, `attestedAt`, `termsVersion`, capture id and, for browser-completed orders, capture JSON with payer name and email, refund/reversal/dispute columns, `corrects_order_id`), `telemetry_events` (codes 1001–1903, 2101–2108, with `user_agent`), `paypal_webhook_events`, `correction_codes`.

### 6.2 New collection, stage 2 **(owner approved: referrer domain, campaign tags, device class)**

New client event **`[1006] visit.started`**, emitted once per session, props:

| Prop | Value | Sanitising |
|---|---|---|
| `referrerHost` | host name of `document.referrer`, lower case; omitted when empty or the site itself | host only, never path or query; max 100 chars |
| `utmSource`, `utmMedium`, `utmCampaign` | campaign tags from the landing URL | `[A-Za-z0-9_.-]{1,64}`, else dropped |
| `landingPath` | route path of the first page | path only, no query |
| `automated` | `true` when `navigator.webdriver` is set | boolean |

The server scrubber's allow list and the client registry gain these keys together. On receiving 1006 the server writes one row to a new table:

```
telemetry_visits(session_id PK, visitor_id, started_at, local_day,
                 referrer_host, source, utm_source, utm_medium, utm_campaign,
                 landing_path, device, is_bot)
```

- `source` is classified on the server: `campaign:<utm_source>` when tagged; else search (Google, Bing, DuckDuckGo, Yahoo…), social (Facebook, Instagram, Reddit, X, TikTok…), `direct` when no referrer, else the referrer host. The lists live in one server file.
- `device` (`phone | tablet | desktop`) is derived from the `User-Agent` header the server already stores; nothing new is collected for it.
- `is_bot` = known crawler patterns in the user agent, or `automated`.
- Rows are pruned on the same 90-day schedule as `telemetry_events`.
- Sessions from before stage 2 have no row and are reported as source "Unknown". In stage 1 the Overview's visitor numbers exclude bots with a simple user-agent pattern in SQL.

No IP address is stored with visits. No full URLs.

### 6.3 Daily totals, stage 2 **(owner: keep permanently)**

```
daily_stats(day, metric, dim, value, PRIMARY KEY(day, metric, dim))
```

A long, narrow table of counts and sums per local day, for example `visitors`, `sessions`, `new_visitors`, `sessions_by_source` (dim = source), `sessions_by_device`, `funnel_stage` (dim = stage), `wizard_exit_step`, `page_views` (dim = path), `orders_by_source`, `revenue_cents_by_source`, `template_confirmed` (dim = template key), `errors` (dim = code), `page_load_ms_p50` / `_p75`, `pdf_generated`, `pdf_failed`. Also one row per calendar month for `visitors_month` (unique visitors in the month), because daily unique counts cannot be added up.

- No visitor id, session id, order id, user agent or free-text error message is ever written here. `dim` values come from fixed vocabularies (sources, devices, stages, routes, template ids, site codes).
- `RollupService` runs at boot and nightly (same timer pattern as the existing prune). Each run recomputes the last three local days (late beacons) and fills any missing day still inside the 90-day window. Recomputing a day replaces its rows, so the job is idempotent.
- It must run before a telemetry prune can delete a day. The prune has three triggers (boot, daily timer, every 1000 batches), so the rollup is called from inside the prune path itself, ahead of the delete, and not from a timer of its own.

**Which store a chart reads** **(my call)**: ranges up to 90 days read raw events (so the device and source filters work); "12 months" and "All time" read `daily_stats` and the filters are disabled with a short explanation. Order and revenue figures always come from `orders` (three years).

### 6.4 Operations data, stage 3 **(owner approved in the mockup review)**

- **Request timing:** a small middleware counts requests in memory per minute, route pattern and status class, with duration sum, max and a fixed histogram for percentiles, and flushes to `api_request_stats`. No IP, path parameter, or id is recorded. Kept 30 days. `/api/admin/*` and `/api/health` are excluded.
- **Intake counters:** daily counts of `[2002]` rejected batches and `[2003]` scrub warnings (counts only) into `daily_stats`.
- **Process:** a `process_starts` row at each boot (restarts become visible), a `job_runs(job, at, detail)` row each time a prune or rollup runs (nothing records this today), plus on-request readings of database file size, disk free (`fs.statfs`) and process memory.

### 6.5 Template identity, stage 1 **(owner: record names from now on)**

- A template's stable identity is its folder name, the `template-<name>` part of `configFile` (for example `template-simple`), called `templateKey`.
- The order's `meta` gains `templateKey` (server schema updated; `templateId` stays for older clients). Telemetry gains the allow-listed prop `templateKey` on `[1201]` and `[1304]`, and a new event **`[1202] template.confirmed`** with `templateKey`, emitted when the Template step is completed, so a default left in place counts as chosen. **(new event: my call)**
- Template statistics start at the release that ships this. Orders and events without a `templateKey` are shown as one row, "Before tracking by name", and are never translated from the old position number.
- The Templates card compares **confirmed** (`[1202]`) with **paid** (order `templateKey`), and lists templates with no confirmations in the period. Display names come from `template-configs.json`.

## 7. The six sections

Layout follows the approved mockup. Content per section and where it comes from:

**Overview.** Needs-attention panel; six tiles (revenue, paid orders, visitors, visitor→buyer rate, average order with stubs per order, refunds + disputes); revenue per day; five-stage funnel summary; latest orders; buyers by source (stage 2).

*Needs-attention rules* **(my call; thresholds in one config object)**:

| Level | Rule |
|---|---|
| Critical | An order with `disputed_at` or `reversed_at` in the last 30 days, worded "Dispute opened on <date>, check PayPal's Resolution Center"; a `[2108]` webhook-attention event in the last 7 days |
| Critical | Dispute rate (section "Sales") at or above 1.0% |
| Serious | PDF failures, payment capture failures or PayPal-button failures in the last 24 h above 3 and above three times the 14-day daily average |
| Serious | No completed order in 48 h while the previous 14 days averaged at least one a day |
| Serious | Webhook not configured, or a webhook rejected for a bad signature in the last 7 days |
| Warning | Orders paid in the last 7 days with no print or PDF event in their session |
| Warning | A correction code expiring unused within 3 days |
| Warning | Five or more failed admin sign-ins in 24 hours, or any lockout in the last 7 days |
| Warning | Disk over 80% used (stage 3) |
| Warning | Server restarts (stage 3; as built: 4 or more restart events in 24 hours, where starts within 5 minutes of an event's first start count as one event) |

Items link to the section or order that explains them. There is no "dismiss": an item leaves when its rule stops matching.

**Disputes (owner):** the server knows only that a dispute was opened, when, and for how much. The dashboard shows exactly that and points to PayPal; it shows no deadline and no open/resolved state, and the mockup's "answer due in 8 days" and "Disputes open" are dropped. A dispute stays in the panel and in the dispute rate for its window whether or not it was later won. Webhook handling is not changed.

**Visitors** (stage 2). Visitors, visits, new vs returning (a visitor id first seen in the period is new), pages per visit, share of one-page visits, returning buyers (visitor ids with more than one paid order; limited to 90 days and to the same browser, and labelled so); visitors per day with "started a stub" as second series; device table with purchase rate; visits by hour of day; traffic sources (visits, started, bought, revenue); campaigns; pages (views, landings, exits).

**Funnel** (stage 2). Eleven stages: visited → wizard entered `[1101]` → steps 1–5 completed `[1103]` → agreed to terms `[1301]` → opened PayPal `[1302]` → paid `[1304]`/`[2102]` → downloaded or printed `[1401]`/`[1403]`. Each shows visits and share lost since the previous stage; the largest loss after the first stage is called out. Side panels: median time from wizard start to payment, slowest step (time between step viewed and completed), share of buyers who resumed a draft; checkout detail (PayPal cancelled `[1306]`, failed `[1305]`, coupons applied and rejected, paid but never downloaded); wizard exits by last step with back-step counts; Offers page and "Bundle and Save" clicks with later purchase rate and average order. Filters: device, source, compare with previous period.

**Sales** (stage 1). Gross, refunded/reversed, net, paid orders plus free corrections, stubs sold, coupon discounts; revenue per day against previous period; order size by price tier (tiers read from the live `PRICE_TIERS`, each order's tier from its own quote); coupons (uses, discount given, revenue) and correction codes issued/used/expired; orders by weekday; templates paid beside templates confirmed, as defined in section 6.5; CSV export of the order list **without** buyer details.

*Dispute rate:* dollars of disputed and reversed orders ÷ dollars sold, over the previous three full calendar months, shown against a line at 1.5%. Labelled as an estimate of PayPal's own figure, with a pointer to PayPal's Resolution Center as the authority.

**Orders** (stage 1). Search by order id, PayPal capture id, or full buyer email (exact match against the stored capture JSON; no partial-email search, so the list cannot be used to browse customers). Status filters as in the mockup. The list shows date, order id, stubs, amount, status only. The order page shows status, amount with its arithmetic, coupon, buyer name and email, capture id, template, Terms version and attestation time, refund/dispute facts, linked correction codes and corrected/correcting orders, the visit's source and device, and a timeline built from that session's telemetry and the order's webhook events. Telemetry older than 90 days is gone, so older orders show "Activity details are kept for 90 days". Opening an order page writes the audit event. The page shows the correction-code terminal command with a copy button.

**Operations** (stage 3; the parts built on existing data may ship earlier if convenient). Status tiles (API running since, PayPal mode and webhook with time of last event, API error rate, API response time typical and slowest 5%, page load time typical and slowest 25% from `[1003]`, database size and disk); errors per hour, browser vs server; checkout health counts; top errors grouped by site code and message with affected visits and last seen; webhook events with outcome; intake counters; last 20 admin audit events; data-retention facts (oldest telemetry day, oldest order, last prune and last rollup from `job_runs`).

## 8. Privacy Policy and documentation changes

- **Stage 2** changes what is collected, so in the same change: update the analytics row and the analytics paragraph of `privacy-policy.tsx` to name the referring site's domain, campaign tags in the link that brought the visitor, and device type; state that daily totals with no identifier are kept after the 90 days; bump `POLICIES_LAST_UPDATED` and `POLICIES_VERSION`.
- **Stage 3**: the server-logs paragraph already covers time, requested page and browser type; add that response times are measured in aggregate.
- **Stage 1 (owner: keep the order timeline, update the policy).** The analytics paragraph says the browser identifier "is not linked to your name or email". The order page links a purchase to that visit's activity, so in the same change that sentence is rewritten to say that the identifier is not linked to a name or email **unless you make a purchase**, in which case the order is associated with that visit's activity so that support can see what happened; the template's name is added to what an order and an analytics event carry. Bump `POLICIES_LAST_UPDATED` and `POLICIES_VERSION`. The owner asks his lawyer to look at the new sentence before production.
- Stage 1 also stores admin sign-in attempts with IP and browser for 90 days, including failed attempts by strangers. The policy's existing server-logs paragraph (IP, time, browser type, "to keep the site running and secure") is read as covering this; include it in the lawyer's look. **(my reading)**
- Update `CLAUDE.md` (admin area, new codes, new tables, the rollup rule "no identifiers in `daily_stats`"), `server/README.md`, and `BACKEND-DEPLOY.md` (admin setup steps, new env vars).
- Optional Apache hardening the owner can install by hand: `X-Robots-Tag: noindex` on `/admin`. Not required for the feature to work.

## 9. Stages

1. **Sign-in, Overview, Sales, Orders.** Existing data plus the template name (6.5) and the stage-1 policy change. Admin auth, read-only connection, admin shell, the three sections, needs-attention rules that need no new data, audit codes, setup script, deploy docs. Overview's visitor tile and funnel summary use existing telemetry with the simple bot filter.
2. **Visitors and Funnel.** `[1006]`, `telemetry_visits`, `daily_stats` and the rollup job, the two sections, source/device on Overview and the order page, the opt-out switch, Privacy Policy update.
3. **Operations.** Request timing, intake counters, process and disk readings, the section, the remaining attention rules.

Each stage is its own branch and pull request, deployed to staging first with its own admin credentials, then to production by the owner.

## 10. Testing

- Server (vitest): password and TOTP verification including replay and clock-step tolerance; lockout; session expiry (idle and absolute); every data route refuses without a session; routes answer 404 when admin is not configured; metric queries against a seeded in-memory database with hand-computed expectations (time-zone day boundaries, sandbox exclusion, corrections not counted as paid, refunds); rollup idempotence and "no identifier columns" check; visit source and device classification tables; bot patterns; checkout routes still pass with the admin router throwing.
- Client (Jest): the sign-in flow, each section rendering from fixture JSON, money formatting, empty and small-denominator states; sitemap and page-meta tests updated with the `/admin` exemption; telemetry registry tests cover `[1006]`; a test that no telemetry is emitted on `/admin` or when the opt-out flag is set.
- Manual on staging: sign in from a phone and a desktop, wrong code five times, a sandbox purchase appearing within a minute, a tagged link (`?utm_source=test`) showing as a campaign.

## 11. Left to the builder

- Exact endpoint shapes under `/api/admin/*`, SQL, indexes (add what the queries need), and component breakdown.
- Chart library fallback as described in 5.2.
- Crawler pattern list and the search/social host lists.
- Histogram bucket edges for request timing.
- Visual polish within the existing theme; the mockup fixes content and arrangement, not pixels.
