import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type OrderStatus = 'CREATED' | 'COMPLETED' | 'FAILED';

export interface OrderRow {
  id: string;
  status: OrderStatus;
  paypal_env: string;
  currency: string;
  total_cents: number;
  quote_json: string;
  coupon_code: string | null;
  client_meta_json: string | null;
  capture_id: string | null;
  captured_cents: number | null;
  capture_json: string | null;
  failure_reason: string | null;
  created_at: string;
  captured_at: string | null;
  updated_at: string;
  content_fp: string | null;
  corrects_order_id: string | null;
  /** Set from PayPal webhooks; the browser flow never writes these. */
  refunded_cents: number | null;
  refunded_at: string | null;
  reversed_at: string | null;
  disputed_at: string | null;
}

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS orders (
     id               TEXT PRIMARY KEY,
     status           TEXT NOT NULL CHECK (status IN ('CREATED','COMPLETED','FAILED')),
     paypal_env       TEXT NOT NULL,
     currency         TEXT NOT NULL,
     total_cents      INTEGER NOT NULL,
     quote_json       TEXT NOT NULL,
     coupon_code      TEXT,
     client_meta_json TEXT,
     capture_id       TEXT,
     captured_cents   INTEGER,
     capture_json     TEXT,
     failure_reason   TEXT,
     created_at       TEXT NOT NULL,
     captured_at      TEXT,
     updated_at       TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS orders_status_created ON orders (status, created_at);`,

  // 2 — telemetry events (client journey + server payment milestones) and the funnel view.
  `CREATE TABLE IF NOT EXISTS telemetry_events (
     id          INTEGER PRIMARY KEY,
     received_at TEXT    NOT NULL,
     ts          TEXT    NOT NULL,
     source      TEXT    NOT NULL CHECK (source IN ('client','server')),
     visitor_id  TEXT,
     session_id  TEXT,
     code        INTEGER NOT NULL,
     name        TEXT    NOT NULL,
     level       TEXT    NOT NULL CHECK (level IN ('info','warn','error')),
     props_json  TEXT,
     user_agent  TEXT
   );
   CREATE INDEX IF NOT EXISTS telemetry_events_session ON telemetry_events (session_id, ts);
   CREATE INDEX IF NOT EXISTS telemetry_events_code    ON telemetry_events (code, ts);
   CREATE INDEX IF NOT EXISTS telemetry_events_time    ON telemetry_events (received_at);
   CREATE VIEW IF NOT EXISTS telemetry_sessions AS
   SELECT session_id,
          MIN(visitor_id)                                                         AS visitor_id,
          MIN(ts)                                                                 AS started_at,
          MAX(ts)                                                                 AS last_seen_at,
          COUNT(*)                                                                AS events,
          MAX(CASE WHEN code = 1101 THEN 1 ELSE 0 END)                            AS entered_wizard,
          MAX(CASE WHEN code = 1103 THEN json_extract(props_json, '$.step') END)  AS max_step_completed,
          MAX(CASE WHEN code = 1201 THEN 1 ELSE 0 END)                            AS picked_template,
          MAX(CASE WHEN code = 1302 THEN 1 ELSE 0 END)                            AS started_payment,
          MAX(CASE WHEN code IN (1304, 2102) THEN 1 ELSE 0 END)                   AS paid,
          COALESCE(MAX(CASE WHEN code = 2102 THEN json_extract(props_json, '$.orderId') END),
                   MAX(CASE WHEN code = 1304 THEN json_extract(props_json, '$.orderId') END)) AS order_id,
          MAX(CASE WHEN code IN (1401, 1403) THEN 1 ELSE 0 END)                   AS printed_or_downloaded,
          SUM(CASE WHEN level = 'error' THEN 1 ELSE 0 END)                        AS errors
   FROM telemetry_events
   WHERE session_id IS NOT NULL
   GROUP BY session_id;`,

  // 3 — paid stub lock: a content fingerprint per order, and single-use correction codes.
  `ALTER TABLE orders ADD COLUMN content_fp TEXT;
   ALTER TABLE orders ADD COLUMN corrects_order_id TEXT;
   CREATE TABLE correction_codes (
     code             TEXT PRIMARY KEY,
     order_id         TEXT NOT NULL,
     max_qty          INTEGER NOT NULL,
     created_at       TEXT NOT NULL,
     expires_at       TEXT NOT NULL,
     used_at          TEXT,
     used_by_order_id TEXT
   );`,

  // 4 — PayPal webhooks: what PayPal reported after the sale, and each event processed once.
  // The event body is not stored (a dispute carries the buyer's name and messages).
  `ALTER TABLE orders ADD COLUMN refunded_cents INTEGER;
   ALTER TABLE orders ADD COLUMN refunded_at TEXT;
   ALTER TABLE orders ADD COLUMN reversed_at TEXT;
   ALTER TABLE orders ADD COLUMN disputed_at TEXT;
   CREATE INDEX IF NOT EXISTS orders_capture_id ON orders (capture_id);
   CREATE TABLE paypal_webhook_events (
     id           TEXT PRIMARY KEY,
     event_type   TEXT NOT NULL,
     received_at  TEXT NOT NULL,
     outcome      TEXT NOT NULL,
     order_id     TEXT,
     capture_id   TEXT,
     amount_cents INTEGER
   );
   CREATE INDEX paypal_webhook_events_time ON paypal_webhook_events (received_at);`,

  // 5 - admin dashboard: one session at a time (token stored hashed), an audit trail, and
  // small key/value state (the last TOTP step used).
  `CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ip TEXT, user_agent TEXT);
   CREATE TABLE admin_audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, ip TEXT, user_agent TEXT, order_id TEXT);
   CREATE INDEX admin_audit_time ON admin_audit (at);
   CREATE INDEX admin_audit_event ON admin_audit (event, ip, at);
   CREATE TABLE admin_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,

  // 6 - where each visit came from (referrer host and landing path only, no IP, no full URL),
  // and daily roll-ups that outlive the raw telemetry. Additive: no existing table changes.
  `CREATE TABLE telemetry_visits (
     session_id    TEXT PRIMARY KEY,
     visitor_id    TEXT NOT NULL,
     started_at    TEXT NOT NULL,
     local_day     TEXT NOT NULL,
     referrer_host TEXT,
     source        TEXT NOT NULL,
     utm_source    TEXT,
     utm_medium    TEXT,
     utm_campaign  TEXT,
     landing_path  TEXT,
     device        TEXT NOT NULL,
     is_bot        INTEGER NOT NULL
   );
   CREATE INDEX telemetry_visits_day ON telemetry_visits (local_day);
   CREATE TABLE daily_stats (
     day    TEXT NOT NULL,
     metric TEXT NOT NULL,
     dim    TEXT NOT NULL DEFAULT '',
     value  REAL NOT NULL,
     PRIMARY KEY (day, metric, dim)
   );`,

  // 7 - the daily roll-up reads telemetry by time of day and asks whether a visitor was seen before;
  // without these it scans the whole table for each day.
  `CREATE INDEX IF NOT EXISTS telemetry_events_ts ON telemetry_events (ts);
   CREATE INDEX IF NOT EXISTS telemetry_events_visitor ON telemetry_events (visitor_id, ts);`,

  // 8 - operations: request timing per minute, route pattern and status class (counts and durations only: no IP, no path
  // parameter, no query string), one row per process start, and one row per prune or roll-up run.
  `CREATE TABLE api_request_stats (
     minute       TEXT NOT NULL,
     route        TEXT NOT NULL,
     status_class TEXT NOT NULL,
     count        INTEGER NOT NULL,
     sum_ms       REAL NOT NULL,
     max_ms       REAL NOT NULL,
     buckets_json TEXT NOT NULL,
     PRIMARY KEY (minute, route, status_class)
   );
   CREATE TABLE process_starts (at TEXT PRIMARY KEY);
   CREATE TABLE job_runs (id INTEGER PRIMARY KEY, job TEXT NOT NULL, at TEXT NOT NULL, detail TEXT);
   CREATE INDEX job_runs_job ON job_runs (job, at);`,

  // 9 - operations: request timing summed per whole hour (bucket counts as plain integer columns), so the 7 and 30 day
  // views read a few thousand rows instead of every minute row. Built from api_request_stats by rollupRequestHours.
  `CREATE TABLE api_request_hourly (
     hour         TEXT NOT NULL,
     route        TEXT NOT NULL,
     status_class TEXT NOT NULL,
     count        INTEGER NOT NULL,
     sum_ms       REAL NOT NULL,
     max_ms       REAL NOT NULL,
     b0 INTEGER NOT NULL, b1 INTEGER NOT NULL, b2 INTEGER NOT NULL, b3 INTEGER NOT NULL, b4 INTEGER NOT NULL,
     b5 INTEGER NOT NULL, b6 INTEGER NOT NULL, b7 INTEGER NOT NULL, b8 INTEGER NOT NULL, b9 INTEGER NOT NULL,
     PRIMARY KEY (hour, route, status_class)
   );`,
];

/** Open (creating if needed) the SQLite file and bring the schema up to date. */
export function openDatabase(file: string): Database.Database {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Database.Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();

  const apply = db.transaction((sql: string, next: number) => {
    db.exec(sql);
    db.prepare('UPDATE schema_version SET version = ?').run(next);
  });
  while (version < MIGRATIONS.length) {
    apply(MIGRATIONS[version], version + 1);
    version += 1;
  }
}
