import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import { visitorsRaw, visitorsSummary, visitorsTotals } from '../src/admin/metrics/visitors';
import { RangeTooLargeError, RollupService, windowData } from '../src/admin/rollup';
import { addDays, dayStartUtc } from '../src/admin/time';
import type { AdminCtx } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, rules, testConfig } from './helpers';
import { seedEvent, seedOrder, seedVisit } from './admin-fixtures';

const TZ = 'America/Los_Angeles';
const NOW = new Date('2026-12-02T20:00:00Z');
const ctx: AdminCtx = { tz: TZ, paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => NOW };
const fresh = () => openDatabase(':memory:');
const BOT = 'Mozilla/5.0 (compatible; Googlebot/2.1)';

const at = (day: string, hhmm: string) => `${day}T${hhmm}:00.000Z`;
const ev = (db: Database.Database, sid: string | null, vid: string | null, code: number, ts: string, props?: Record<string, unknown>, extra: object = {}) =>
  seedEvent(db, { code, sessionId: sid, visitorId: vid, ts, props, ...extra });
const noNaN = (v: unknown): void => {
  if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
  else if (Array.isArray(v)) v.forEach(noNaN);
  else if (v && typeof v === 'object') Object.values(v).forEach(noNaN);
};

/** Hand-counted week: see the expectations below. Now is 2026-12-02 12:00 in Los Angeles. */
function seedWeek(db: Database.Database) {
  const order = seedOrder(db, { id: 'O1', captured_at: at('2026-12-02', '18:13') });
  // a1: phone, Google, paid; the visitor was seen on 2026-11-20 (in the previous period).
  ev(db, 'old', 'va', 1002, at('2026-11-20', '18:00'), { path: '/' });
  seedVisit(db, { sessionId: 'a1', visitorId: 'va', source: 'google', device: 'phone', landingPath: '/create' });
  ev(db, 'a1', 'va', 1002, at('2026-12-02', '18:00'), { path: '/' });
  ev(db, 'a1', 'va', 1002, at('2026-12-02', '18:02'), { path: '/offers' });
  ev(db, 'a1', 'va', 1101, at('2026-12-02', '18:05'));
  ev(db, 'a1', 'va', 1302, at('2026-12-02', '18:12'), { orderId: order.id });
  seedEvent(db, { code: 2102, sessionId: 'a1', ts: at('2026-12-02', '18:13'), source: 'server', props: { orderId: order.id } });
  ev(db, 'a1', 'va', 1403, at('2026-12-02', '18:30'), { pages: 1 });
  // a2: desktop, direct, one page.
  seedVisit(db, { sessionId: 'a2', visitorId: 'vb', source: 'direct', device: 'desktop', landingPath: '/' });
  ev(db, 'a2', 'vb', 1002, at('2026-12-02', '18:00'), { path: '/' });
  // a3: desktop, Google, two pages, five minutes, at 15:00 local.
  seedVisit(db, { sessionId: 'a3', visitorId: 'vc', source: 'google', device: 'desktop', landingPath: '/' });
  ev(db, 'a3', 'vc', 1002, at('2026-12-02', '23:00'), { path: '/' });
  ev(db, 'a3', 'vc', 1002, at('2026-12-02', '23:05'), { path: '/create' });
  // c1: tablet, a campaign, one page.
  seedVisit(db, { sessionId: 'c1', visitorId: 've', source: 'campaign:spring', device: 'tablet', landingPath: '/offers' });
  ev(db, 'c1', 've', 1002, at('2026-12-02', '18:00'), { path: '/offers' });
  // n1: no visit row (unknown source and device), one page.
  ev(db, 'n1', 'vn', 1002, at('2026-12-02', '18:00'), { path: '/privacy' });
  // d1: desktop, direct, on 2026-11-28: the first day with a visit row.
  seedVisit(db, { sessionId: 'd1', visitorId: 'vd', source: 'direct', device: 'desktop', landingPath: '/', localDay: '2026-11-28', startedAt: at('2026-11-28', '18:00') });
  ev(db, 'd1', 'vd', 1002, at('2026-11-28', '18:00'), { path: '/' });
  // Robots: by visit row, and by user agent with no visit row.
  seedVisit(db, { sessionId: 'b1', visitorId: 'vb1', isBot: true });
  ev(db, 'b1', 'vb1', 1002, at('2026-12-02', '18:00'), { path: '/' });
  ev(db, 'b2', 'vb2', 1002, at('2026-12-02', '18:00'), { path: '/' }, { userAgent: BOT });
}

