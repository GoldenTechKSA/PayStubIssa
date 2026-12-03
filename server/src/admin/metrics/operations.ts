import type Database from 'better-sqlite3';
import type { AdminCtx } from '../../routes/admin';
import type { AuditRow } from '../auth-service';
import { lastJob } from '../job-runs';
import { hourlyCoveredUntil } from '../request-hours';
import { BUCKET_EDGES_MS, percentile } from '../request-stats';
import { INTAKE_REJECTED_METRIC, INTAKE_SCRUBBED_METRIC } from '../rollup';
import { addDays, dayClock, localDay, rangeBounds } from '../time';
import type { OperationsResponse, OpsRange } from '../types';
import { spikeOf } from './attention';
import { S } from '../../telemetry/codes';
import { RAW_EVENT_LIMIT } from '../rollup';
import { realProbe, storageStats, type StorageProbe } from './storage';

export type { OperationsResponse, OpsRange, StorageProbe };

const HOUR_MS = 3600000;
const MESSAGE_CAP = 120;
const TEXT_CAP = 80;
const AGENT_CAP = 200;
const LATEST = 20;

/**
 * Browser (client) site codes, copied from src/telemetry/codes.ts, which the server cannot import. The test
 * `admin-operations.test.ts` reads that file and fails when any of these numbers stops matching its name, so a
 * renumbering cannot silently break this page. Server codes come from the server registry `S`.
 */
export const CLIENT_CODES = {
  PERF_PAGE_LOAD: 1003,
  PAYMENT_BUTTONS_FAILED: 1307,
  UNLOCK_CONTENT_MISMATCH: 1311,
  PDF_GENERATED: 1403,
  PDF_FAILED: 1404,
  PAYMENT_FAILED: 1305,
  ERROR_WINDOW: 1901,
  ERROR_UNHANDLED_REJECTION: 1902,
  ERROR_BOUNDARY: 1903,
} as const;
const C = CLIENT_CODES;
const BROWSER_ERRORS: number[] = [C.ERROR_WINDOW, C.ERROR_UNHANDLED_REJECTION, C.ERROR_BOUNDARY];
const SERVER_ERRORS: number[] = [S.PAYMENTS_CAPTURE_FAILED.code, S.PAYMENTS_ORDER_CREATE_FAILED.code];
/** Error-level events worth listing: payment failures, button and PDF failures, browser and server errors. */
const ERROR_CODES = [C.PAYMENT_FAILED, C.PAYMENT_BUTTONS_FAILED, C.PDF_FAILED, ...BROWSER_ERRORS, ...SERVER_ERRORS];
const CODE = {
  started: S.PAYMENTS_ORDER_CREATED.code,
  captured: S.PAYMENTS_ORDER_CAPTURED.code,
  captureFailed: S.PAYMENTS_CAPTURE_FAILED.code,
  createFailed: S.PAYMENTS_ORDER_CREATE_FAILED.code,
  buttonsFailed: C.PAYMENT_BUTTONS_FAILED,
  pdfGenerated: C.PDF_GENERATED,
  pdfFailed: C.PDF_FAILED,
  mismatch: C.UNLOCK_CONTENT_MISMATCH,
  pageLoad: C.PERF_PAGE_LOAD,
  webhookRejected: S.PAYMENTS_WEBHOOK_REJECTED.code,
} as const;

const cap = (v: unknown, n: number): string => String(v ?? '').slice(0, n);
const minuteKey = (iso: string) => iso.slice(0, 16) + 'Z';
const hourIso = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();

interface Window {
  from: string;
  to: string;
  /** local days the window touches, oldest first */
  days: string[];
}

function windowOf(ctx: AdminCtx, range: OpsRange): Window {
  const now = ctx.now();
  if (range === '24h') {
    const startMs = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
    const from = new Date(startMs).toISOString();
    const days: string[] = [];
    for (let d = localDay(from, ctx.tz), last = localDay(now.toISOString(), ctx.tz); d <= last; d = addDays(d, 1)) days.push(d);
    return { from, to: new Date(startMs + 24 * HOUR_MS).toISOString(), days };
  }
  const b = rangeBounds(range, now, ctx.tz);
  return { from: b.from!, to: b.to, days: b.days };
}

const EDGES = BUCKET_EDGES_MS;
const BUCKET_COLUMNS = Array.from({ length: EDGES.length + 1 }, (_, i) => `b${i}`);
const sumColumns = (expr: (i: number) => string) => BUCKET_COLUMNS.map((c, i) => `SUM(${expr(i)}) AS ${c}`).join(', ');
/**
 * The window is read from two places, all summing done in SQL: whole hours already summed into api_request_hourly (a few
 * thousand rows for 30 days), and the minute rows of the hours not summed yet (at most the current hour and a few
 * minutes, or everything on a fresh install). A minute row whose bucket JSON is malformed counts as zeros.
 */
