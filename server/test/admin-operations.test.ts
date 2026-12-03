import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import type { AuditRow } from '../src/admin/auth-service';
import { attentionItems } from '../src/admin/metrics/attention';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CLIENT_CODES, ERROR_COUNT_SQL, operationsSummary, type StorageProbe } from '../src/admin/metrics/operations';
import { recordJob } from '../src/admin/job-runs';
import { resumHours, rollupRequestHours } from '../src/admin/request-hours';
import { RequestStats } from '../src/admin/request-stats';
import type { AdminCtx } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, rules, testConfig } from './helpers';
import { seedEvent, seedOrder, seedWebhookEvent } from './admin-fixtures';

const NOW = new Date('2026-12-03T20:00:00Z');
const ctx: AdminCtx = { tz: 'America/Los_Angeles', paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => NOW };
const fresh = () => openDatabase(':memory:');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const noProbe: StorageProbe = { fileSize: () => null, statfs: () => { throw new Error('no statfs'); } };
const extra = { webhookConfigured: true, audit: [] as AuditRow[], databasePath: ':memory:', storage: noProbe };
const ops = (db: Database.Database, range: '24h' | '7d' | '30d' = '24h', e: Partial<typeof extra> = {}) => operationsSummary(db, ctx, range, { ...extra, ...e });
const minuteOf = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';

/** buckets: index -> count, the rest zero. */
function seedRequests(db: Database.Database, minute: string, route: string, cls: string, count: number, buckets: Record<number, number>, maxMs = 1): void {
  const arr = Array.from({ length: 10 }, (_, i) => buckets[i] ?? 0);
  db.prepare('INSERT INTO api_request_stats (minute, route, status_class, count, sum_ms, max_ms, buckets_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    minute, route, cls, count, count * 10, maxMs, JSON.stringify(arr),
  );
}
const seedStart = (db: Database.Database, at: string) => db.prepare('INSERT INTO process_starts (at) VALUES (?)').run(at);

describe('operationsSummary: api and slow routes', () => {
  function seeded() {
    const db = fresh();
    seedRequests(db, minuteOf(NOW.getTime() - 2 * HOUR), '/api/payments/config', '2xx', 90, { 1: 60, 3: 30 });
    seedRequests(db, minuteOf(NOW.getTime() - 3 * HOUR), '/api/payments/orders', '5xx', 10, { 8: 10 }, 4000);
    seedRequests(db, minuteOf(NOW.getTime() - 3 * DAY), '/api/payments/config', '2xx', 100, { 0: 100 });
    seedRequests(db, minuteOf(NOW.getTime() - 40 * DAY), '/api/payments/config', '2xx', 500, { 9: 500 }, 9000);
    return db;
  }

  it('counts, rates and percentiles for 24h', () => {
    const o = ops(seeded()).api;
    expect(o).toMatchObject({ requests: 100, errors5xx: 10, errorRate: 0.1, p50Ms: 25, p95Ms: 5000 });
  });

  it('7d adds the older day; 30d leaves out the row older than 30 days', () => {
    const db = seeded();
    expect(ops(db, '7d').api).toMatchObject({ requests: 200, errors5xx: 10, p50Ms: 10, p95Ms: 100 });
    expect(ops(db, '30d').api.requests).toBe(200);
  });

  it('slow routes: per route, slowest p95 first', () => {
    expect(ops(seeded()).slowRoutes).toEqual([
      { route: '/api/payments/orders', requests: 10, p95Ms: 5000, errors5xx: 10 },
      { route: '/api/payments/config', requests: 90, p95Ms: 100, errors5xx: 0 },
    ]);
  });

  it('overflow bucket answers the largest recorded duration', () => {
    const db = fresh();
    seedRequests(db, minuteOf(NOW.getTime() - HOUR), '/x', '2xx', 10, { 9: 10 }, 12345);
    expect(ops(db).api.p95Ms).toBe(12345);
  });

  it('no requests: rate and percentiles are null, not 0, and the series is 24 zeros', () => {
    const o = ops(fresh());
    expect(o.api).toMatchObject({ requests: 0, errors5xx: 0, errorRate: null, p50Ms: null, p95Ms: null, startedAt: null, restarts: 0 });
    expect(o.slowRoutes).toEqual([]);
    expect(o.errorsOverTime).toHaveLength(24);
    expect(o.errorsOverTime.every(p => p.browser === 0 && p.server === 0)).toBe(true);
    expect(o.pageLoad).toEqual({ p50Ms: null, p75Ms: null, samples: 0, tooMany: false });
  });

  it('a row with corrupt bucket JSON does not fail the page', () => {
    const db = seeded();
    db.prepare("INSERT INTO api_request_stats (minute, route, status_class, count, sum_ms, max_ms, buckets_json) VALUES (?, '/bad', '2xx', 5, 1, 1, 'nope')").run(minuteOf(NOW.getTime() - HOUR));
    const o = ops(db);
    expect(o.api.requests).toBe(105);
  });
});