describe('visitorsSummary from raw events', () => {
  it('counts every field of a hand-made week, robots left out', () => {
    const db = fresh();
    seedWeek(db);
    const v = visitorsSummary(db, ctx, '7d', {});
    expect(v.range).toBe('7d');
    expect(v.fromRollup).toBe(false);
    expect(v.partial).toBe(false);
    expect(v.untrackedBefore).toBe('2026-11-28');
    expect(v.visitors).toEqual({ value: 6, previous: 1 });
    expect(v.sessions).toBe(6);
    expect(v.newVisitors).toBe(5);
    expect(v.returningVisitors).toBe(1);
    expect(v.pagesPerSession).toBeCloseTo(8 / 6);
    expect(v.medianSessionSeconds).toBe(1050); // a1 1800 s, a3 300 s; the others have one event
    expect(v.onePageShare).toEqual({ count: 4, of: 6 });
    expect(v.returningBuyers).toEqual({ count: 1, of: 1 });
    expect(v.byDay.length).toBe(7);
    expect(v.byDay.filter(d => d.visitors > 0)).toEqual([
      { day: '2026-11-28', visitors: 1, started: 0 },
      { day: '2026-12-02', visitors: 5, started: 1 },
    ]);
    expect(v.devices).toEqual([
      { device: 'phone', sessions: 1, buyers: 1 },
      { device: 'tablet', sessions: 1, buyers: 0 },
      { device: 'desktop', sessions: 3, buyers: 0 },
      { device: 'unknown', sessions: 1, buyers: 0 },
    ]);
    expect(v.hours!.length).toBe(24);
    expect(v.hours![10]).toBe(5);
    expect(v.hours![15]).toBe(1);
    expect(v.hours!.reduce((a, b) => a + b, 0)).toBe(6);
    expect(v.sources).toEqual([
      { source: 'google', label: 'Google search', sessions: 2, started: 1, buyers: 1, revenueCents: 899 },
      { source: 'direct', label: 'Direct / typed in', sessions: 2, started: 0, buyers: 0, revenueCents: 0 },
      { source: 'unknown', label: 'Unknown', sessions: 1, started: 0, buyers: 0, revenueCents: 0 },
    ]);
    expect(v.campaigns).toEqual([{ source: 'campaign:spring', label: 'Campaign: spring', sessions: 1, started: 0, buyers: 0, revenueCents: 0 }]);
    expect(v.pages).toEqual([
      { path: '/', views: 4, landings: 3, exits: 2 },
      { path: '/offers', views: 2, landings: 1, exits: 2 },
      { path: '/create', views: 1, landings: 1, exits: 1 },
      { path: '/privacy', views: 1, landings: 0, exits: 1 },
    ]);
    noNaN(v);
  });

  it('buckets byDay from one window exactly as a window per day would', () => {
    const db = fresh();
    seedWeek(db);
    // A session that straddles local midnight, and one filtered session on another day.
    ev(db, 'mid', 'vm', 1002, at('2026-12-01', '07:30'), { path: '/' }); // 23:30 on 11-30 local
    ev(db, 'mid', 'vm', 1101, at('2026-12-01', '08:30')); // 00:30 on 12-01 local
    seedVisit(db, { sessionId: 'mid', visitorId: 'vm', source: 'google', device: 'phone', localDay: '2026-11-30', startedAt: at('2026-12-01', '07:30') });
    for (const filter of [{}, { device: 'phone' as const }, { source: 'google' }]) {
      const v = visitorsSummary(db, ctx, '7d', filter);
      for (const p of v.byDay) {
        const from = dayStartUtc(p.day, TZ);
        const next = dayStartUtc(addDays(p.day, 1), TZ);
        const d = windowData(db, 'sandbox', from, next, filter);
        expect(p, `${p.day} ${JSON.stringify(filter)}`).toEqual({ day: p.day, visitors: d.visitors.size, started: d.stages.get('started')!.size });
      }
      expect(v.byDay.some(p => p.visitors > 0)).toBe(true);
    }
  });

  it('narrows every number by device and by source; no-visit-row sessions are unknown', () => {
    const db = fresh();
    seedWeek(db);
    const phone = visitorsSummary(db, ctx, '7d', { device: 'phone' });
    expect([phone.sessions, phone.visitors.value, phone.onePageShare, phone.hours![10]]).toEqual([1, 1, { count: 0, of: 1 }, 1]);
    expect(phone.sources.map(s => s.source)).toEqual(['google']);
    expect(phone.returningBuyers).toEqual({ count: 1, of: 1 });
    const google = visitorsSummary(db, ctx, '7d', { source: 'google' });
    expect([google.sessions, google.visitors.value, google.devices.map(d => d.device)]).toEqual([2, 2, ['phone', 'desktop']]);
    expect(google.byDay.filter(d => d.visitors > 0)).toEqual([{ day: '2026-12-02', visitors: 2, started: 1 }]);
    const unknown = visitorsSummary(db, ctx, '7d', { source: 'unknown', device: 'unknown' });
    expect([unknown.sessions, unknown.pages.map(p => p.path)]).toEqual([1, ['/privacy']]);
    const none = visitorsSummary(db, ctx, '7d', { device: 'phone', source: 'direct' });
    expect(none.sessions).toBe(0);
    noNaN(none);
  });

  it('counts a visitor seen before the range as returning, not new', () => {
    const db = fresh();
    ev(db, 'old', 'vx', 1002, at('2026-10-01', '18:00'), { path: '/' });
    ev(db, 'now', 'vx', 1002, at('2026-12-02', '18:00'), { path: '/' });
    const v = visitorsSummary(db, ctx, 'today', {});
    expect([v.visitors.value, v.newVisitors, v.returningVisitors]).toEqual([1, 0, 1]);
  });

  it('has no untrackedBefore when the first visit row is at or before the range start', () => {
    const db = fresh();
    seedVisit(db, { sessionId: 's', localDay: '2026-11-01' });
    expect(visitorsSummary(db, ctx, '7d', {}).untrackedBefore).toBeNull();
    expect(visitorsSummary(fresh(), ctx, '7d', {}).untrackedBefore).toBeNull();
  });

  it('gives zeros and nulls, no NaN, on an empty database', () => {
    const v = visitorsSummary(fresh(), ctx, '30d', {});
    expect([v.sessions, v.visitors, v.pagesPerSession, v.medianSessionSeconds, v.onePageShare, v.returningBuyers]).toEqual([
      0,
      { value: 0, previous: 0 },
      null,
      null,
      { count: 0, of: 0 },
      { count: 0, of: 0 },
    ]);
    expect([v.devices, v.sources, v.campaigns, v.pages]).toEqual([[], [], [], []]);
    expect(v.byDay.length).toBe(30);
    noNaN(v);
  });
});