const HOURLY_SQL = `SELECT route, SUM(count) AS n, SUM(CASE WHEN status_class = '5xx' THEN count ELSE 0 END) AS e, MAX(max_ms) AS mx,
  ${sumColumns(i => `b${i}`)} FROM api_request_hourly WHERE hour >= @from AND hour < @to GROUP BY route`;
const MINUTE_SQL = `SELECT route, SUM(count) AS n, SUM(CASE WHEN status_class = '5xx' THEN count ELSE 0 END) AS e, MAX(max_ms) AS mx,
  ${sumColumns(i => `CASE WHEN json_valid(buckets_json) THEN COALESCE(json_extract(buckets_json, '$[${i}]'), 0) ELSE 0 END`)}
  FROM api_request_stats WHERE minute >= @from AND minute < @to GROUP BY route`;

type RouteRow = { route: string; n: number; e: number; mx: number } & Record<string, number | string>;

function apiFigures(db: Database.Database, w: Window) {
  const from = minuteKey(w.from);
  const to = minuteKey(w.to);
  const covered = hourlyCoveredUntil(db);
  const split = covered === null ? from : covered < from ? from : covered > to ? to : covered;
  const hourly = split > from ? (db.prepare(HOURLY_SQL).all({ from, to: split }) as RouteRow[]) : [];
  const minutes = split < to ? (db.prepare(MINUTE_SQL).all({ from: split, to }) as RouteRow[]) : [];
  const byRoute = new Map<string, { n: number; e: number; mx: number; buckets: number[] }>();
  for (const r of [...hourly, ...minutes]) {
    const cur = byRoute.get(r.route) ?? { n: 0, e: 0, mx: 0, buckets: new Array<number>(EDGES.length + 1).fill(0) };
    cur.n += r.n;
    cur.e += r.e;
    cur.mx = Math.max(cur.mx, r.mx);
    BUCKET_COLUMNS.forEach((c, i) => (cur.buckets[i] += Number(r[c])));
    byRoute.set(r.route, cur);
  }
  const total = new Array<number>(EDGES.length + 1).fill(0);
  let requests = 0;
  let errors5xx = 0;
  let max = 0;
  const routes = [...byRoute].map(([route, r]) => {
    r.buckets.forEach((v, i) => (total[i] += v));
    requests += r.n;
    errors5xx += r.e;
    max = Math.max(max, r.mx);
    return { route: cap(route, 120), requests: r.n, errors5xx: r.e, p95Ms: percentile(EDGES, r.buckets, 0.95, r.mx) };
  });
  const slowRoutes = routes
    .filter(r => r.requests > 0)
    .sort((a, b) => (b.p95Ms ?? -1) - (a.p95Ms ?? -1) || b.requests - a.requests || (a.route < b.route ? -1 : 1))
    .slice(0, 10);
  return {
    requests,
    errors5xx,
    errorRate: requests > 0 ? errors5xx / requests : null,
    p50Ms: percentile(EDGES, total, 0.5, max),
    p95Ms: percentile(EDGES, total, 0.95, max),
    slowRoutes,
  };
}

function restartFigures(db: Database.Database, w: Window) {
  const latest = db.prepare('SELECT MAX(at) AS at FROM process_starts').get() as { at: string | null };
  const inRange = (db.prepare('SELECT COUNT(*) AS n FROM process_starts WHERE at >= ? AND at < ?').get(w.from, w.to) as { n: number }).n;
  const oldest = (db.prepare('SELECT MIN(at) AS at FROM process_starts').get() as { at: string | null }).at;
  const firstIsInRange = oldest !== null && oldest >= w.from && oldest < w.to;
  return { startedAt: latest.at, restarts: Math.max(0, inRange - (firstIsInRange ? 1 : 0)) };
}

