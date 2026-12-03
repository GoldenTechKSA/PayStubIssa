import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { RollupService } from '../src/admin/rollup';
import { openDatabase } from '../src/db';
import { TelemetryService } from '../src/services/telemetry';
import { seedCorrection, seedEvent, seedOrder, seedVisit } from './admin-fixtures';

const TZ = 'America/Los_Angeles';
const NOW = new Date('2026-12-03T20:00:00Z');
const DAY = '2026-12-02';
const AT = '2026-12-02T18:00:00.000Z';
const BOT = 'Mozilla/5.0 (compatible; Googlebot/2.1)';

function setup(now: Date = NOW) {
  const db = openDatabase(':memory:');
  const clock = { t: now };
  const rollup = new RollupService({ db, tz: TZ, paypalEnv: 'sandbox', retentionDays: 90, now: () => clock.t });
  return { db, rollup, clock };
}
const ev = (db: Database.Database, code: number, sessionId: string, visitorId: string, props?: Record<string, unknown>, extra: object = {}) =>
  seedEvent(db, { code, sessionId, visitorId, ts: AT, props, ...extra });
const stats = (db: Database.Database, day = DAY) =>
  new Map((db.prepare('SELECT metric, dim, value FROM daily_stats WHERE day = ?').all(day) as any[]).map(r => [`${r.metric}|${r.dim}`, r.value as number]));
const all = (db: Database.Database) => db.prepare('SELECT * FROM daily_stats ORDER BY day, metric, dim').all();

function seedDay(db: Database.Database) {
  const paid = seedOrder(db, { id: 'O1', captured_at: AT, meta: { templateKey: 'template-simple' } });
  const fix = seedCorrection(db, { id: 'FIXED', captured_at: AT });
  // s1: a phone visit from Google that went all the way and paid
  seedVisit(db, { sessionId: 's1', visitorId: 'v1', source: 'google', device: 'phone', landingPath: '/create' });
  ev(db, 1002, 's1', 'v1', { path: '/' });
  ev(db, 1002, 's1', 'v1', { path: '/offers' });
  ev(db, 1101, 's1', 'v1');
  for (let step = 0; step <= 4; step++) ev(db, 1103, 's1', 'v1', { step });
  ev(db, 1202, 's1', 'v1', { templateKey: 'template-simple' });
  ev(db, 1301, 's1', 'v1', { attested: true });
  ev(db, 1302, 's1', 'v1', { orderId: paid.id });
  seedEvent(db, { code: 2102, sessionId: 's1', ts: AT, source: 'server', props: { orderId: paid.id } });
  ev(db, 1403, 's1', 'v1', { pages: 1 });
  ev(db, 1003, 's1', 'v1', { ms: 100 });
  // s2: a one-page desktop visit that landed on an unknown path; the visitor was seen before
  seedVisit(db, { sessionId: 's2', visitorId: 'v2', source: 'direct', device: 'desktop', landingPath: '/zzz' });
  seedEvent(db, { code: 1002, sessionId: 'old', visitorId: 'v2', ts: '2026-11-20T18:00:00.000Z', props: { path: '/' } });
  ev(db, 1002, 's2', 'v2', { path: '/' });
  ev(db, 1003, 's2', 'v2', { ms: 300 });
  // s3: no visit row; wizard, left on step 2, an error and a failed PDF
  ev(db, 1002, 's3', 'v1', { path: '/create' });
  ev(db, 1101, 's3', 'v1');
  ev(db, 1106, 's3', 'v1', { lastStep: 2 });
  ev(db, 1901, 's3', 'v1', { message: 'x' }, { level: 'error' });
  ev(db, 1404, 's3', 'v1', { message: 'x' });
  // s4: a robot by its visit row; s5: a robot by its user agent, no visit row
  seedVisit(db, { sessionId: 's4', visitorId: 'v4', isBot: true });
  ev(db, 1002, 's4', 'v4', { path: '/' });
  ev(db, 1002, 's5', 'v5', { path: '/' }, { userAgent: BOT });
  // s6: no visit row, only a free correction (never a paid order)
  ev(db, 1002, 's6', 'v6', { path: '/' });
  seedEvent(db, { code: 2102, sessionId: 's6', ts: AT, source: 'server', props: { orderId: fix.id } });
}