const seedAndFresh = () => {
  const db = fresh();
  seedWeek(db);
  return db;
};

describe('visitorsSummary from the permanent totals', () => {
  /** Three sessions from each source on each day, so no source is folded into `other`. */
  function seedDays(db: Database.Database) {
    const clock = new Date('2026-12-03T20:00:00Z');
    ev(db, 'old', 'vold', 1002, at('2026-11-20', '18:00'), { path: '/' });
    const sess = (sid: string, vid: string, day: string, source: string | null, device: string, path: string, extra: (s: string, v: string) => void = () => undefined) => {
      if (source !== null) seedVisit(db, { sessionId: sid, visitorId: vid, source, device, landingPath: path, localDay: day, startedAt: at(day, '18:00') });
      ev(db, sid, vid, 1002, at(day, '18:00'), { path });
      extra(sid, vid);
    };
    const paid = seedOrder(db, { id: 'P1', captured_at: at('2026-12-02', '18:20') });
    const lone = seedOrder(db, { id: 'P2', captured_at: at('2026-12-01', '18:20') }); // no [2102]: unknown
    void lone;
    for (const day of ['2026-12-01', '2026-12-02']) {
      for (let i = 0; i < 3; i++) {
        sess(`g${day}${i}`, i === 0 && day === '2026-12-02' ? 'vold' : `vg${day}${i}`, day, 'google', 'phone', '/create', (s, v) => {
          if (i === 0) {
            ev(db, s, v, 1101, at(day, '18:05'));
            ev(db, s, v, 1002, at(day, '18:06'), { path: '/offers' });
          }
          if (i === 1 && day === '2026-12-02') {
            ev(db, s, v, 1302, at(day, '18:15'), { orderId: paid.id });
            seedEvent(db, { code: 2102, sessionId: s, ts: at(day, '18:20'), source: 'server', props: { orderId: paid.id } });
          }
        });
        sess(`d${day}${i}`, `vd${day}${i}`, day, 'direct', 'desktop', '/');
        sess(`c${day}${i}`, `vc${day}${i}`, day, 'campaign:spring', 'tablet', '/offers');
        sess(`n${day}${i}`, `vn${day}${i}`, day, null, 'unknown', '/privacy');
      }
    }
    seedVisit(db, { sessionId: 'bot', isBot: true, localDay: '2026-12-02' });
    ev(db, 'bot', 'vbot', 1002, at('2026-12-02', '18:00'), { path: '/' });
    ev(db, 'botua', 'vbotua', 1002, at('2026-12-02', '18:00'), { path: '/' }, { userAgent: BOT });
    new RollupService({ db, tz: TZ, paypalEnv: 'sandbox', retentionDays: 90, now: () => clock }).run({ force: true });
    return clock;
  }

  it('reads 12m from daily_stats and agrees with the raw path on every shared field', () => {
    const db = fresh();
    const clock = seedDays(db);
    const days = ['2026-12-01', '2026-12-02', '2026-12-03'];
    const win = { from: dayStartUtc(days[0], TZ), to: dayStartUtc('2026-12-04', TZ), days, prevFrom: null, prevTo: null };
    const raw = visitorsRaw(db, { ...ctx, now: () => clock }, '30d', win, {});
    const totals = visitorsTotals(db, '12m', days, null);
    expect(raw.sessions).toBe(24);
    expect(totals.fromRollup).toBe(true);
    expect(totals.partial).toBe(false);
    expect(totals.hours).toBeNull();
    expect(totals.returningBuyers).toBeNull();
    expect(totals.medianSessionSeconds).toBeNull();
    expect(totals.pages.every(p => p.exits === null)).toBe(true);
    for (const k of ['sessions', 'newVisitors', 'returningVisitors', 'pagesPerSession', 'onePageShare', 'devices', 'sources', 'campaigns'] as const) {
      expect(totals[k], k).toEqual(raw[k]);
    }
    expect(totals.visitors.value).toBe(raw.visitors.value); // one calendar month holds all the days
    expect(totals.pages.map(p => [p.path, p.views, p.landings])).toEqual(raw.pages.map(p => [p.path, p.views, p.landings]));
    expect(totals.byDay).toEqual([{ day: '2026-12', visitors: raw.visitors.value, started: raw.byDay.reduce((a, d) => a + d.started, 0) }]);
    // The paid order lands under Google, the one with no capture event under unknown; the same on both paths.
    expect(totals.sources.find(s => s.source === 'google')).toMatchObject({ buyers: 1, revenueCents: 899 });
    expect(totals.sources.find(s => s.source === 'unknown')).toMatchObject({ buyers: 1, revenueCents: 899 });
    noNaN(totals);
  });

  it('answers a 12m range through the summary, with monthly points', () => {
    const db = fresh();
    const clock = seedDays(db);
    const v = visitorsSummary(db, { ...ctx, now: () => clock }, '12m', {});
    expect(v.fromRollup).toBe(true);
    expect(v.byDay.map(d => d.day)).toContain('2026-12');
    expect(v.sessions).toBe(25); // the 24 of the two days and the one on 2026-11-20
    expect(v.visitors.previous).toBeNull(); // the previous 12 months have no monthly figures
    const all = visitorsSummary(db, { ...ctx, now: () => clock }, 'all', {});
    expect(all.sessions).toBe(25);
    expect(all.visitors.previous).toBeNull();
  });

  it('does not lose untrackedBefore to the deletion of visit rows: it comes from the totals', () => {
    const db = fresh();
    const clock = new Date('2026-12-03T20:00:00Z');
    ev(db, 'early', 've', 1002, at('2026-11-20', '18:00'), { path: '/' }); // before visit rows existed: unknown
    seedVisit(db, { sessionId: 'tracked', visitorId: 'vt', source: 'google', localDay: '2026-12-01', startedAt: at('2026-12-01', '18:00') });
    ev(db, 'tracked', 'vt', 1002, at('2026-12-01', '18:00'), { path: '/' });
    new RollupService({ db, tz: TZ, paypalEnv: 'sandbox', retentionDays: 90, now: () => clock }).run({ force: true });
    const c = { ...ctx, now: () => clock };
    expect(visitorsSummary(db, c, '12m', {}).untrackedBefore).toBe('2026-12-01');
    db.prepare('DELETE FROM telemetry_visits').run(); // what the retention prune does
    expect(visitorsSummary(db, c, '12m', {}).untrackedBefore).toBe('2026-12-01');
    expect(visitorsSummary(db, c, 'all', {}).untrackedBefore).toBe('2026-12-01');
    // Tracking from the first day of data: nothing is untracked, with or without the visit rows.
    const db2 = fresh();
    seedVisit(db2, { sessionId: 'first', source: 'google', localDay: '2026-12-01', startedAt: at('2026-12-01', '18:00') });
    ev(db2, 'first', 'vf', 1002, at('2026-12-01', '18:00'), { path: '/' });
    new RollupService({ db: db2, tz: TZ, paypalEnv: 'sandbox', retentionDays: 90, now: () => clock }).run({ force: true });
    db2.prepare('DELETE FROM telemetry_visits').run();
    expect(visitorsSummary(db2, c, '12m', {}).untrackedBefore).toBeNull();
    expect(visitorsSummary(db2, c, 'all', {}).untrackedBefore).toBeNull();
  });

  it('labels the monthly visitors figure: partial when a month lacks one, previous null when any previous month does', () => {
    const db = fresh();
    const put = db.prepare("INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, 'visitors_month', '', ?)");
    put.run('2026-12', 7);
    const range = ['2026-11-30', '2026-12-01'];
    let v = visitorsTotals(db, '12m', range, { from: '2026-09', to: '2026-11' });
    expect([v.visitors, v.visitorsPartial]).toEqual([{ value: 7, previous: null }, true]); // November and September-October have no figure
    put.run('2026-11', 5);
    v = visitorsTotals(db, '12m', range, { from: '2026-09', to: '2026-11' });
    expect([v.visitors.value, v.visitorsPartial, v.visitors.previous]).toEqual([12, false, null]); // two previous months, none stored
    put.run('2026-09', 1);
    put.run('2026-10', 2);
    v = visitorsTotals(db, '12m', range, { from: '2026-09', to: '2026-11' });
    expect(v.visitors.previous).toBe(3);
    expect(visitorsSummary(seedAndFresh(), ctx, '7d', {}).visitorsPartial).toBe(false);
  });

  it('treats a day without totals as no data; partial only for a gap from the first totals day through yesterday', () => {
    const db = fresh();
    const put = db.prepare("INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, 'sessions', '', ?)");
    put.run('2026-11-29', 1);
    put.run('2026-12-01', 4);
    // Days before the first day with totals, and today (the last day), never make the range partial.
    let v = visitorsTotals(db, '12m', ['2026-11-27', '2026-11-28', '2026-11-29'], null);
    expect([v.sessions, v.partial]).toEqual([1, false]);
    v = visitorsTotals(db, '12m', ['2026-11-29', '2026-11-30'], null);
    expect([v.sessions, v.partial]).toEqual([1, false]);
    // 2026-11-30 lies after the first totals day and before today, with no totals: a real gap.
    v = visitorsTotals(db, '12m', ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'], null);
    expect([v.sessions, v.partial]).toEqual([5, true]);
    noNaN(v);
    const empty = visitorsSummary(fresh(), ctx, '12m', {});
    expect([empty.sessions, empty.partial, empty.pagesPerSession]).toEqual([0, false, null]);
    expect(visitorsSummary(fresh(), ctx, 'all', {}).partial).toBe(false);
  });

  it('does not call the 12m range partial for days before the first totals or for today', () => {
    const db = fresh();
    const put = db.prepare("INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, 'sessions', '', 1)");
    for (let d = '2026-11-20'; d <= '2026-12-01'; d = addDays(d, 1)) put.run(d);
    // Now is 2026-12-02 local: today has no totals yet, and nothing before 2026-11-20 ever had any.
    expect(visitorsSummary(db, ctx, '12m', {}).partial).toBe(false);
    expect(visitorsSummary(db, ctx, 'all', {}).partial).toBe(false);
    db.prepare("DELETE FROM daily_stats WHERE day = '2026-11-25'").run();
    expect(visitorsSummary(db, ctx, '12m', {}).partial).toBe(true);
  });
});

describe('raw-event limit', () => {
  const limited = (n: number): AdminCtx => ({ ...ctx, rawEventLimit: n });

  it('refuses a raw range holding more events than the limit, never a totals range', () => {
    const db = fresh();
    seedWeek(db);
    const inWeek = (db.prepare('SELECT COUNT(*) AS n FROM telemetry_events WHERE ts >= ?').get(dayStartUtc('2026-11-26', TZ)) as { n: number }).n;
    expect(() => visitorsSummary(db, limited(inWeek), '7d', {})).not.toThrow();
    expect(() => visitorsSummary(db, limited(inWeek - 1), '7d', {})).toThrow(RangeTooLargeError);
    expect(() => visitorsSummary(db, limited(1), '12m', {})).not.toThrow();
    expect(() => visitorsSummary(db, limited(1), 'all', {})).not.toThrow();
  });

  it('leaves the previous period out when only it is too large', () => {
    const db = fresh();
    ev(db, 'now1', 'vx', 1002, at('2026-12-02', '18:00'), { path: '/' });
    for (const s of ['p1', 'p2', 'p3']) ev(db, s, `v${s}`, 1002, at('2026-11-20', '18:00'), { path: '/' });
    expect(visitorsSummary(db, ctx, '7d', {}).visitors).toEqual({ value: 1, previous: 3 });
    expect(visitorsSummary(db, limited(2), '7d', {}).visitors).toEqual({ value: 1, previous: null });
  });
});

describe('GET /api/admin/visitors', () => {
  function boot(c: AdminCtx = ctx) {
    const { service, paypal, db } = makeService();
    const adm = makeAdmin(db, { ctx: c });
    const app = createApp({ config: testConfig, orders: service, telemetry: makeTelemetry(db).telemetry, webhooks: makeWebhooks(db, paypal), admin: adm.deps });
    return { app, db, adm };
  }
  // A sign-in code works once, so each test signs in once.
  const signedIn = async (b: ReturnType<typeof boot>) => {
    const login = await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    return (qs: string) => request(b.app).get(`/api/admin/visitors${qs}`).set('Cookie', cookie);
  };

  it('answers with no-store, applies filters, and refuses bad ones', async () => {
    const b = boot();
    seedWeek(b.db);
    const get = await signedIn(b);
    const ok = await get('?range=7d&device=phone');
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.sessions).toBe(1);
    expect((await get('?range=7d&source=google')).body.sessions).toBe(2);
    expect((await get('?range=7d&source=campaign:spring')).body.sessions).toBe(1);
    expect((await get('?range=7d&device=fridge')).body.error.code).toBe('BAD_FILTER');
    expect((await get('?range=7d&source=Not%20Ok!')).body.error.code).toBe('BAD_FILTER');
    expect((await get(`?range=7d&source=${'a'.repeat(65)}`)).status).toBe(400);
    expect((await get(`?range=7d&source=${'a'.repeat(64)}`)).status).toBe(200);
    expect((await get('?range=99d')).body.error.code).toBe('BAD_RANGE');
    const rollupFiltered = await get('?range=12m&device=phone');
    expect([rollupFiltered.status, rollupFiltered.body.error.code]).toEqual([400, 'FILTER_NEEDS_RAW']);
    const rollup = await get('?range=12m');
    expect([rollup.status, rollup.body.fromRollup]).toEqual([200, true]);
  });

  it('answers 400 RANGE_TOO_LARGE for a raw range over the raw-event limit', async () => {
    const b = boot({ ...ctx, rawEventLimit: 2 });
    seedWeek(b.db);
    const get = await signedIn(b);
    const res = await get('?range=7d');
    expect([res.status, res.body.error.code]).toEqual([400, 'RANGE_TOO_LARGE']);
    expect(res.body.error.message).toBe('This range holds too many visits to read live. Choose a shorter range.');
    expect((await get('?range=12m')).status).toBe(200);
  });

  it('turns a failing query into 500 JSON', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const b = boot();
    const get = await signedIn(b);
    b.db.exec('DROP TABLE telemetry_visits');
    const res = await get('?range=7d');
    quiet.mockRestore();
    expect([res.status, res.body.error.code]).toEqual([500, 'ADMIN_ERROR']);
  });
});

describe('visitorsSummary wiring', () => {
  it('uses the roll-up only for 12m and all', () => {
    const db = fresh();
    seedWeek(db);
    // Nothing was rolled up: a rollup range sees no sessions, a raw range sees them.
    expect(visitorsSummary(db, ctx, '90d', {}).sessions).toBe(7);
    expect(visitorsSummary(db, ctx, '12m', {}).sessions).toBe(0);
  });
});