describe('operationsSummary: errors', () => {
  const longA = 'A'.repeat(120);
  function seeded() {
    const db = fresh();
    seedEvent(db, { code: 1901, ts: '2026-12-03T19:30:00.000Z', sessionId: 's1', props: { message: longA + '1'.repeat(380) }, level: 'error' });
    seedEvent(db, { code: 1901, ts: '2026-12-03T19:31:00.000Z', sessionId: 's2', props: { message: longA + '2'.repeat(380) }, level: 'error' });
    seedEvent(db, { code: 1902, ts: '2026-12-03T19:40:00.000Z', sessionId: 's1', props: { message: 'rej' }, level: 'error' });
    seedEvent(db, { code: 1903, ts: '2026-12-02T22:05:00.000Z', sessionId: 's3', props: { message: 'boundary' }, level: 'error' });
    seedEvent(db, { code: 2103, ts: '2026-12-03T19:10:00.000Z', sessionId: 's1', props: { orderId: 'O', code: 'PAYPAL_X' }, source: 'server', level: 'error' });
    seedEvent(db, { code: 2104, ts: '2026-12-03T19:50:00.000Z', sessionId: 's4', props: { code: 'PAYPAL_Y' }, source: 'server', level: 'error' });
    seedEvent(db, { code: 1901, ts: ago(40 * DAY), sessionId: 's9', props: { message: 'old' }, level: 'error' });
    return db;
  }

  it('hourly series for 24h, zero-filled, browser and server apart', () => {
    const s = ops(seeded()).errorsOverTime;
    expect(s).toHaveLength(24);
    expect(s[0].at).toBe('2026-12-02T21:00:00.000Z');
    expect(s[23].at).toBe('2026-12-03T20:00:00.000Z');
    expect(s.filter(p => p.browser || p.server)).toEqual([
      { at: '2026-12-02T22:00:00.000Z', browser: 1, server: 0 },
      { at: '2026-12-03T19:00:00.000Z', browser: 3, server: 2 },
    ]);
  });

  it('daily series (admin time zone) for 7d and 30d', () => {
    const s7 = ops(seeded(), '7d').errorsOverTime;
    expect(s7.map(p => p.at)).toEqual(['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
    expect(s7.filter(p => p.browser || p.server)).toEqual([
      { at: '2026-12-02', browser: 1, server: 0 },
      { at: '2026-12-03', browser: 3, server: 2 },
    ]);
    expect(ops(seeded(), '30d').errorsOverTime).toHaveLength(30);
  });

  it('a daily-series event takes its day in the admin zone, and a 24h event on the first hour edge counts', () => {
    const db = fresh();
    seedEvent(db, { code: 1901, ts: '2026-12-03T05:00:00.000Z', props: { message: 'a' }, level: 'error' }); // 21:00 on Dec 2 in Los Angeles
    seedEvent(db, { code: 1901, ts: '2026-12-02T21:00:00.000Z', props: { message: 'b' }, level: 'error' }); // exactly the first hour of the 24h window
    seedEvent(db, { code: 1901, ts: '2026-12-02T20:59:59.999Z', props: { message: 'c' }, level: 'error' }); // one ms before it
    const day = ops(db, '7d').errorsOverTime;
    expect(day.find(p => p.at === '2026-12-02')!.browser).toBe(3);
    expect(day.find(p => p.at === '2026-12-03')!.browser).toBe(0);
    const hours = ops(db).errorsOverTime;
    expect(hours[0]).toEqual({ at: '2026-12-02T21:00:00.000Z', browser: 1, server: 0 });
    expect(hours.reduce((a, p) => a + p.browser, 0)).toBe(2);
  });

  it('the per-bucket error count is a covering-index search with no temp B-tree', () => {
    const db = fresh();
    for (const codes of [[1901, 1902, 1903], [2103, 2104]]) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${ERROR_COUNT_SQL(codes)}`).all('2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z') as { detail: string }[]).map(r => r.detail).join(' | ');
      expect(plan).toMatch(/COVERING INDEX/);
      expect(plan).not.toMatch(/TEMP B-TREE/);
    }
  });

  it('daily buckets use the exact local day bounds on a DST day', () => {
    const db = fresh();
    const ctxDst = { ...ctx, now: () => new Date('2026-03-09T20:00:00Z') };
    // US spring-forward was 2026-03-08: that local day is 23 hours long (08:00Z to 07:00Z next day)
    seedEvent(db, { code: 1901, ts: '2026-03-09T06:59:59.000Z', props: { message: 'a' }, level: 'error' });
    seedEvent(db, { code: 1901, ts: '2026-03-09T07:00:00.000Z', props: { message: 'b' }, level: 'error' });
    const s = operationsSummary(db, ctxDst, '7d', extra).errorsOverTime;
    expect(s.find(p => p.at === '2026-03-08')!.browser).toBe(1);
    expect(s.find(p => p.at === '2026-03-09')!.browser).toBe(1);
  });

  it('two [1901] events with the same first 120 characters are one row, message 120 long', () => {
    const top = ops(seeded()).topErrors;
    expect(top[0]).toMatchObject({ code: 1901, name: 'EVT_1901', message: longA, count: 2, sessions: 2, lastAt: '2026-12-03T19:31:00.000Z' });
    expect(top[0].message).toHaveLength(120);
    expect(top.map(t => [t.code, t.message, t.count])).toEqual([
      [1901, longA, 2],
      [2104, 'PAYPAL_Y', 1],
      [1902, 'rej', 1],
      [2103, 'PAYPAL_X', 1],
      [1903, 'boundary', 1],
    ]);
  });

  it('keeps at most 20 rows', () => {
    const db = fresh();
    for (let i = 0; i < 30; i++) seedEvent(db, { code: 1901, ts: ago(HOUR), props: { message: `m${i}` }, level: 'error' });
    expect(ops(db).topErrors).toHaveLength(20);
  });
});

describe('operationsSummary: checkout, page load, intake', () => {
  function seeded() {
    const db = fresh();
    const put = (code: number, n: number, ts = ago(HOUR), source: 'client' | 'server' = 'client') => {
      for (let i = 0; i < n; i++) seedEvent(db, { code, ts, source, sessionId: `s${i}`, props: { message: 'm' } });
    };
    put(2101, 4, undefined, 'server');
    put(2102, 3, undefined, 'server');
    put(2103, 1, undefined, 'server');
    put(2104, 2, undefined, 'server');
    put(1307, 2);
    put(1403, 5);
    put(1404, 1);
    put(1311, 1);
    put(1311, 7, ago(5 * DAY));
    return db;
  }

  it('counts each checkout step from its code, inside the range only', () => {
    expect(ops(seeded()).checkout).toEqual({ ordersStarted: 4, captured: 3, captureFailed: 1, createFailed: 2, buttonsFailed: 2, pdfGenerated: 5, pdfFailed: 1, pdfFailedAboveNormal: false, mismatchShown: 1 });
    expect(ops(seeded(), '7d').checkout.mismatchShown).toBe(8);
  });

  it('pdfFailedAboveNormal follows the 24-hour spike rule', () => {
    const db = fresh();
    for (let i = 0; i < 4; i++) seedEvent(db, { code: 1404, ts: ago(HOUR), props: { message: 'x' } });
    expect(ops(db).checkout.pdfFailedAboveNormal).toBe(true);
    const db2 = fresh();
    for (let i = 0; i < 3; i++) seedEvent(db2, { code: 1404, ts: ago(HOUR), props: { message: 'x' } });
    expect(ops(db2).checkout.pdfFailedAboveNormal).toBe(false);
  });

  it('page-load percentiles by nearest rank; events without ms or outside the range are left out', () => {
    const db = fresh();
    for (const ms of [400, 100, 1000, 300, 200]) seedEvent(db, { code: 1003, ts: ago(HOUR), props: { ms } });
    seedEvent(db, { code: 1003, ts: ago(HOUR), props: {} });
    seedEvent(db, { code: 1003, ts: ago(9 * DAY), props: { ms: 99999 } });
    expect(ops(db).pageLoad).toEqual({ p50Ms: 300, p75Ms: 400, samples: 5, tooMany: false });
  });

  it('page-load percentiles agree with a nearest-rank sort for any sample count', () => {
    for (const n of [1, 2, 3, 4, 7, 10, 33]) {
      const db = fresh();
      const vals = Array.from({ length: n }, (_, i) => (i * 37) % 101);
      vals.forEach(ms => seedEvent(db, { code: 1003, ts: ago(HOUR), props: { ms } }));
      const sorted = [...vals].sort((a, b) => a - b);
      const rank = (p: number) => sorted[Math.max(1, Math.ceil(p * n)) - 1];
      expect(ops(db).pageLoad).toEqual({ p50Ms: rank(0.5), p75Ms: rank(0.75), samples: n, tooMany: false });
    }
  });

  it('above the event limit the page-load percentiles and top errors are withheld, the series and the rest still answer', () => {
    const db = fresh();
    for (let i = 0; i < 4; i++) seedEvent(db, { code: 1003, ts: ago(HOUR), props: { ms: 100 } });
    for (let i = 0; i < 4; i++) seedEvent(db, { code: 1901, ts: ago(HOUR), props: { message: 'x' }, level: 'error' });
    const limited = operationsSummary(db, { ...ctx, rawEventLimit: 3 }, '24h', extra);
    expect(limited.pageLoad).toEqual({ p50Ms: null, p75Ms: null, samples: null, tooMany: true });
    expect(limited.topErrors).toEqual([]);
    expect(limited.topErrorsTooMany).toBe(true);
    expect(limited.errorsOverTime.reduce((a, p) => a + p.browser, 0)).toBe(4);
    const exact = operationsSummary(db, { ...ctx, rawEventLimit: 4 }, '24h', extra);
    expect(exact.pageLoad.tooMany).toBe(false);
    expect(exact.pageLoad.samples).toBe(4);
    expect(exact.topErrors).toHaveLength(1);
    expect(exact.topErrorsTooMany).toBe(false);
  });

  it('intake: rejected webhooks from events, rejected batches and scrubs from the daily counters', () => {
    const db = fresh();
    seedEvent(db, { code: 2107, ts: ago(HOUR), source: 'server' });
    seedEvent(db, { code: 2107, ts: ago(2 * HOUR), source: 'server' });
    seedEvent(db, { code: 2107, ts: ago(20 * DAY), source: 'server' });
    const put = db.prepare('INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, ?, ?, ?)');
    put.run('2026-12-03', 'telemetry_batches_rejected', '', 4);
    put.run('2026-12-03', 'telemetry_scrubbed', '', 7);
    put.run('2026-12-02', 'telemetry_batches_rejected', '', 1);
    put.run('2026-12-01', 'telemetry_scrubbed', '', 100);
    put.run('2026-10-01', 'telemetry_scrubbed', '', 9);
    expect(ops(db).intake).toEqual({ days: ['2026-12-02', '2026-12-03'], webhookRejected: 2, batchesRejected: 5, scrubbed: 7 });
    expect(ops(db, '7d').intake).toEqual({ days: ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'], webhookRejected: 2, batchesRejected: 5, scrubbed: 107 });
    expect(ops(db, '30d').intake.webhookRejected).toBe(3);
  });
});

describe('operationsSummary: starts, storage, paypal, retention, audit', () => {
  it('startedAt is the latest start; restarts leave out the oldest known start when it is in range', () => {
    const db = fresh();
    seedStart(db, '2026-11-20T10:00:00.000Z');
    seedStart(db, '2026-12-01T09:00:00.000Z');
    seedStart(db, '2026-12-03T15:00:00.000Z');
    expect(ops(db).api).toMatchObject({ startedAt: '2026-12-03T15:00:00.000Z', restarts: 1 });
    expect(ops(db, '7d').api.restarts).toBe(2);
    expect(ops(db, '30d').api.restarts).toBe(2);
  });

  it('storage sums the database and its -wal file and reads the free space of its folder', () => {
    const sizes: Record<string, number> = { '/data/app.db': 1000, '/data/app.db-wal': 500 };
    const statfs = vi.fn(() => ({ blocks: 100, bavail: 15 }));
    const o = ops(fresh(), '24h', { databasePath: '/data/app.db', storage: { fileSize: p => sizes[p] ?? null, statfs } });
    expect(o.storage.databaseBytes).toBe(1500);
    expect(o.storage.diskUsedShare).toBeCloseTo(0.85);
    expect(o.storage.processRssBytes).toBeGreaterThan(0);
    expect(statfs).toHaveBeenCalledWith('/data');
    expect(ops(fresh(), '24h', { databasePath: '/data/app.db', storage: { fileSize: p => (p === '/data/app.db' ? 7 : null), statfs } }).storage.databaseBytes).toBe(7);
  });

  it('a :memory: path or a failing statfs gives null, not a guess', () => {
    const probe: StorageProbe = { fileSize: f => (f === '/data/app.db' ? 5 : null), statfs: () => { throw new Error('ENOSYS'); } };
    expect(ops(fresh(), '24h', { databasePath: ':memory:', storage: { fileSize: () => 5, statfs: () => ({ blocks: 1, bavail: 1 }) } }).storage).toMatchObject({ databaseBytes: null, diskUsedShare: null });
    expect(ops(fresh(), '24h', { databasePath: '/data/app.db', storage: probe }).storage).toMatchObject({ databaseBytes: 5, diskUsedShare: null });
    const broken: StorageProbe = { fileSize: () => { throw new Error('EACCES'); }, statfs: () => ({ blocks: 0, bavail: 0 }) };
    expect(ops(fresh(), '24h', { databasePath: '/data/app.db', storage: broken }).storage).toMatchObject({ databaseBytes: null, diskUsedShare: null });
  });

  it('paypal block and webhook events, latest 20, text capped, no buyer data', () => {
    const db = fresh();
    for (let i = 0; i < 25; i++) {
      seedWebhookEvent(db, { id: `W${i}`, eventType: i === 24 ? 'T'.repeat(200) : 'PAYMENT.CAPTURE.COMPLETED', receivedAt: ago((30 - i) * HOUR), outcome: i === 23 ? 'refunded' : 'completed', amountCents: i === 23 ? 899 : null, orderId: 'ORDX' });
    }
    const o = ops(db, '24h', { webhookConfigured: false });
    expect(o.paypal).toEqual({ env: 'sandbox', webhookConfigured: false, lastWebhookAt: ago(6 * HOUR) });
    expect(o.webhookEvents).toHaveLength(20);
    expect(o.webhookEvents[0].eventType).toHaveLength(80);
    expect(o.webhookEvents[1]).toEqual({ at: ago(7 * HOUR), eventType: 'PAYMENT.CAPTURE.COMPLETED', outcome: 'refunded', cents: 899 });
    expect(o.webhookEvents[2].cents).toBeNull();
    expect(Object.keys(o.webhookEvents[0]).sort()).toEqual(['at', 'cents', 'eventType', 'outcome']);
  });

  it('retention: oldest telemetry day (admin zone), oldest order, latest prune and roll-up', () => {
    const db = fresh();
    expect(ops(db).retention).toEqual({ oldestTelemetryDay: null, oldestOrderAt: null, lastPrune: null, lastRollup: null });
    seedEvent(db, { code: 1001, ts: '2026-09-05T03:00:00.000Z' });
    seedEvent(db, { code: 1001, ts: '2026-11-05T03:00:00.000Z' });
    seedOrder(db, { created_at: '2026-10-01T10:00:00.000Z', captured_at: '2026-10-01T10:00:00.000Z' });
    recordJob(db, 'telemetry_prune', 'x', new Date('2026-12-01T01:00:00Z'));
    recordJob(db, 'orders_prune', 'x', new Date('2026-12-02T01:00:00Z'));
    recordJob(db, 'request_stats_prune', 'x', new Date('2026-12-03T01:00:00Z'));
    recordJob(db, 'rollup', 'x', new Date('2026-12-03T19:00:00Z'));
    expect(ops(db).retention).toEqual({ oldestTelemetryDay: '2026-09-04', oldestOrderAt: '2026-10-01T10:00:00.000Z', lastPrune: '2026-12-03T01:00:00.000Z', lastRollup: '2026-12-03T19:00:00.000Z' });
  });

  it('audit: the latest 20 as given', () => {
    const rows: AuditRow[] = Array.from({ length: 25 }, (_, i) => ({ at: ago(i * HOUR), event: 'login_ok', ip: '1.2.3.4', userAgent: 'U'.repeat(500), orderId: null }));
    const o = ops(fresh(), '24h', { audit: rows });
    expect(o.audit).toHaveLength(20);
    expect(o.audit[0].at).toBe(rows[0].at);
    expect(o.audit[0].userAgent).toHaveLength(200);
  });
});

describe('attention: operations rules', () => {
  const att = (db: Database.Database, e: Partial<typeof extra> = {}) => attentionItems(db, ctx, { ...extra, ...e });
  const keys = (db: Database.Database, e: Partial<typeof extra> = {}) => att(db, e).map(i => i.key);
  const recent = minuteOf(NOW.getTime() - 20 * MIN);

  it('5xx rate over the last hour: above 5% with at least 20 requests is serious', () => {
    const db = fresh();
    seedRequests(db, recent, '/a', '2xx', 94, { 0: 94 });
    seedRequests(db, recent, '/a', '5xx', 6, { 0: 6 });
    expect(att(db).filter(i => i.key === 'api-errors').map(i => i.level)).toEqual(['serious']);
  });

  it('exactly 5%, or 19 requests, or errors older than an hour raise nothing', () => {
    const exact = fresh();
    seedRequests(exact, recent, '/a', '2xx', 95, { 0: 95 });
    seedRequests(exact, recent, '/a', '5xx', 5, { 0: 5 });
    expect(keys(exact)).not.toContain('api-errors');
    const few = fresh();
    seedRequests(few, recent, '/a', '5xx', 19, { 0: 19 });
    expect(keys(few)).not.toContain('api-errors');
    const old = fresh();
    seedRequests(old, minuteOf(NOW.getTime() - 2 * HOUR), '/a', '5xx', 50, { 0: 50 });
    expect(keys(old)).not.toContain('api-errors');
    const sixtyOne = fresh();
    seedRequests(sixtyOne, minuteOf(NOW.getTime() - 61 * MIN), '/a', '5xx', 50, { 0: 50 });
    expect(keys(sixtyOne)).not.toContain('api-errors');
    const fiftyNine = fresh();
    seedRequests(fiftyNine, minuteOf(NOW.getTime() - 59 * MIN), '/a', '5xx', 50, { 0: 50 });
    expect(keys(fiftyNine)).toContain('api-errors');
    const twenty = fresh();
    seedRequests(twenty, recent, '/a', '5xx', 20, { 0: 20 });
    expect(keys(twenty)).toContain('api-errors');
  });

  it('disk more than 80% used is a warning; exactly 80% or unknown is not', () => {
    const db = fresh();
    const at = (used: number): Partial<typeof extra> => ({ databasePath: '/d/a.db', storage: { fileSize: () => 1, statfs: () => ({ blocks: 1000, bavail: 1000 - used }) } });
    expect(att(db, at(810)).filter(i => i.key === 'disk-space').map(i => i.level)).toEqual(['warning']);
    expect(keys(db, at(800))).not.toContain('disk-space');
    expect(keys(db, at(790))).not.toContain('disk-space');
    expect(keys(db)).not.toContain('disk-space');
  });

  it('three well-separated starts (three deploys) raise nothing; four raise a warning', () => {
    const db = fresh();
    for (const h of [3, 8, 14]) seedStart(db, ago(h * HOUR));
    expect(keys(db)).not.toContain('restarts');
    seedStart(db, ago(30 * HOUR));
    expect(keys(db)).not.toContain('restarts');
    seedStart(db, ago(20 * HOUR));
    expect(att(db).filter(i => i.key === 'restarts').map(i => i.level)).toEqual(['warning']);
    expect(att(db).find(i => i.key === 'restarts')!.text).toContain('4 separate times');
    expect(att(db).find(i => i.key === 'restarts')!.text).toContain('server logs');
  });

  it('five boots in one deploy retry count as one event: with two more deploys that is three events and raises nothing', () => {
    const db = fresh();
    for (let i = 0; i < 5; i++) seedStart(db, ago(3 * HOUR - i * MIN));
    expect(keys(db)).not.toContain('restarts');
    seedStart(db, ago(6 * HOUR));
    seedStart(db, ago(9 * HOUR));
    expect(keys(db)).not.toContain('restarts');
  });

  it('the five-minute edge: exactly 5 minutes after the first start is the same event, one millisecond later a new one', () => {
    const build = (gapMs: number) => {
      const db = fresh();
      for (const h of [14, 8]) seedStart(db, ago(h * HOUR)); // two events
      seedStart(db, ago(2 * HOUR)); // the third
      seedStart(db, new Date(NOW.getTime() - 2 * HOUR + gapMs).toISOString());
      return keys(db);
    };
    expect(build(5 * MIN)).not.toContain('restarts');
    expect(build(5 * MIN + 1)).toContain('restarts');
  });

  it('reads at most 2,000 starts and treats reaching that as a crash loop', () => {
    const db = fresh();
    const put = db.prepare('INSERT INTO process_starts (at) VALUES (?)');
    db.transaction(() => {
      for (let i = 0; i < 2500; i++) put.run(ago(HOUR - i * 1000));
    })();
    const item = att(db).find(i => i.key === 'restarts')!;
    expect(item.level).toBe('warning');
    expect(item.text).toContain('at least 2000');
  });

  it('a crash loop (a start every 2 minutes for an hour) raises a warning', () => {
    const db = fresh();
    for (let i = 0; i < 30; i++) seedStart(db, ago(HOUR - i * 2 * MIN));
    expect(keys(db)).toContain('restarts');
  });

  it('a failing check shows up as a serious item, not a crash', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = fresh();
    db.exec('DROP TABLE api_request_stats');
    const items = att(db);
    expect(items.some(i => i.key === 'rule-error:api-errors')).toBe(true);
  });
});

describe('code numbers', () => {
  it('every client code Operations reads still has that number in src/telemetry/codes.ts', () => {
    const text = readFileSync(path.resolve(__dirname, '../../src/telemetry/codes.ts'), 'utf8');
    for (const [name, code] of Object.entries(CLIENT_CODES)) {
      expect(text, name).toMatch(new RegExp(`${name}:\\s*\\{\\s*code:\\s*${code}\\b`));
    }
  });
});

describe('GET /api/admin/operations', () => {
  function boot(admin: boolean) {
    const { service, paypal, db } = makeService();
    const adm = makeAdmin(db);
    const app = createApp({ config: testConfig, orders: service, telemetry: makeTelemetry(db).telemetry, webhooks: makeWebhooks(db, paypal), admin: admin ? adm.deps : null });
    return { app, adm, db };
  }
  const login = async (b: ReturnType<typeof boot>) =>
    ((await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() })).headers['set-cookie'] as unknown as string[])[0].split(';')[0];

  it('needs a session, is no-store, and answers the response shape', async () => {
    const b = boot(true);
    expect((await request(b.app).get('/api/admin/operations')).status).toBe(401);
    const cookie = await login(b);
    const res = await request(b.app).get('/api/admin/operations?range=7d').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.range).toBe('7d');
    expect(Object.keys(res.body).sort()).toEqual(['api', 'audit', 'checkout', 'errorsOverTime', 'intake', 'pageLoad', 'paypal', 'range', 'retention', 'slowRoutes', 'storage', 'topErrors', 'topErrorsTooMany', 'webhookEvents']);
    expect(res.body.audit.length).toBeGreaterThan(0);
    expect((await request(b.app).get('/api/admin/operations').set('Cookie', cookie)).body.range).toBe('24h');
  });

  it('answers 400 BAD_RANGE for any other range', async () => {
    const b = boot(true);
    const cookie = await login(b);
    for (const range of ['90d', 'today', '', 'all', '7d,30d']) {
      const res = await request(b.app).get('/api/admin/operations').query({ range }).set('Cookie', cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BAD_RANGE');
    }
  });

  it('is 404 when admin is not configured', async () => {
    expect((await request(boot(false).app).get('/api/admin/operations')).status).toBe(404);
  });

  it('a failing query answers 500 JSON', async () => {
    const b = boot(true);
    const cookie = await login(b);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    b.db.exec('DROP TABLE paypal_webhook_events');
    const res = await request(b.app).get('/api/admin/operations').set('Cookie', cookie);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('ADMIN_ERROR');
  });
});

describe('hourly summary of request timing', () => {
  const sums = (range: '24h' | '7d' | '30d', db: Database.Database) => {
    const o = operationsSummary(db, ctx, range, extra);
    return [o.api.requests, o.api.errors5xx, o.api.p50Ms, o.api.p95Ms, o.slowRoutes];
  };

  it('reading summed hours plus the minutes not yet summed gives the same figures as reading minutes only', () => {
    const db = fresh();
    for (let m = 0; m < 5 * 1440; m++) {
      const minute = minuteOf(NOW.getTime() - m * MIN);
      seedRequests(db, minute, '/a', '2xx', 3, { [m % 4]: 3 }, 50 + (m % 7));
      if (m % 5 === 0) seedRequests(db, minute, '/b', '5xx', 1, { [(m % 3) + 4]: 1 }, 300);
    }
    const before = [sums('24h', db), sums('7d', db)];
    for (let i = 0; i < 8; i++) rollupRequestHours(db, NOW); // one day a call
    // 20:00 minus the 5-minute grace is 19:55, so hour 19 is not final yet: the newest summed hour is 18:00
    expect((db.prepare('SELECT MAX(hour) AS h FROM api_request_hourly').get() as { h: string }).h).toBe('2026-12-03T18:00Z');
    expect([sums('24h', db), sums('7d', db)]).toEqual(before);
    expect(rollupRequestHours(db, NOW)).toBe(0);
  });

  it('an hour is summed only five minutes after it ends, and the figures do not change when it is', () => {
    const db = fresh();
    seedRequests(db, '2026-12-03T19:58Z', '/a', '2xx', 4, { 0: 4 });
    seedRequests(db, '2026-12-03T20:00Z', '/a', '2xx', 6, { 0: 6 });
    expect(rollupRequestHours(db, new Date('2026-12-03T20:03:00Z'))).toBe(0);
    expect(operationsSummary(db, ctx, '24h', extra).api.requests).toBe(10);
    expect(rollupRequestHours(db, new Date('2026-12-03T20:06:00Z'))).toBe(1);
    expect(operationsSummary(db, ctx, '24h', extra).api.requests).toBe(10);
  });

  it('is built by flush(), and rows older than 30 days leave with the minute rows', () => {
    const db = fresh();
    const stats = new RequestStats({ db, now: () => NOW });
    seedRequests(db, '2026-12-03T10:00Z', '/a', '2xx', 4, { 0: 4 });
    seedRequests(db, '2026-10-01T10:00Z', '/a', '2xx', 4, { 0: 4 });
    stats.flush();
    stats.flush(); // the first call sums the old day, the next one jumps the gap
    expect((db.prepare('SELECT COUNT(*) AS n FROM api_request_hourly').get() as { n: number }).n).toBe(2);
    stats.prune();
    expect((db.prepare('SELECT COUNT(*) AS n FROM api_request_hourly').get() as { n: number }).n).toBe(1);
  });

  it('a failed flush retried after its hour was summed ends up counted in the hourly view', () => {
    const db = fresh();
    let t = new Date('2026-12-03T10:30:00Z');
    const stats = new RequestStats({ db, now: () => t });
    (stats as any).record('/api/payments/config', 200, 5); // the same call the finish handler makes
    const real = db.prepare.bind(db);
    let fail = true;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (fail && sql.includes('ON CONFLICT (minute')) throw new Error('disk full');
      return real(sql);
    }) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    seedRequests(db, '2026-12-03T10:40Z', '/other', '2xx', 2, { 0: 2 });
    stats.flush(); // fails: the held entry stays, and no hours are summed while it waits
    t = new Date('2026-12-03T12:30:00Z');
    stats.flush();
    const hourly = () => (db.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM api_request_hourly').get() as { n: number }).n;
    expect(hourly()).toBe(0);
    rollupRequestHours(db, t); // something else summed the hours meanwhile (the held minute is not in them)
    expect(hourly()).toBe(2);
    fail = false;
    stats.flush(); // the retry writes minute 10:30 into an hour that was already summed
    expect(hourly()).toBe(3);
    expect(operationsSummary(db, ctx, '24h', extra).api.requests).toBe(3);
    resumHours(db, ['2026-12-03T12:00Z']); // not covered yet: left alone
    expect(hourly()).toBe(3);
  });

  it('a row with corrupt bucket JSON gives the same figures before and after summing', () => {
    const db = fresh();
    seedRequests(db, '2026-12-03T10:00Z', '/a', '2xx', 4, { 1: 4 });
    db.prepare("INSERT INTO api_request_stats (minute, route, status_class, count, sum_ms, max_ms, buckets_json) VALUES ('2026-12-03T10:01Z', '/a', '5xx', 3, 1, 1, 'nope')").run();
    const before = sums('24h', db);
    expect(before[0]).toBe(7);
    rollupRequestHours(db, NOW);
    expect(sums('24h', db)).toEqual(before);
  });

  it('a long backlog is summed at most one day a call, and figures stay right while it catches up', () => {
    const db = fresh();
    for (let d = 0; d < 6; d++) seedRequests(db, minuteOf(NOW.getTime() - (d * 24 + 6) * HOUR), '/a', '2xx', 10 + d, { 0: 10 + d });
    const before = sums('7d', db);
    const hoursSummed = () => (db.prepare('SELECT COUNT(DISTINCT hour) AS n FROM api_request_hourly').get() as { n: number }).n;
    // one day of hours a call; each seeded day holds one row, in a different day, so it takes one call per row
    for (let calls = 1; calls <= 6; calls++) {
      expect(rollupRequestHours(db, NOW)).toBe(1);
      expect(hoursSummed()).toBe(calls);
      expect(sums('7d', db)).toEqual(before);
    }
    expect(rollupRequestHours(db, NOW)).toBe(0);
  });
});
