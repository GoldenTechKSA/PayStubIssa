# Backend deploy — Node API behind Apache

One-time VPS setup for the PayStubIssa API, then how each deploy runs. Staging
first; production is the same recipe with the values in the last section.

> Same safety rule as [DEPLOYMENT.md](DEPLOYMENT.md): this VPS hosts other sites.
> Every step is additive. `sudo apache2ctl configtest` before every reload, and
> `systemctl reload apache2` (graceful), never `restart`.

| Thing | Staging | Production (later) |
| --- | --- | --- |
| Hostname | `staging.paystubissa.com` | `paystubissa.com` |
| Docroot | `/var/www/staging.paystubissa.com` | `/var/www/paystubissa.com` |
| API folder | `/home/paystubissa/apps/staging/server` | `/home/paystubissa/apps/production/server` |
| PM2 app | `paystub-api-staging` | `paystub-api` |
| Port (loopback) | `4001` | `4000` |
| PayPal | sandbox | live |
| Workflow | `deploy-staging.yml` (push to `staging`, or manual) | `deploy.yml` (push to `master`) |

Everything under `/home/paystubissa` is owned by the deploy user, so the
workflow needs no sudo. Only the steps marked **sudo** are one-time root work.

---

## 1. Install Node LTS and PM2 (sudo, once per VPS)

System-wide install (NodeSource), so `node`/`pm2` are on `PATH` for the
non-interactive SSH session the workflow uses. `nvm` would not be.

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs build-essential
node -v && npm -v                    # expect v22.x

sudo npm install -g pm2
pm2 -v
```

Make PM2 start the deploy user's apps at boot. Run the printed command exactly:

```bash
sudo -u paystubissa pm2 startup systemd -u paystubissa --hp /home/paystubissa
# ↑ prints a `sudo env PATH=... pm2 startup ...` line — copy and run it.
```

## 2. Enable the Apache proxy modules (sudo, once per VPS)

```bash
sudo a2enmod proxy proxy_http headers
sudo apache2ctl configtest && sudo systemctl reload apache2
```

## 3. Staging docroot ownership (sudo, once)

The workflow rsyncs the client build as `paystubissa`, so that user must own
the staging docroot (same as production):

```bash
sudo mkdir -p /var/www/staging.paystubissa.com
sudo chown -R paystubissa:www-data /var/www/staging.paystubissa.com
sudo chmod -R 755 /var/www/staging.paystubissa.com
```

## 4. API folder and `.env` (as the deploy user, once per environment)

```bash
sudo -iu paystubissa
mkdir -p ~/apps/staging/server/data
cd ~/apps/staging/server

# Generate the token secret:
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"

