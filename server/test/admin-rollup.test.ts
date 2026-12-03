import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { MIN_SOURCE_VISITORS, PRUNED_THROUGH_KEY, RollupService, startHourlyRollup } from '../src/admin/rollup';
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
  // Fillers so that google, direct and unknown each reach MIN_SOURCE_VISITORS and keep their own rows.
  for (const [sid, source, device] of [['g2', 'google', 'phone'], ['g3', 'google', 'phone'], ['d2', 'direct', 'desktop'], ['d3', 'direct', 'desktop']]) {
    seedVisit(db, { sessionId: sid, visitorId: `w_${sid}`, source, device });
    ev(db, 1002, sid, `w_${sid}`, { path: '/' });
  }
  ev(db, 1002, 'u2', 'w_u2', { path: '/' });
}

describe('rollupDay', () => {
  it('writes the expected value for each metric', () => {
    const { db, rollup } = setup();
    seedDay(db);
    rollup.rollupDay(DAY);
    const s = stats(db);
    const expected: Record<string, number> = {
      'visitors|': 8, 'sessions|': 9, 'new_visitors|': 7, 'one_page_sessions|': 7,
      'page_views|/': 8, 'page_views|/offers': 1, 'page_views|/create': 1,
      'landings|/': 4, 'landings|/create': 1, 'landings|other': 1,
      'sessions_by_source|google': 3, 'sessions_by_source|direct': 3, 'sessions_by_source|unknown': 3,
      'sessions_by_device|phone': 3, 'sessions_by_device|desktop': 3, 'sessions_by_device|unknown': 3,
      'started_by_source|google': 1, 'started_by_source|unknown': 1,
      'funnel_stage|visited': 9, 'funnel_stage|started': 2, 'funnel_stage|step1': 1, 'funnel_stage|step2': 1,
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
    for (const sid of ['lone1', 'lone2', 'lone3']) {
      ev(db, 1002, sid, `v_${sid}`, { path: '/' });
      ev(db, 1101, sid, `v_${sid}`);
      ev(db, 1002, sid, `v_${sid}`, { path: '/create' });
    }
    rollup.rollupDay(DAY);
    expect(stats(db).get('sessions_by_source|unknown')).toBe(3);
    expect(stats(db).get('sessions_by_device|unknown')).toBe(3);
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
      for (let k = 0; k < MIN_SOURCE_VISITORS + (i < 10 ? 1 : 0); k++) {
        const sid = `f${i}_${k}`;
        seedVisit(db, { sessionId: sid, source: `campaign:c${String(i).padStart(2, '0')}` });
        ev(db, 1002, sid, `v${sid}`, { path: '/' });
      }
    }
    rollup.rollupDay(DAY);
    const dims = [...stats(db).keys()].filter(k => k.startsWith('sessions_by_source|'));
    expect(dims.length).toBe(51);
    expect(stats(db).get('sessions_by_source|other')).toBe(10 * MIN_SOURCE_VISITORS);
  });

  it('never folds direct or unknown into other under the 50-source cap', () => {
    const { db, rollup } = setup();
    seedVisit(db, { sessionId: 'd1', source: 'direct' });
    ev(db, 1002, 'd1', 'vd1', { path: '/' });
    ev(db, 1002, 'u1', 'vu1', { path: '/' });
    for (let i = 0; i < 55; i++) {
      for (let k = 0; k < MIN_SOURCE_VISITORS + 1; k++) {
        const sid = `m${i}_${k}`;
        seedVisit(db, { sessionId: sid, source: `campaign:m${String(i).padStart(2, '0')}` });
        ev(db, 1002, sid, `v${sid}`, { path: '/' });
      }
    }
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('sessions_by_source|direct')).toBe(1);
    expect(s.get('sessions_by_source|unknown')).toBe(1);
    expect(s.get('sessions_by_source|other')).toBe(5 * (MIN_SOURCE_VISITORS + 1));
    expect([...s.keys()].filter(k => k.startsWith('sessions_by_source|')).length).toBe(53);
  });

  it('counts people, not sessions: one visitor with three sessions from a personal tag is folded', () => {
    const { db, rollup } = setup();
    const jane = seedOrder(db, { id: 'JANE', captured_at: AT });
    for (const sid of ['j1', 'j2', 'j3']) {
      seedVisit(db, { sessionId: sid, visitorId: 'vjane', source: 'campaign:janedoe' });
      ev(db, 1002, sid, 'vjane', { path: '/' });
    }
    seedEvent(db, { code: 2102, sessionId: 'j1', ts: AT, source: 'server', props: { orderId: jane.id } });
    for (const sid of ['t1', 't2', 't3']) {
      seedVisit(db, { sessionId: sid, visitorId: `v${sid}`, source: 'campaign:spring' });
      ev(db, 1002, sid, `v${sid}`, { path: '/' });
    }
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('sessions_by_source|other')).toBe(3);
    expect(s.get('orders_by_source|other')).toBe(1);
    expect(s.get('revenue_cents_by_source|other')).toBe(899);
    expect(s.get('sessions_by_source|campaign:spring')).toBe(3);
    expect([...s.keys()].some(k => k.includes('janedoe'))).toBe(false);
    const total = [...s].filter(([k]) => k.startsWith('sessions_by_source|')).reduce((n, [, v]) => n + v, 0);
    expect(total).toBe(s.get('sessions|'));
  });

  it('folds a source that fewer than the minimum distinct visitors came from into other, orders and revenue too', () => {
    const { db, rollup } = setup();
    const rare = seedOrder(db, { id: 'RARE', captured_at: AT });
    const common = seedOrder(db, { id: 'COMMON', captured_at: AT });
    for (const sid of ['r1', 'r2']) {
      seedVisit(db, { sessionId: sid, source: 'campaign:newsletter-jsmith' });
      ev(db, 1002, sid, `v${sid}`, { path: '/' });
    }
    seedEvent(db, { code: 2102, sessionId: 'r1', ts: AT, source: 'server', props: { orderId: rare.id } });
    for (const sid of ['c1', 'c2', 'c3']) {
      seedVisit(db, { sessionId: sid, source: 'reddit' });
      ev(db, 1002, sid, `v${sid}`, { path: '/' });
    }
    seedEvent(db, { code: 2102, sessionId: 'c1', ts: AT, source: 'server', props: { orderId: common.id } });
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('sessions_by_source|other')).toBe(2);
    expect(s.get('orders_by_source|other')).toBe(1);
    expect(s.get('revenue_cents_by_source|other')).toBe(899);
    expect(s.get('sessions_by_source|reddit')).toBe(3);
    expect(s.get('orders_by_source|reddit')).toBe(1);
    expect([...s.keys()].some(k => k.includes('jsmith'))).toBe(false);
  });

  it('keeps direct and unknown named however few sessions they have, but still folds a rare campaign', () => {
    const { db, rollup } = setup();
    seedVisit(db, { sessionId: 'd1', source: 'direct' });
    ev(db, 1002, 'd1', 'vd1', { path: '/' });
    ev(db, 1002, 'u1', 'vu1', { path: '/' });
    for (const sid of ['k1', 'k2']) {
      seedVisit(db, { sessionId: sid, source: 'campaign:spring' });
      ev(db, 1002, sid, `v${sid}`, { path: '/' });
    }
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('sessions_by_source|direct')).toBe(1);
    expect(s.get('sessions_by_source|unknown')).toBe(1);
    expect(s.get('sessions_by_source|other')).toBe(2);
    expect(s.has('sessions_by_source|campaign:spring')).toBe(false);
  });

  it('keeps the 60 most confirmed templates a day and sums the rest under other', () => {
    const { db, rollup } = setup();
    for (let i = 0; i < 70; i++) {
      const key = `template-t${String(i).padStart(2, '0')}`;
      for (let k = 0; k < (i < 10 ? 2 : 1); k++) ev(db, 1202, `t${i}_${k}`, `vt${i}_${k}`, { templateKey: key });
    }
    rollup.rollupDay(DAY);
    const rows = [...stats(db)].filter(([k]) => k.startsWith('template_confirmed|'));
    expect(rows.length).toBe(61);
    expect(stats(db).get('template_confirmed|other')).toBe(10);
    expect(stats(db).get('template_confirmed|template-t59')).toBe(1);
    expect(stats(db).has('template_confirmed|template-t60')).toBe(false);
    expect(rows.reduce((n, [, v]) => n + v, 0)).toBe(80);
  });

  it('keeps the 200 most frequent error codes a day and sums the rest under other', () => {
    const { db, rollup } = setup();
    for (let i = 0; i < 210; i++) {
      const code = 1000 + i;
      for (let k = 0; k < (i < 5 ? 3 : 1); k++) seedEvent(db, { code, sessionId: `e${i}`, visitorId: `ve${i}`, ts: AT, level: 'error' });
    }
    rollup.rollupDay(DAY);
    const rows = [...stats(db)].filter(([k]) => k.startsWith('errors|'));
    expect(rows.length).toBe(201);
    expect(stats(db).get('errors|1000')).toBe(3);
    expect(stats(db).get('errors|other')).toBe(10);
    expect(rows.reduce((n, [, v]) => n + v, 0)).toBe(5 * 3 + 205);
  });

  it('writes a campaign tag or host shaped like a site visitor or session id as other', () => {
    const { db, rollup } = setup();
    const sources = ['campaign:s_abcdefgh12345678', 'v_qwertyuiop-_12', 'campaign:spring', 'campaign:s_short'];
    for (const [i, source] of sources.entries()) {
      for (let k = 0; k < MIN_SOURCE_VISITORS; k++) {
        const sid = `id${i}_${k}`;
        seedVisit(db, { sessionId: sid, visitorId: `v${sid}`, source });
        ev(db, 1002, sid, `v${sid}`, { path: '/' });
      }
    }
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('sessions_by_source|other')).toBe(2 * MIN_SOURCE_VISITORS);
    expect(s.get('sessions_by_source|campaign:spring')).toBe(MIN_SOURCE_VISITORS);
    expect(s.get('sessions_by_source|campaign:s_short')).toBe(MIN_SOURCE_VISITORS);
    expect([...s.keys()].some(k => k.includes('abcdefgh') || k.includes('qwerty'))).toBe(false);
  });

  it('counts an order once even when a replayed capture logs another 2102 on a later day', () => {
    const { db, rollup } = setup();
    const order = seedOrder(db, { id: 'ONCE', captured_at: AT });
    seedVisit(db, { sessionId: 'a', device: 'phone' });
    seedVisit(db, { sessionId: 'b', device: 'desktop' });
    ev(db, 1002, 'a', 'va', { path: '/' });
    seedEvent(db, { code: 2102, sessionId: 'a', ts: AT, source: 'server', props: { orderId: order.id } });
    // replay: same day, later, under another session; and again the next day
    seedEvent(db, { code: 2102, sessionId: 'b', ts: '2026-12-02T19:00:00.000Z', source: 'server', props: { orderId: order.id } });
    seedEvent(db, { code: 1002, sessionId: 'b', ts: '2026-12-03T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 2102, sessionId: 'b', ts: '2026-12-03T18:00:00.000Z', source: 'server', props: { orderId: order.id } });
    rollup.rollupDay(DAY);
    rollup.rollupDay('2026-12-03');
    const sum = (m: string) => (db.prepare('SELECT COALESCE(SUM(value), 0) AS n FROM daily_stats WHERE metric = ?').get(m) as any).n;
    expect(sum('orders_by_device')).toBe(1);
    expect(sum('revenue_cents_by_source')).toBe(899);
    expect(sum('funnel_stage') > 0).toBe(true);
    expect(stats(db).get('orders_by_device|phone')).toBe(1);
    expect(stats(db, '2026-12-03').get('orders_by_device|desktop')).toBeUndefined();
    expect(stats(db, '2026-12-03').get('funnel_stage|paid')).toBe(0);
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

  it('goes on to the next day when one day fails, and still records the run', () => {
    const { db, rollup } = setup();
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) seedEvent(db, { code: 1002, sessionId: `s${day}`, visitorId: 'v1', ts: `${day}T18:00:00.000Z`, props: { path: '/' } });
    const real = rollup.rollupDay.bind(rollup);
    const spy = vi.spyOn(rollup, 'rollupDay').mockImplementation(day => {
      if (day === '2026-12-01') throw new Error('disk full');
      real(day);
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(rollup.run()).toEqual(['2026-12-02', '2026-12-03']);
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0].join(' '))).toBe('[rollup] could not total 2026-12-01: disk full');
    expect(stats(db, '2026-12-03').get('sessions|')).toBe(1);
    // The run was recorded: a second one within the hour is skipped.
    expect(rollup.run()).toEqual([]);
    spy.mockRestore();
    err.mockRestore();
  });

  it('goes on when a month fails', () => {
    const { db, rollup } = setup();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'v1', ts: '2026-11-01T18:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'b', visitorId: 'v1', ts: '2026-12-02T18:00:00.000Z', props: { path: '/' } });
    const real = rollup.rollupMonth.bind(rollup);
    vi.spyOn(rollup, 'rollupMonth').mockImplementation((month, from) => {
      if (month === '2026-11') throw new Error('boom');
      real(month, from);
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    rollup.run();
    expect(err.mock.calls.map(c => c.join(' '))).toEqual(['[rollup] could not total the month 2026-11: boom']);
    expect((db.prepare("SELECT value FROM daily_stats WHERE metric = 'visitors_month' AND day = '2026-12'").get() as any).value).toBe(1);
    err.mockRestore();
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

  it('freezes yesterday after a row-ceiling prune cuts into it', () => {
    const { db, rollup } = setup();
    for (const [i, sid] of ['a', 'b', 'c'].entries()) seedEvent(db, { code: 1002, sessionId: sid, visitorId: `v${i}`, ts: `2026-12-02T1${i}:00:00.000Z`, props: { path: '/' } });
    rollup.run();
    expect(stats(db).get('sessions|')).toBe(3);
    new TelemetryService({ db, enabled: true, retentionDays: 90, maxRows: 2, now: () => NOW, out: () => {} }).prune();
    expect(db.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get()).toEqual({ n: 2 });
    expect((db.prepare('SELECT value FROM admin_state WHERE key = ?').get(PRUNED_THROUGH_KEY) as any).value).toBe('2026-12-02T10:00:00.000Z');
    rollup.run({ force: true });
    expect(stats(db).get('sessions|')).toBe(3);
  });

  it('leaves a gap, not an undercount, for a partly pruned day with no totals', () => {
    const { db, rollup } = setup();
    for (const [i, sid] of ['a', 'b', 'c'].entries()) seedEvent(db, { code: 1002, sessionId: sid, visitorId: `v${i}`, ts: `2026-12-02T1${i}:00:00.000Z`, props: { path: '/' } });
    new TelemetryService({ db, enabled: true, retentionDays: 90, maxRows: 2, now: () => NOW, out: () => {} }).prune();
    const days = rollup.run({ force: true });
    expect(days).not.toContain(DAY);
    expect(stats(db).size).toBe(0);
  });

  it('writes a young site\'s first, mid-day day when no prune has happened', () => {
    const { db, rollup } = setup();
    ev(db, 1002, 'a', 'v1', { path: '/' });
    expect(rollup.run()).toContain(DAY);
  });

  it('ignores a future-dated row the ceiling deletes, so today is still written', () => {
    const { db, rollup } = setup();
    seedEvent(db, { code: 1002, sessionId: 'f', visitorId: 'vf', ts: '2026-12-09T10:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'va', ts: '2026-12-03T18:00:00.000Z', props: { path: '/' } });
    new TelemetryService({ db, enabled: true, retentionDays: 90, maxRows: 1, now: () => NOW, out: () => {} }).prune();
    expect(db.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT value FROM admin_state WHERE key = ?').get(PRUNED_THROUGH_KEY)).toBeUndefined();
    expect(rollup.run({ force: true })).toContain('2026-12-03');
    expect(stats(db, '2026-12-03').get('sessions|')).toBe(1);
  });

  it('keeps a failed watermark write from losing the delete or throwing', () => {
    const { db } = setup();
    seedEvent(db, { code: 1002, sessionId: 'a', visitorId: 'va', ts: '2026-12-02T10:00:00.000Z', props: { path: '/' } });
    seedEvent(db, { code: 1002, sessionId: 'b', visitorId: 'vb', ts: '2026-12-02T11:00:00.000Z', props: { path: '/' } });
    db.exec('DROP TABLE admin_state');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const svc = new TelemetryService({ db, enabled: true, retentionDays: 90, maxRows: 1, now: () => NOW, out: () => {} });
    expect(() => svc.prune()).not.toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get()).toEqual({ n: 2 });
    err.mockRestore();
  });
});

describe('visitors_month and the watermark', () => {
  const month = (db: Database.Database, m: string) => (db.prepare("SELECT value FROM daily_stats WHERE metric = 'visitors_month' AND day = ?").get(m) as any)?.value;

  it('does not rewrite or write a month a prune has cut into', () => {
    const { db, rollup } = setup();
    for (const [i, sid] of ['a', 'b', 'c'].entries()) seedEvent(db, { code: 1002, sessionId: sid, visitorId: `v${i}`, ts: `2026-12-02T1${i}:00:00.000Z`, props: { path: '/' } });
    // the earliest event is inserted last, so the row ceiling keeps it and deletes later ones
    seedEvent(db, { code: 1002, sessionId: 'z', visitorId: 'vz', ts: '2026-12-01T12:00:00.000Z', props: { path: '/' } });
    rollup.run();
    expect(month(db, '2026-12')).toBe(4);
    new TelemetryService({ db, enabled: true, retentionDays: 90, maxRows: 2, now: () => NOW, out: () => {} }).prune();
    // the watermark is inside December, so December starts before it
    rollup.run({ force: true });
    expect(month(db, '2026-12')).toBe(4);
    db.prepare("DELETE FROM daily_stats WHERE metric = 'visitors_month'").run();
    rollup.run({ force: true });
    expect(month(db, '2026-12')).toBeUndefined();
  });
});

describe('every paid order counts on its day', () => {
  it('puts an order with no 2102 under unknown/unknown', () => {
    const { db, rollup } = setup();
    seedOrder(db, { id: 'NOEVT', captured_at: AT });
    seedVisit(db, { sessionId: 'a', source: 'direct' });
    ev(db, 1002, 'a', 'va', { path: '/' });
    rollup.rollupDay(DAY);
    expect(stats(db).get('orders_by_source|unknown')).toBe(1);
    expect(stats(db).get('orders_by_device|unknown')).toBe(1);
    expect(stats(db).get('revenue_cents_by_source|unknown')).toBe(899);
    expect(stats(db).has('orders_by_source|other')).toBe(false);
  });

  it('puts an order from a robot session under unknown/unknown and out of the funnel', () => {
    const { db, rollup } = setup();
    seedOrder(db, { id: 'BOTORD', captured_at: AT });
    seedVisit(db, { sessionId: 'bot', isBot: true, device: 'phone', source: 'google' });
    ev(db, 1002, 'bot', 'vb', { path: '/' });
    seedEvent(db, { code: 2102, sessionId: 'bot', ts: AT, source: 'server', props: { orderId: 'BOTORD' } });
    seedVisit(db, { sessionId: 'human', source: 'direct' });
    ev(db, 1002, 'human', 'vh', { path: '/' });
    rollup.rollupDay(DAY);
    const s = stats(db);
    expect(s.get('orders_by_source|unknown')).toBe(1);
    expect(s.get('revenue_cents_by_source|unknown')).toBe(899);
    expect(s.get('orders_by_device|unknown')).toBe(1);
    expect(s.get('orders_by_device|phone')).toBeUndefined();
    expect(s.get('funnel_stage|paid')).toBe(0);
  });

  it('adds up to the day\'s paid revenue, and leaves out other environments and corrections', () => {
    const { db, rollup } = setup();
    const a = seedOrder(db, { id: 'A1', captured_at: AT });
    const b = seedOrder(db, { id: 'A2', qty: 3, unitCents: 700, captured_at: '2026-12-02T20:00:00.000Z' });
    seedOrder(db, { id: 'LIVE', paypal_env: 'live', captured_at: AT });
    seedCorrection(db, { id: 'FIX2', captured_at: AT });
    seedOrder(db, { id: 'YESTERDAY', captured_at: '2026-12-01T18:00:00.000Z' });
    seedVisit(db, { sessionId: 'a', device: 'phone', source: 'google' });
    ev(db, 1002, 'a', 'va', { path: '/' });
    seedEvent(db, { code: 2102, sessionId: 'a', ts: AT, source: 'server', props: { orderId: a.id } });
    rollup.rollupDay(DAY);
    const rows = db.prepare("SELECT value FROM daily_stats WHERE day = ? AND metric = 'revenue_cents_by_source'").all(DAY) as { value: number }[];
    expect(rows.reduce((n, r) => n + r.value, 0)).toBe((a.captured_cents ?? 0) + (b.captured_cents ?? 0));
    expect(stats(db).get('orders_by_device|phone')).toBe(1);
    expect(stats(db).get('orders_by_device|unknown')).toBe(1);
  });
});

describe('hourly timer', () => {
  it('runs the roll-up every hour, logs one line when a run throws, and stops', () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const stop = startHourlyRollup({
      run: () => {
        calls += 1;
        if (calls === 2) throw new Error('locked');
      },
    });
    vi.advanceTimersByTime(3 * 3600000);
    expect(calls).toBe(3);
    expect(err.mock.calls.map(c => c.join(' '))).toEqual(['[rollup] hourly run failed: locked']);
    stop();
    vi.advanceTimersByTime(3 * 3600000);
    expect(calls).toBe(3);
    err.mockRestore();
    vi.useRealTimers();
  });
});