describe('rollupDay', () => {
  it('writes the expected value for each metric', () => {
    const { db, rollup } = setup();
    seedDay(db);
    rollup.rollupDay(DAY);
    const s = stats(db);
    const expected: Record<string, number> = {
      'visitors|': 3, 'sessions|': 4, 'new_visitors|': 2, 'one_page_sessions|': 2,
      'page_views|/': 3, 'page_views|/offers': 1, 'page_views|/create': 1,
      'landings|/create': 1, 'landings|other': 1,
      'sessions_by_source|google': 1, 'sessions_by_source|direct': 1, 'sessions_by_source|unknown': 2,
      'sessions_by_device|phone': 1, 'sessions_by_device|desktop': 1, 'sessions_by_device|unknown': 2,
      'started_by_source|google': 1, 'started_by_source|unknown': 1,
      'funnel_stage|visited': 4, 'funnel_stage|started': 2, 'funnel_stage|step1': 1, 'funnel_stage|step2': 1,
      'funnel_stage|step3': 1, 'funnel_stage|step4': 1, 'funnel_stage|step5': 1, 'funnel_stage|agreed': 1,
      'funnel_stage|paypal': 1, 'funnel_stage|paid': 1, 'funnel_stage|downloaded': 1,
      'wizard_exit_step|2': 1,
      'orders_by_source|google': 1, 'revenue_cents_by_source|google': 899, 'orders_by_device|phone': 1,
      'template_confirmed|template-simple': 1,
      'errors|1901': 1, 'page_load_ms_p50|': 100, 'page_load_ms_p75|': 300,
      'pdf_generated|': 1, 'pdf_failed|': 1,
    };
    expect(Object.fromEntries(s)).toEqual(expected);
  });

  it('puts a session without a visit row under unknown exactly once', () => {
    const { db, rollup } = setup();
    ev(db, 1002, 'lone', 'v9', { path: '/' });
    ev(db, 1101, 'lone', 'v9');
    ev(db, 1002, 'lone', 'v9', { path: '/create' });
    rollup.rollupDay(DAY);
    expect(stats(db).get('sessions_by_source|unknown')).toBe(1);
    expect(stats(db).get('sessions_by_device|unknown')).toBe(1);
  });

  it('omits the page-load percentiles on a day with no page-load events', () => {
    const { db, rollup } = setup();
    ev(db, 1002, 'a', 'v1', { path: '/' });
    rollup.rollupDay(DAY);
    expect([...stats(db).keys()].some(k => k.startsWith('page_load'))).toBe(false);
    expect(stats(db).get('sessions|')).toBe(1);
  });

  it('writes an empty day as a zero sessions row', () => {
    const { db, rollup } = setup();
    rollup.rollupDay(DAY);
    expect(stats(db).get('sessions|')).toBe(0);
  });

  it('keeps unknown paths, templates, codes and odd sources out of dim', () => {
    const { db, rollup } = setup();
    seedVisit(db, { sessionId: 'x', source: 'Weird Source!', landingPath: '/a@b.com' });
    ev(db, 1002, 'x', 'v1', { path: '/secret?token=abc' });
    ev(db, 1202, 'x', 'v1', { templateKey: 'not a template' });
    ev(db, 1301, 'x', 'v1', { attested: true });
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('page_views|other')).toBe(1);
    expect(s.get('landings|other')).toBe(1);
    expect(s.get('template_confirmed|other')).toBe(1);
    expect(s.get('sessions_by_source|other')).toBe(1);
  });

  it('keeps the 50 largest sources and folds the rest into other', () => {
    const { db, rollup } = setup();
    for (let i = 0; i < 60; i++) {
      const sid = `f${i}`;
      seedVisit(db, { sessionId: sid, source: `campaign:c${String(i).padStart(2, '0')}` });
      ev(db, 1002, sid, `v${i}`, { path: '/' });
      if (i < 10) ev(db, 1002, sid, `v${i}`, { path: '/' });
    }
    rollup.rollupDay(DAY);
    const dims = [...stats(db).keys()].filter(k => k.startsWith('sessions_by_source|'));
    expect(dims.length).toBe(51);
    expect(stats(db).get('sessions_by_source|other')).toBe(10);
  });

  it('counts a robot session whatever day its robot event falls on', () => {
    const { db, rollup } = setup();
    ev(db, 1002, 'r', 'vr', { path: '/' });
    seedEvent(db, { code: 1002, sessionId: 'r', visitorId: 'vr', ts: '2026-12-01T18:00:00.000Z', props: { path: '/' }, userAgent: BOT });
    rollup.rollupDay(DAY);
    expect(stats(db).get('sessions|')).toBe(0);
  });
});