# Create .env — SANDBOX credentials for staging. Nothing else from the laptop's
# .env needs to come along; HOST/PORT/PAYPAL_ENV are pinned by ecosystem.config.cjs.
cat > .env <<'ENV'
NODE_ENV=production
HOST=127.0.0.1
PORT=4001
TRUST_PROXY=1
PAYPAL_ENV=sandbox
PAYPAL_CLIENT_ID=<sandbox client id>
PAYPAL_CLIENT_SECRET=<sandbox secret>
JWT_SECRET=<the generated secret>
UNLOCK_TOKEN_TTL_MINUTES=60
CURRENCY=USD
# Price per stub by order size (see server/README.md); replaces PRICE_PER_STUB_CENTS.
PRICE_TIERS=1:899,2:799,5:699,9:599
MAX_STUBS_PER_ORDER=12
# Optional percent-off coupon codes, e.g. COUPONS=FRIEND:25 (see server/README.md).
COUPONS=
DATABASE_PATH=./data/orders.sqlite
ENV
chmod 600 .env
exit
```

`.env` and `data/` are excluded from the deploy's `--delete`, so they survive
every deploy. `data/orders.sqlite` is the sales ledger: include
`/home/paystubissa/apps/*/server/data` in the VPS backup.

## 5. Apache: proxy `/api` on the staging vhosts (sudo, once)

Copy [apache-paystubissa-api-staging.inc](apache-paystubissa-api-staging.inc) to
`/etc/apache2/sites-available/paystubissa-api-staging.inc`, and replace the
`:80` vhost with the updated [apache-staging.paystubissa.com.conf](apache-staging.paystubissa.com.conf)
(it now carries the `Include`).

HTTPS is served by the certbot-generated `:443` vhost, so it needs the same one
line. This is the only hand edit that file gets; certbot renewals do not rewrite it:

```bash
sudo nano /etc/apache2/sites-available/staging.paystubissa.com-le-ssl.conf
# inside <VirtualHost *:443>, e.g. right after the DocumentRoot line, add:
#     Include /etc/apache2/sites-available/paystubissa-api-staging.inc

sudo apache2ctl configtest          # must print "Syntax OK"
sudo systemctl reload apache2
```

Until the API process is running, `https://staging.paystubissa.com/api/health`
returns a 503 from Apache. That is expected at this point.

## 6. First deploy

Push the branch as `staging` (or run **Deploy to staging** manually from the
Actions tab on your branch). The workflow:

1. tests and builds the client and the server;
2. rsyncs `server/dist`, the manifests and `ecosystem.config.cjs` to the API folder;
3. runs `npm ci --omit=dev` there (builds/downloads the native SQLite binary for
   the VPS's Node) and `pm2 startOrReload … paystub-api-staging`;
4. rsyncs `build/` to the staging docroot;
5. smoke-tests the homepage and `/api/health` (expects `paypalEnv: sandbox`).

Then verify by hand:

```bash
curl -s https://staging.paystubissa.com/api/health
pm2 status                                   # as paystubissa
pm2 logs paystub-api-staging --lines 50
```

and make a sandbox purchase on `https://staging.paystubissa.com/create`. Check
the ledger afterwards:

```bash
cd ~/apps/staging/server
node -e "const D=require('better-sqlite3');console.table(new D('data/orders.sqlite',{readonly:true}).prepare('select id,status,total_cents,captured_cents,captured_at from orders order by created_at desc limit 5').all())"
```

## PayPal webhook (once per environment)

The webhook lets PayPal tell the server about a payment directly: one the browser never
reported, a refund, a chargeback, a dispute. Until it is set up the endpoint answers 503 and
nothing else changes. Do staging (the **sandbox** app) first, then production (the **live** app).

1. In the [PayPal developer dashboard](https://developer.paypal.com/dashboard/applications),
   pick **Sandbox** (staging) or **Live** (production) at the top, open the app whose client id
   is in that environment's `.env`, and under **Webhooks** choose **Add Webhook**.
2. Webhook URL: `https://staging.paystubissa.com/api/payments/webhook` for the sandbox app,
   `https://paystubissa.com/api/payments/webhook` for the live app.
3. Tick these events and save:
   - Payment capture completed
   - Payment capture denied (and "declined" if listed)
   - Payment capture refunded
   - Payment capture reversed
   - Customer dispute created
4. Copy the **Webhook ID** PayPal shows for the new webhook into that environment's `.env`
   and restart the API:

   ```bash
   sudo -iu paystubissa
   nano ~/apps/staging/server/.env          # or ~/apps/production/server/.env
   #   PAYPAL_WEBHOOK_ID=<the Webhook ID>
   cd ~/apps/staging/server && pm2 reload ecosystem.config.cjs --only paystub-api-staging --update-env
   #   production: cd ~/apps/production/server && pm2 reload ecosystem.config.cjs --only paystub-api --update-env
   ```

5. Check: `curl -s https://staging.paystubissa.com/api/health` shows `"webhook":true`. Make a
   sandbox purchase, then `node scripts/query.js webhooks` in the server folder lists a
   `PAYMENT.CAPTURE.COMPLETED` row with outcome `already_completed`. Refund that payment from the
   sandbox business account and a `PAYMENT.CAPTURE.REFUNDED` row with outcome `refunded` follows.

The dashboard's "Webhooks simulator" sends mock events that PayPal's verify API does not vouch
for, so the server answers them with 400 `WEBHOOK_SIGNATURE`. That is correct; test with a real
sandbox payment. PayPal re-sends an event it did not get a 2xx for, up to 25 times over 3 days.

## Admin dashboard (once per environment, optional)

The private dashboard at `/admin` stays off until its two secrets are in `.env`. Until then every
`/api/admin/*` path answers 404 and `/api/health` shows `"admin":false`.

> **Run every step below as the deploy user, never as root.** `node scripts/admin-setup.js`, editing
> `.env` and `pm2 reload ...` all belong to the user that owns the PM2 processes (`paystubissa`):
> `su - paystubissa` (or `sudo -u paystubissa -i`) first. Root's PM2 has no such app, so a reload there
> *starts a second copy* that cannot take the port and restarts in a loop, while the real API keeps
> running with the old settings and `/api/health` keeps saying `"admin":false`.
>
> **Recovery, if that happened:** as root, `pm2 delete <app>` (for example `paystub-api-staging`) and
> `pm2 save --force`; check that `server/.env` and `server/data/` still belong to the deploy user
> (`ls -l`; `chown -R paystubissa:paystubissa` if root touched them); then log in as the deploy user and
> repeat the reload (step 4).

The first start after the traffic-sources release (stage 2) builds the permanent daily totals once from
the existing events (seconds on a large table) and adds two indexes on `telemetry_events` (the
indexes are made at boot before the API listens; the totals right after it starts listening).

> **Before deploying, count the events.** Building the totals blocks the API (checkout included) for a
> few seconds per million events. As the deploy user, in `server/`:
> `node scripts/query.js --sql "SELECT COUNT(*) AS events FROM telemetry_events"`. With several million,
> deploy at a quiet hour.
>
> **Rolling back is not free.** An API from before this release prunes events older than 90 days
> without writing their daily totals first, so every day it deletes while it runs stays a permanent gap
> in the 12-month and all-time views. Roll back only for a real fault, and move forward again soon.

1. **Deploy the API first.** The order request now carries `meta.templateKey`, which an API from
   before this release rejects as an unknown field, so checkout would fail if the new site build
   were served against it. Both workflows already do it in this order: they ship and reload the API,
   check `/api/health`, and only then rsync `build/` to the docroot. Do not copy `build/` by hand ahead of an API reload.
2. **Make the secrets**, as the deploy user in a terminal (not piped, not over a script):
   ```bash
   cd ~/apps/staging/server        # production: ~/apps/production/server
   node scripts/admin-setup.js
   ```
   It asks for the password twice (at least 12 characters, nothing echoed) and prints
   `ADMIN_PASSWORD_HASH=...`, `ADMIN_TOTP_SECRET=...` and an `otpauth://` address. It writes no file.
3. **Edit `.env`** (`nano .env`) and paste the two lines. Add the secret to an authenticator app
   (type it in, or turn the `otpauth://` address into a QR code on your own computer; do not paste it into an online QR site).
   Optional lines: `ADMIN_TIMEZONE=America/Los_Angeles`, `ADMIN_SESSION_IDLE_MINUTES=30`, `ADMIN_SESSION_MAX_HOURS=12`.
4. **Reload:** `pm2 reload ecosystem.config.cjs --only paystub-api-staging --update-env`
   (production: `--only paystub-api`).
5. **Check:** `curl -s https://staging.paystubissa.com/api/health` shows `"admin":true`, then sign in at
   `https://staging.paystubissa.com/admin`. If it still says `false`, `pm2 logs <app>` names the problem
   (both values are required; a malformed one stops the API at boot with the field named).
6. **Optional, keep it out of search results:** the page already carries a noindex tag. To add the header,
   put `<LocationMatch "^/admin">` with `Header always set X-Robots-Tag "noindex, nofollow"` in the Apache include and reload Apache (sudo, by hand).

**Rotating** the password or the authenticator secret: run step 2 again, replace the old line(s) in
`.env`, and run step 4. Sign-ins made before the reload keep working until they expire (idle 30 minutes, 12 hours at most) or the
next sign-in, which ends them (a sign-in deletes every other session; the reload does not). After a suspected leak, sign in again at once: a session opened before the rotation stays live until it expires or that next sign-in.

**Rollback.** Rolling the API back to a version before this release while the new site build is live breaks checkout (the old API rejects `meta.templateKey` with 400). Roll the site back first, or together with the API.

**Locked out.** Five failed sign-ins from one address within 15 minutes lock that address for 15 minutes
from its last failure. Thirty failures from all addresses within an hour lock every address that has not
signed in successfully in the last 30 days, the same way; an address that has is not held by that global
rule, so a stranger cannot keep you out, but its own five-failure rule still applies. The lock clears by itself
when the time passes. There is no unlock command and none is needed: wait 15 minutes, then sign in with the
correct password and a fresh code (a code is accepted only once, so wait for the next one after a failed try).
Attempts made while locked do not extend it. If you are locked out from a new address while an attack is
running, wait for the window to pass or sign in from a network you used in the last 30 days.
The failures are counted from the `admin_audit` table, so restarting the API does not clear a lock. If you
have lost the authenticator or the password, run step 2 and 4 again.

## Operations page and restarts

The first start of the operations release adds three small tables (migrations 8 and 9, instant) and
begins recording request timing; the Operations page fills from then on and the first minutes are empty.
Every deploy and every `pm2 reload` is one restart: the API records a row in `process_starts` each time it
boots, and the Operations page shows it. That is normal. The "Needs attention" restart warning appears only
when the last 24 hours hold **four or more separate restart events**; starts within 5 minutes of the
first start of a group count as one event, so a deploy that retries does not raise it. As ever, run
`pm2` and `node scripts/query.js` as the deploy user, never root.

## Troubleshooting

- **`/api/health` is 503** — Node is not listening on the port. `pm2 status`,
  `pm2 logs paystub-api-staging`. A config error (missing `.env` value) exits at
  startup with the exact field named.
- **`/api/health` returns HTML** — the proxy `Include` is missing from the
  `-le-ssl.conf` vhost (step 5), so the SPA fallback answered.
- **Checkout says "temporarily unavailable"** — same cause as above, seen from
  the browser.
- **Checkout shows "payment options could not be loaded"** — the PayPal SDK rejected the
  client id. Usually a paste glitch in `.env`. Check the length without printing the value
  (a PayPal client id is 80–82 characters):
  `grep '^PAYPAL_CLIENT_ID=' .env | cut -d= -f2- | tr -d '
' | wc -c`
  Re-paste the id in `nano .env`, then `pm2 restart <app> --update-env`.
- **PayPal popup asks for a real login / phone code** — the server is on the
  wrong credentials. `/api/health` must say `sandbox` on staging.
- **`npm ci` fails on better-sqlite3** — `build-essential` missing (step 1), or
  Node major changed since the lockfile; re-run step 1.

---

## Production (after staging passes)

Same recipe with the production column of the table: API folder
`~/apps/production/server`, `.env` with **live** credentials and `PORT=4000`,
include file `paystubissa-api.inc` pointing at `127.0.0.1:4000`, `Include`d from
`paystubissa.com.conf` and `paystubissa.com-le-ssl.conf`, PM2 app `paystub-api`.
Then extend `deploy.yml` with the same server steps as `deploy-staging.yml`.
Order matters: the production API must answer `/api/health` **before** the
client build that calls it is merged to `master`.