/** Whether no more than `limit` events of these codes fall in the window: an indexed count on (code, ts) that stops one past the limit. */
function fits(db: Database.Database, codes: number[], w: Window, limit: number): boolean {
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM telemetry_events WHERE code IN (${codes.join(',')}) AND ts >= ? AND ts < ? LIMIT ?)`).get(w.from, w.to, limit + 1) as { n: number }).n;
  return n <= limit;
}

/** p50 and p75 by nearest rank from one sorted pass. Above the event limit nothing is read: null percentiles, tooMany. */
function pageLoad(db: Database.Database, w: Window, limit: number): OperationsResponse['pageLoad'] {
  if (!fits(db, [CODE.pageLoad], w, limit)) return { p50Ms: null, p75Ms: null, samples: null, tooMany: true };
  const rows = db
    .prepare(
      `SELECT v, rn, c FROM (
         SELECT v, ROW_NUMBER() OVER (ORDER BY v) AS rn, COUNT(*) OVER () AS c FROM (
           SELECT CAST(json_extract(props_json, '$.ms') AS REAL) AS v FROM telemetry_events
            WHERE code = ${CODE.pageLoad} AND ts >= @from AND ts < @to AND json_type(props_json, '$.ms') IN ('integer', 'real')))
       WHERE rn = (c + 1) / 2 OR rn = (3 * c + 3) / 4`,
    )
    .all({ from: w.from, to: w.to }) as { v: number; rn: number; c: number }[];
  if (rows.length === 0) return { p50Ms: null, p75Ms: null, samples: 0, tooMany: false };
  const c = rows[0].c;
  const at = (rank: number) => Math.round(rows.find(r => r.rn === rank)!.v);
  return { p50Ms: at(Math.floor((c + 1) / 2)), p75Ms: at(Math.floor((3 * c + 3) / 4)), samples: c, tooMany: false };
}

function errorSeries(db: Database.Database, ctx: AdminCtx, range: OpsRange, w: Window): OperationsResponse['errorsOverTime'] {
  const rows = db
    .prepare(
      `SELECT substr(ts, 1, 13) AS h,
              SUM(CASE WHEN code IN (${BROWSER_ERRORS.join(',')}) THEN 1 ELSE 0 END) AS browser,
              SUM(CASE WHEN code IN (${SERVER_ERRORS.join(',')}) THEN 1 ELSE 0 END) AS server
         FROM telemetry_events WHERE code IN (${[...BROWSER_ERRORS, ...SERVER_ERRORS].join(',')}) AND ts >= @from AND ts < @to GROUP BY h`,
    )
    .all({ from: w.from, to: w.to }) as { h: string; browser: number; server: number }[];
  if (range === '24h') {
    const start = Date.parse(w.from);
    const points = Array.from({ length: 24 }, (_, i) => ({ at: new Date(start + i * HOUR_MS).toISOString(), browser: 0, server: 0 }));
    const byHour = new Map(points.map(p => [p.at.slice(0, 13), p]));
    for (const r of rows) {
      const p = byHour.get(r.h);
      if (p) {
        p.browser += r.browser;
        p.server += r.server;
      }
    }
    return points;
  }
  const points = w.days.map(day => ({ at: day, browser: 0, server: 0 }));
  const byDay = new Map(points.map(p => [p.at, p]));
  const clock = dayClock(w.days, ctx.tz);
  for (const r of rows) {
    const p = byDay.get(clock.dayOf(`${r.h}:00:00.000Z`));
    if (p) {
      p.browser += r.browser;
      p.server += r.server;
    }
  }
  return points;
}

function checkout(db: Database.Database, ctx: AdminCtx, w: Window): OperationsResponse['checkout'] {
  const codes = [CODE.started, CODE.captured, CODE.captureFailed, CODE.createFailed, CODE.buttonsFailed, CODE.pdfGenerated, CODE.pdfFailed, CODE.mismatch];
  const rows = db
    .prepare(`SELECT code, COUNT(*) AS n FROM telemetry_events WHERE code IN (${codes.join(',')}) AND ts >= @from AND ts < @to GROUP BY code`)
    .all({ from: w.from, to: w.to }) as { code: number; n: number }[];
  const n = (code: number) => rows.find(r => r.code === code)?.n ?? 0;
  return {
    ordersStarted: n(CODE.started),
    captured: n(CODE.captured),
    captureFailed: n(CODE.captureFailed),
    createFailed: n(CODE.createFailed),
    buttonsFailed: n(CODE.buttonsFailed),
    pdfGenerated: n(CODE.pdfGenerated),
    pdfFailed: n(CODE.pdfFailed),
    pdfFailedAboveNormal: spikeOf(db, CODE.pdfFailed, ctx.now().getTime()).spike,
    mismatchShown: n(CODE.mismatch),
  };
}

/** Empty (and `tooMany`) when the window holds more error events than the limit. */
function topErrors(db: Database.Database, w: Window, limit: number): { rows: OperationsResponse['topErrors']; tooMany: boolean } {
  if (!fits(db, ERROR_CODES, w, limit)) return { rows: [], tooMany: true };
  const rows = db
    .prepare(
      `SELECT code, MIN(name) AS name,
              substr(CAST(COALESCE(json_extract(props_json, '$.message'), json_extract(props_json, '$.code'), '') AS TEXT), 1, ${MESSAGE_CAP}) AS msg,
              COUNT(*) AS n, COUNT(DISTINCT session_id) AS sessions, MAX(ts) AS last
         FROM telemetry_events WHERE code IN (${ERROR_CODES.join(',')}) AND ts >= @from AND ts < @to
        GROUP BY code, msg ORDER BY n DESC, last DESC, code LIMIT ${LATEST}`,
    )
    .all({ from: w.from, to: w.to }) as { code: number; name: string; msg: string; n: number; sessions: number; last: string }[];
  return { rows: rows.map(r => ({ code: r.code, name: cap(r.name, 64), message: cap(r.msg, MESSAGE_CAP), count: r.n, sessions: r.sessions, lastAt: r.last })), tooMany: false };
}

function intake(db: Database.Database, w: Window): OperationsResponse['intake'] {
  const rejected = (db.prepare(`SELECT COUNT(*) AS n FROM telemetry_events WHERE code = ${CODE.webhookRejected} AND ts >= ? AND ts < ?`).get(w.from, w.to) as { n: number }).n;
  const sums = db
    .prepare('SELECT metric, SUM(value) AS v FROM daily_stats WHERE metric IN (?, ?) AND dim = \'\' AND day >= ? AND day <= ? GROUP BY metric')
    .all(INTAKE_REJECTED_METRIC, INTAKE_SCRUBBED_METRIC, w.days[0] ?? '', w.days[w.days.length - 1] ?? '') as { metric: string; v: number }[];
  const sum = (m: string) => Math.round(sums.find(s => s.metric === m)?.v ?? 0);
  return { days: w.days, webhookRejected: rejected, batchesRejected: sum(INTAKE_REJECTED_METRIC), scrubbed: sum(INTAKE_SCRUBBED_METRIC) };
}

function retention(db: Database.Database, ctx: AdminCtx): OperationsResponse['retention'] {
  const oldestEvent = (db.prepare('SELECT MIN(ts) AS t FROM telemetry_events').get() as { t: string | null }).t;
  const oldestOrder = (db.prepare('SELECT MIN(created_at) AS t FROM orders').get() as { t: string | null }).t;
  const prunes = ['telemetry_prune', 'orders_prune', 'request_stats_prune'].map(j => lastJob(db, j)?.at).filter((a): a is string => !!a);
  return {
    oldestTelemetryDay: oldestEvent === null ? null : localDay(oldestEvent, ctx.tz),
    oldestOrderAt: oldestOrder,
    lastPrune: prunes.length === 0 ? null : prunes.sort()[prunes.length - 1],
    lastRollup: lastJob(db, 'rollup')?.at ?? null,
  };
}

export function operationsSummary(
  db: Database.Database,
  ctx: AdminCtx,
  range: OpsRange,
  extra: { webhookConfigured: boolean; audit: AuditRow[]; databasePath?: string; storage?: StorageProbe },
): OperationsResponse {
  const w = windowOf(ctx, range);
  const limit = ctx.rawEventLimit ?? RAW_EVENT_LIMIT;
  const errors = topErrors(db, w, limit);
  const api = apiFigures(db, w);
  const { startedAt, restarts } = restartFigures(db, w);
  const lastWebhook = (db.prepare('SELECT MAX(received_at) AS t FROM paypal_webhook_events').get() as { t: string | null }).t;
  const webhookEvents = db
    .prepare(`SELECT received_at, event_type, outcome, amount_cents FROM paypal_webhook_events ORDER BY received_at DESC, id DESC LIMIT ${LATEST}`)
    .all() as { received_at: string; event_type: string; outcome: string; amount_cents: number | null }[];
  return {
    range,
    api: { startedAt, restarts, requests: api.requests, errors5xx: api.errors5xx, errorRate: api.errorRate, p50Ms: api.p50Ms, p95Ms: api.p95Ms },
    paypal: { env: ctx.paypalEnv, webhookConfigured: extra.webhookConfigured, lastWebhookAt: lastWebhook },
    pageLoad: pageLoad(db, w, limit),
    storage: { ...storageStats(extra.databasePath, extra.storage ?? realProbe), processRssBytes: process.memoryUsage.rss() },
    errorsOverTime: errorSeries(db, ctx, range, w),
    checkout: checkout(db, ctx, w),
    topErrors: errors.rows,
    topErrorsTooMany: errors.tooMany,
    webhookEvents: webhookEvents.map(e => ({ at: e.received_at, eventType: cap(e.event_type, TEXT_CAP), outcome: cap(e.outcome, 40), cents: e.amount_cents })),
    intake: intake(db, w),
    audit: extra.audit.slice(0, LATEST).map(a => ({ ...a, ip: a.ip === null ? null : cap(a.ip, 64), userAgent: a.userAgent === null ? null : cap(a.userAgent, AGENT_CAP) })),
    retention: retention(db, ctx),
    slowRoutes: api.slowRoutes,
  };
}