describe('run', () => {
  it('twice gives identical contents', () => {
    const { db, rollup } = setup();
    seedDay(db);
    rollup.run();
    const first = all(db);
    rollup.run({ force: true });
    expect(all(db)).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
  });

  it('fills a day with raw data and no totals, and the last three days', () => {
    const { db, rollup } = setup();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: '2026-11-10T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'b', visitorId: 'v2', ts: '2026-12-02T18:00:00.000Z', props: { path: '/' } });
    const days = rollup.run();
    expect(days).toContain('2026-11-10');
    expect(days).toEqual(expect.arrayContaining(['2026-12-01', '2026-12-02', '2026-12-03']));
    expect(stats(db, '2026-11-10').get('sessions|')).toBe(1);
    expect(stats(db, '2026-11-20').get('sessions|')).toBe(0);
  });

  it('picks up an event inserted for yesterday after a first run', () => {
    const { db, rollup } = setup();
    ev(db, 1002, 'a', 'v1', { path: '/' });
    rollup.run();
    expect(stats(db).get('sessions|')).toBe(1);
    ev(db, 1002, 'b', 'v2', { path: '/' });
    rollup.run({ force: true });
    expect(stats(db).get('sessions|')).toBe(2);
  });

  it('skips under an hour after the last completed run, unless forced', () => {
    const { db, rollup, clock } = setup();
    ev(db, 1002, 'a', 'v1', { path: '/' });
    expect(rollup.run().length).toBeGreaterThan(0);
    ev(db, 1002, 'b', 'v2', { path: '/' });
    expect(rollup.run()).toEqual([]);
    expect(stats(db).get('sessions|')).toBe(1);
    clock.t = new Date(NOW.getTime() + 61 * 60 * 1000);
    rollup.run();
    expect(stats(db).get('sessions|')).toBe(2);
  });

  it('never rewrites a day whose raw events were pruned', () => {
    const { db, rollup } = setup();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: '2026-11-10T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'b', visitorId: 'v2', ts: '2026-12-01T18:00:00.000Z', props: { path: '/' } });
    rollup.run();
    const before = stats(db, '2026-11-10');
    expect(before.get('sessions|')).toBe(1);
    db.prepare("DELETE FROM telemetry_events WHERE ts < '2026-11-30'").run();
    rollup.run({ force: true });
    rollup.run({ force: true });
    expect(stats(db, '2026-11-10')).toEqual(before);
    // and a day the pruned events leave empty is not turned into zeros
    expect(stats(db, '2026-11-20').get('sessions|')).toBe(0);
  });

  it('never rewrites a day that retention pruned only in part', () => {
    const { db, rollup, clock } = setup(new Date('2026-08-21T20:00:00Z'));
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: '2026-08-20T17:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'b', visitorId: 'v2', ts: '2026-08-20T23:00:00.000Z', props: { path: '/' } });
    rollup.run();
    expect(stats(db, '2026-08-20').get('sessions|')).toBe(2);
    clock.t = NOW;
    db.prepare("DELETE FROM telemetry_events WHERE ts < '2026-08-20T20:00:00.000Z'").run();
    rollup.run({ force: true });
    expect(stats(db, '2026-08-20').get('sessions|')).toBe(2);
  });

  it('leaves a day alone when no raw events remain at all', () => {
    const { db, rollup } = setup();
    db.prepare("INSERT INTO daily_stats (day, metric, dim, value) VALUES ('2026-08-01', 'sessions', '', 7)").run();
    expect(rollup.run({ force: true })).toEqual([]);
    expect(stats(db, '2026-08-01').get('sessions|')).toBe(7);
  });

  it('holds no identifier: dims are short, plain, and the table has five columns', () => {
    const { db, rollup } = setup();
    seedDay(db);
    rollup.run();
    const rows = all(db) as { dim: string }[];
    for (const r of rows) {
      expect(r.dim).not.toMatch(/^[vs]_/);
      expect(r.dim).not.toContain('@');
      expect(r.dim.length).toBeLessThanOrEqual(64);
      for (const id of ['O1', 'FIXED', 'v1', 's1']) expect(r.dim).not.toBe(id);
    }
    const cols = (db.prepare('PRAGMA table_info(daily_stats)').all() as { name: string }[]).map(c => c.name);
    expect(cols).toEqual(['day', 'metric', 'dim', 'value']);
  });

  it('writes visitors_month for months raw data covers, and leaves it when it does not', () => {
    const { db, rollup } = setup();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: '2026-12-01T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'b', visitorId: 'v1', ts: '2026-12-02T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'c', visitorId: 'v2', ts: '2026-12-02T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'd', visitorId: 'v3', ts: '2026-12-02T18:00:00.000Z', props: { path: '/' }, userAgent: BOT });
    rollup.run();
    const month = (m: string) => (db.prepare("SELECT value FROM daily_stats WHERE metric = 'visitors_month' AND day = ?").get(m) as any)?.value;
    expect(month('2026-12')).toBe(2);
    expect(month('2026-11')).toBeUndefined();
  });
});

describe('prune hook', () => {
  const telemetry = (db: Database.Database, beforePrune: () => void) =>
    new TelemetryService({ db, enabled: true, retentionDays: 90, now: () => NOW, out: () => {}, beforePrune });

  it('rolls the day up before the raw event is deleted', () => {
    const { db, rollup } = setup();
    const old = new Date(NOW.getTime() - 91 * 86400000).toISOString();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: old, props: { path: '/' } });
    telemetry(db, () => rollup.run()).prune();
    expect(db.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get()).toEqual({ n: 0 });
    const row = db.prepare("SELECT value FROM daily_stats WHERE metric = 'sessions' AND day = ?").get(old.slice(0, 10)) as any;
    expect(row.value).toBe(1);
  });

  it('still prunes when the hook throws', () => {
    const { db } = setup();
    const old = new Date(NOW.getTime() - 91 * 86400000).toISOString();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: old });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deleted = telemetry(db, () => {
      throw new Error('boom');
    }).prune();
    expect(deleted).toBe(1);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
