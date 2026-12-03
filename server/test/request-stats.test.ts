import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createApp } from '../src/app';
import { BUCKET_EDGES_MS, KNOWN_MOUNTS, RequestStats, percentile } from '../src/admin/request-stats';
import { RollupService } from '../src/admin/rollup';
import { lastJob } from '../src/admin/job-runs';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, testConfig } from './helpers';

const NOW = new Date('2026-12-03T07:45:30Z');

function boot(clock: { t: Date } = { t: NOW }) {
  const { service, db, paypal } = makeService();
  const { telemetry, lines } = makeTelemetry(db);
  const stats = new RequestStats({
    db,
    now: () => clock.t,
    takeIntake: () => telemetry.takeIntakeCounts(),
    returnIntake: c => telemetry.returnIntakeCounts(c),
  });
  const admin = makeAdmin(db).deps;
  const app = createApp({ config: testConfig, orders: service, telemetry, webhooks: makeWebhooks(db, paypal), admin, requestStats: stats });
  return { app, db, stats, telemetry, lines, clock };
}
const rows = (db: any) => db.prepare('SELECT * FROM api_request_stats ORDER BY route, status_class').all() as any[];
// Express answers on `finish`, which supertest can resolve a tick ahead of.
const settle = () => new Promise(r => setImmediate(r));

describe('RequestStats middleware', () => {
  it('aggregates per route pattern and never stores a path parameter', async () => {
    const { app, db, stats } = boot();
    for (let i = 0; i < 3; i++) await request(app).get('/api/payments/config');
    await request(app).post('/api/payments/orders/ABC/capture');
    await settle();
    stats.flush();
    const r = rows(db);
    expect(r).toHaveLength(2);
    expect(r.find(x => x.route === '/api/payments/config')).toMatchObject({ minute: '2026-12-03T07:45Z', status_class: '2xx', count: 3 });
    const capture = r.find(x => x.route === '/api/payments/orders/:id/capture');
    expect(capture).toBeTruthy();
    expect(capture.status_class).toBe('4xx'); // an error reply keeps its router's mount path too
    expect(JSON.stringify(r)).not.toContain('ABC');
    expect(JSON.parse(r[0].buckets_json)).toHaveLength(BUCKET_EDGES_MS.length + 1);
    expect(r[0].sum_ms).toBeGreaterThan(0);
  });

  it('files every unknown path under unmatched, and keeps the key space bounded', async () => {
    const { app, db, stats } = boot();
    await request(app).get('/api/wp-login.php');
    await request(app).get('/api/x/y/z');
    await request(app).get('/nothing/here?token=secret');
    await settle();
    stats.flush();
    expect(rows(db).map(r => `${r.route}|${r.status_class}|${r.count}`)).toEqual(['unmatched|4xx|3']);

    // A scanner hitting many distinct URLs leaves one in-memory key.
    for (let i = 0; i < 500; i++) await request(app).get(`/api/probe-${i}`);
    await settle();
    expect((stats as any).entries.size).toBe(1);
    stats.flush();
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0].count).toBe(503);
  });

  it('files a router fall-through 404 as unmatched, not under the router', async () => {
    const { app, db, stats } = boot();
    await request(app).get('/api/telemetry'); // POST-only router: nothing matches a GET
    await request(app).get('/api/payments/nothing');
    await settle();
    stats.flush();
    expect(rows(db).map(r => r.route)).toEqual(['unmatched']);
  });

  it('does not measure /api/health or the admin area', async () => {
    const { app, db, stats } = boot();
    await request(app).get('/api/health');
    await request(app).get('/api/admin/auth/session');
    await request(app).get('/API/ADMIN/auth/session');
    await settle();
    stats.flush();
    expect(rows(db)).toHaveLength(0);
  });

  it('adds two flushes in the same minute into one row', async () => {
    const { app, db, stats } = boot();
    await request(app).get('/api/payments/config');
    await settle();
    stats.flush();
    await request(app).get('/api/payments/config');
    await request(app).get('/api/payments/config');
    await settle();
    stats.flush();
    const r = rows(db);
    expect(r).toHaveLength(1);
    expect(r[0].count).toBe(3);
    expect(JSON.parse(r[0].buckets_json).reduce((a: number, b: number) => a + b, 0)).toBe(3);
  });

  it('stop() flushes what is pending', async () => {
    const { app, db, stats } = boot();
    stats.start();
    await request(app).get('/api/payments/config');
    await settle();
    expect(rows(db)).toHaveLength(0);
    stats.stop();
    expect(rows(db)).toHaveLength(1);
  });

  it('a database that fails never fails a request, and the counts are kept for the next flush', async () => {
    const { app, db, stats } = boot();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error('disk full'); }, transaction: () => { throw new Error('disk full'); } };
    (stats as any).deps = { ...(stats as any).deps, db: broken };
    const res = await request(app).get('/api/payments/config');
    await settle();
    expect(res.status).toBe(200);
    expect(() => stats.flush()).not.toThrow();
    expect(err).toHaveBeenCalledWith('[request-stats] flush failed:', 'disk full');
    expect((stats as any).entries.size).toBe(1);
    (stats as any).deps = { ...(stats as any).deps, db };
    stats.flush();
    expect(rows(db)).toHaveLength(1);
    err.mockRestore();
  });

  it('leaves the webhook body untouched, and measures the webhook under its own pattern', async () => {
    const { app, stats, db } = boot();
    const body = '{ "id" :  "WH-1", "x":1 }';
    let seen = '';
    const probe = express();
    probe.use(stats.middleware());
    probe.post('/raw', express.text({ type: '*/*' }), (req, res) => { seen = req.body; res.end(); });
    await request(probe).post('/raw').set('Content-Type', 'application/json').send(body);
    expect(seen).toBe(body);
    const res = await request(app).post('/api/payments/webhook').set('Content-Type', 'application/json').send(body); //
    expect(res.status).toBe(400); // the test webhook is configured; this body has no valid signature headers
    await settle();
    stats.flush();
    expect(rows(db).map(r => `${r.route}|${r.status_class}`)).toContain('/api/payments/webhook|4xx');
  });

  it('stores the allow-list text, not the casing the client sent', async () => {
    const { app, db, stats } = boot();
    await request(app).get('/API/PAYMENTS/config');
    await request(app).get('/api/payments/config');
    for (let i = 0; i < 200; i++) {
      const word = [...'payments'].map(c => (Math.random() < 0.5 ? c.toUpperCase() : c)).join('');
      await request(app).get(`/api/${word}/config`);
    }
    await request(app).post('/Api/Payments/WEBHOOK').send('{}');
    await request(app).post('/API/payments/Webhook').send('{}');
    await request(app).post('/API/TeleMetry').send({ nope: true });
    await request(app).post('/api/telemetry').send({ nope: true });
    await settle();
    expect((stats as any).entries.size).toBe(3);
    stats.flush();
    expect(rows(db).map(r => `${r.route}|${r.status_class}|${r.count}`)).toEqual([
      '/api/payments/config|2xx|202',
      '/api/payments/webhook|4xx|2',
      '/api/telemetry|4xx|2',
    ]);
  });

  it('stores the route definition only: a trailing or doubled slash in the URL changes nothing', async () => {
    const { app, db, stats } = boot();
    await request(app).get('/api/payments/config/');
    await request(app).get('/api/payments/config');
    await request(app).get('/api//payments/config');
    await request(app).get('/api/payments/orders/a%2Fb/capture/');
    await settle();
    stats.flush();
    const routes = rows(db).map(r => r.route);
    for (const r of routes) expect(['/api/payments/config', '/api/payments/orders/:id/capture', 'unmatched']).toContain(r);
    expect(routes).toContain('/api/payments/config');
    expect(JSON.stringify(rows(db))).not.toMatch(/a%2Fb|\/\//);
  });

  it('knows every mount app.ts makes', () => {
    const mounts: string[] = [];
    const original = (express.application as any).use;
    (express.application as any).use = function (this: any, ...args: any[]) {
      if (typeof args[0] === 'string') mounts.push(args[0]);
      return original.apply(this, args);
    };
    try {
      boot();
    } finally {
      (express.application as any).use = original;
    }
    expect(mounts.length).toBeGreaterThanOrEqual(4);
    for (const m of mounts) expect(KNOWN_MOUNTS).toContain(m);
  });

  it('survives a corrupt stored buckets row', async () => {
    const { app, db, stats } = boot();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await request(app).get('/api/payments/config');
    await settle();
    db.prepare("INSERT INTO api_request_stats VALUES ('2026-12-03T07:45Z', '/api/payments/config', '2xx', 5, 5, 5, 'not json')").run();
    stats.flush();
    expect(err).toHaveBeenCalledTimes(1);
    expect(rows(db)[0].count).toBe(6);
    expect(JSON.parse(rows(db)[0].buckets_json)).toHaveLength(10);
    err.mockRestore();
  });

  it('stores only a string pattern, capped in length', async () => {
    const { stats, db } = boot();
    const probe = express();
    probe.use(stats.middleware());
    probe.get(/^\/rx\/\d+$/, (_q, r) => r.end());
    probe.get(['/a1', '/a2'], (_q, r) => r.end());
    probe.get(`/${'x'.repeat(300)}`, (_q, r) => r.end());
    await request(probe).get('/rx/123');
    await request(probe).get('/a1');
    await request(probe).get(`/${'x'.repeat(300)}`);
    await settle();
    stats.flush();
    expect(rows(db).map(r => r.route)).toEqual(['unmatched']);
  });
});

describe('RequestStats housekeeping', () => {
  it('prunes request rows at 30 days and markers at 90, and notes the run', () => {
    const { db, stats } = boot();
    const put = db.prepare('INSERT INTO api_request_stats VALUES (?, ?, ?, 1, 1, 1, ?)');
    put.run('2026-10-01T00:00Z', '/r', '2xx', '[]');
    put.run('2026-11-20T00:00Z', '/r', '2xx', '[]');
    db.prepare('INSERT INTO process_starts (at) VALUES (?), (?)').run('2026-08-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    db.prepare("INSERT INTO job_runs (job, at) VALUES ('rollup', ?), ('rollup', ?)").run('2026-08-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    stats.prune();
    expect(rows(db).map(r => r.minute)).toEqual(['2026-11-20T00:00Z']);
    expect(db.prepare('SELECT COUNT(*) n FROM process_starts').get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM job_runs WHERE job = 'rollup'").get()).toEqual({ n: 1 });
    expect(lastJob(db, 'request_stats_prune')).toEqual({ at: NOW.toISOString(), detail: '1 rows deleted' });
  });
});

describe('percentile', () => {
  it('answers the upper edge of the bucket holding the p-th request', () => {
    expect(percentile(BUCKET_EDGES_MS, [0, 0, 10, 0, 0, 0, 0, 0, 0, 0], 0.5)).toBe(50);
    expect(percentile(BUCKET_EDGES_MS, [5, 5, 0, 0, 0, 0, 0, 0, 0, 0], 0.5)).toBe(10);
    expect(percentile(BUCKET_EDGES_MS, [5, 5, 0, 0, 0, 0, 0, 0, 0, 0], 0.95)).toBe(25);
  });
  it('is null with no requests', () => {
    expect(percentile(BUCKET_EDGES_MS, new Array(10).fill(0), 0.5)).toBeNull();
  });
  it('answers the row max (or the last edge) for the overflow bucket', () => {
    const b = [0, 0, 0, 0, 0, 0, 0, 0, 0, 4];
    expect(percentile(BUCKET_EDGES_MS, b, 0.5, 8123)).toBe(8123);
    expect(percentile(BUCKET_EDGES_MS, b, 0.5)).toBe(5000);
  });
});

describe('intake counters', () => {
  const day = (db: any) => db.prepare("SELECT metric, value FROM daily_stats WHERE day = '2026-12-02' ORDER BY metric").all();

  it('reach daily_stats on flush, add up, and survive a roll-up of that day', async () => {
    const { app, db, stats } = boot();
    await request(app).post('/api/telemetry').send({ v: 1, visitorId: 'bad' });
    await request(app).post('/api/telemetry').send({ nope: true });
    await settle();
    stats.flush();
    stats.flush(); // nothing new: not counted twice
    expect(day(db)).toEqual([{ metric: 'telemetry_batches_rejected', value: 2 }]);

    await request(app).post('/api/telemetry').send({ v: 1, visitorId: 'x' });
    await settle();
    stats.flush();
    expect(day(db)).toEqual([{ metric: 'telemetry_batches_rejected', value: 3 }]);
    const rollup = new RollupService({ db, tz: 'America/Los_Angeles', paypalEnv: 'sandbox', retentionDays: 90, now: () => NOW });
    db.prepare("INSERT INTO daily_stats VALUES ('2026-12-02', 'sessions', '', 4)").run();
    rollup.rollupDay('2026-12-02');
    rollup.rollupDay('2026-12-02');
    expect(day(db).filter((r: any) => r.metric.startsWith('telemetry_'))).toEqual([{ metric: 'telemetry_batches_rejected', value: 3 }]);
    expect(day(db).find((r: any) => r.metric === 'sessions')).toEqual({ metric: 'sessions', value: 0 }); // rewritten from the (empty) raw events
  });

  it('counts a scrubbed batch and keeps the counts when the write fails', () => {
    const { db, stats, telemetry } = boot();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    telemetry.log({ code: 2003, name: 'telemetry.scrubbed', level: 'warn' } as any, { keys: 'email' });
    const good = (stats as any).deps.db;
    (stats as any).deps = { ...(stats as any).deps, db: { prepare: () => { throw new Error('locked'); } } };
    expect(() => stats.flush()).not.toThrow();
    (stats as any).deps = { ...(stats as any).deps, db: good };
    stats.flush();
    expect(day(db)).toEqual([{ metric: 'telemetry_scrubbed', value: 1 }]);
    err.mockRestore();
  });
});
