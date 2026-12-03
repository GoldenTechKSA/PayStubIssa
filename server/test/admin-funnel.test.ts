import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import { funnelSummary } from '../src/admin/metrics/funnel';
import { RangeTooLargeError, RollupService } from '../src/admin/rollup';
import type { AdminCtx } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, rules, testConfig } from './helpers';
import { seedCorrection, seedEvent, seedOrder, seedVisit } from './admin-fixtures';

const TZ = 'America/Los_Angeles';
const NOW = new Date('2026-12-02T20:00:00Z');
const ctx: AdminCtx = { tz: TZ, paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => NOW };
const fresh = () => openDatabase(':memory:');
const D = '2026-12-02';
const t = (hhmm: string, day = D) => `${day}T${hhmm}:00.000Z`;
const ev = (db: Database.Database, sid: string, vid: string, code: number, ts: string, props?: Record<string, unknown>, extra: object = {}) =>
  seedEvent(db, { code, sessionId: sid, visitorId: vid, ts, props, ...extra });
const server = (db: Database.Database, sid: string, code: number, ts: string, props: Record<string, unknown>) =>
  seedEvent(db, { code, sessionId: sid, ts, props, source: 'server' });
const noNaN = (v: unknown): void => {
  if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
  else if (Array.isArray(v)) v.forEach(noNaN);
  else if (v && typeof v === 'object') Object.values(v).forEach(noNaN);
};
const stagesOf = (f: ReturnType<typeof funnelSummary>) => Object.fromEntries(f.stages.map(s => [s.stage, s.sessions]));

/** Steps 0-4 completed one by one: 1102 then 1103, `gaps` seconds apart (first view at `start`, a minute is 60). */
function walk(db: Database.Database, sid: string, vid: string, start: number, gaps: number[]) {
  let at = start;
  gaps.forEach((gap, step) => {
    const stamp = (s: number) => `${D}T${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000Z`;
    ev(db, sid, vid, 1102, stamp(at), { step, name: `S${step}` });
    ev(db, sid, vid, 1103, stamp(at + gap), { step, name: `S${step}` });
    at += gap;
  });
}
const hms = (h: number, m: number) => h * 3600 + m * 60;

function seedFunnel(db: Database.Database) {
  const o1 = seedOrder(db, { id: 'OF1', qty: 2, unitCents: 799, captured_at: t('18:10') }); // 1598
  const o7 = seedOrder(db, { id: 'OF7', captured_at: t('16:05') }); // 899
  const fix = seedCorrection(db, { id: 'FIXF', captured_at: t('21:00') });
  // f1: phone, Google; all five steps (60, 180, 60, 60, 60 s); bundle button; a coupon; pays 10 minutes after entering; never downloads.
  seedVisit(db, { sessionId: 'f1', visitorId: 'v1', source: 'google', device: 'phone' });
  ev(db, 'f1', 'v1', 1002, t('17:50'), { path: '/' });
  ev(db, 'f1', 'v1', 1005, t('17:55'), { placement: 'hero' });
  ev(db, 'f1', 'v1', 1101, t('18:00'), { draftRestored: false });
  walk(db, 'f1', 'v1', hms(18, 0), [60, 180, 60, 60, 60]);
  ev(db, 'f1', 'v1', 1301, t('18:08'), { attested: true });
  ev(db, 'f1', 'v1', 1302, t('18:09'), { orderId: o1.id });
  ev(db, 'f1', 'v1', 1309, t('18:09'), { amountCents: 100 });
  server(db, 'f1', 2102, t('18:10'), { orderId: o1.id });
  // f2: desktop, direct; first step takes five minutes; goes back once; PayPal fails, then is cancelled; the coupon is refused; leaves on the last step.
  seedVisit(db, { sessionId: 'f2', visitorId: 'v2', source: 'direct', device: 'desktop' });
  ev(db, 'f2', 'v2', 1002, t('18:55'), { path: '/' });
  ev(db, 'f2', 'v2', 1005, t('18:56'), { placement: 'pricing_card' });
  ev(db, 'f2', 'v2', 1101, t('19:00'), { draftRestored: true });
  walk(db, 'f2', 'v2', hms(19, 0), [300, 60, 30, 30, 30]);
  ev(db, 'f2', 'v2', 1104, t('19:12'), { step: 1 });
  ev(db, 'f2', 'v2', 1301, t('19:08'), { attested: true });
  ev(db, 'f2', 'v2', 1302, t('19:09'), { orderId: 'NOPE' });
  ev(db, 'f2', 'v2', 1305, t('19:09'), { orderId: 'NOPE', code: 'X', message: 'x' });
  ev(db, 'f2', 'v2', 1306, t('19:10'), { orderId: 'NOPE' });
  ev(db, 'f2', 'v2', 1310, t('19:10'), { code: 'x' });
  ev(db, 'f2', 'v2', 1106, t('19:11'), { lastStep: 5 });
  // f3: phone, Google; finishes step one without a view event; leaves there; an offer card.
  seedVisit(db, { sessionId: 'f3', visitorId: 'v3', source: 'google', device: 'phone' });
  ev(db, 'f3', 'v3', 1002, t('16:50'), { path: '/' });
  ev(db, 'f3', 'v3', 1004, t('16:55'), { stubCount: 5 });
  ev(db, 'f3', 'v3', 1101, t('17:00'), { draftRestored: false });
  ev(db, 'f3', 'v3', 1103, t('17:02'), { step: 0, name: 'S0' });
  ev(db, 'f3', 'v3', 1106, t('17:03'), { lastStep: 1 });
  // f4: no visit row, a page view only.
  ev(db, 'f4', 'v4', 1002, t('15:00'), { path: '/' });
  // f5: a robot, deep into the wizard.
  seedVisit(db, { sessionId: 'f5', visitorId: 'v5', isBot: true });
  ev(db, 'f5', 'v5', 1002, t('15:00'), { path: '/' });
  ev(db, 'f5', 'v5', 1101, t('15:01'), { draftRestored: false });
  walk(db, 'f5', 'v5', hms(15, 1), [30, 30, 30, 30, 30]);
  // f6: only a free correction: visited, never paid.
  seedVisit(db, { sessionId: 'f6', visitorId: 'v6', source: 'direct', device: 'desktop' });
  ev(db, 'f6', 'v6', 1002, t('21:00'), { path: '/' });
  server(db, 'f6', 2102, t('21:00'), { orderId: fix.id });
  // f7: desktop, Google; resumed a draft; paid five minutes after entering; downloaded; an offer card.
  seedVisit(db, { sessionId: 'f7', visitorId: 'v7', source: 'google', device: 'desktop' });
  ev(db, 'f7', 'v7', 1002, t('15:50'), { path: '/' });
  ev(db, 'f7', 'v7', 1004, t('15:55'), { stubCount: 5 });
  ev(db, 'f7', 'v7', 1101, t('16:00'), { draftRestored: true });
  ev(db, 'f7', 'v7', 1302, t('16:04'), { orderId: o7.id });
  server(db, 'f7', 2102, t('16:05'), { orderId: o7.id });
  ev(db, 'f7', 'v7', 1403, t('16:06'), { pages: 1 });
  // p1: the previous seven days.
  ev(db, 'p1', 'v8', 1002, t('18:00', '2026-11-21'), { path: '/' });
  ev(db, 'p1', 'v8', 1101, t('18:01', '2026-11-21'), { draftRestored: false });
}

describe('funnelSummary', () => {
  it('counts each stage of the fixture; a correction is not paid, robots are out', () => {
    const db = fresh();
    seedFunnel(db);
    const f = funnelSummary(db, ctx, '7d', {}, false);
    expect(f.range).toBe('7d');
    expect(f.stages.map(s => s.stage)).toEqual(['visited', 'started', 'step1', 'step2', 'step3', 'step4', 'step5', 'agreed', 'paypal', 'paid', 'downloaded']);
    expect(stagesOf(f)).toEqual({ visited: 6, started: 4, step1: 3, step2: 2, step3: 2, step4: 2, step5: 2, agreed: 2, paypal: 3, paid: 2, downloaded: 1 });
    expect(f.stages.every(s => s.previous === null)).toBe(true);
  });

  it('adds the previous period when compare is asked for', () => {
    const db = fresh();
    seedFunnel(db);
    const f = funnelSummary(db, ctx, '7d', {}, true);
    expect(f.stages.map(s => s.previous)).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('refuses a window over the raw-event limit and leaves out a previous period over it', () => {
    const db = fresh();
    seedFunnel(db);
    const inWeek = (db.prepare('SELECT COUNT(*) AS n FROM telemetry_events WHERE ts >= ?').get('2026-11-26T08:00:00.000Z') as { n: number }).n;
    const before = (db.prepare('SELECT COUNT(*) AS n FROM telemetry_events WHERE ts < ?').get('2026-11-26T08:00:00.000Z') as { n: number }).n;
    expect(() => funnelSummary(db, { ...ctx, rawEventLimit: inWeek - 1 }, '7d', {}, false)).toThrow(RangeTooLargeError);
    // Add events to the previous week until it alone is over the limit.
    for (let i = 0; i <= inWeek - before; i++) ev(db, `pp${i}`, `vpp${i}`, 1002, t('18:00', '2026-11-22'), { path: '/' });
    const f = funnelSummary(db, { ...ctx, rawEventLimit: inWeek }, '7d', {}, true);
    expect(stagesOf(f).visited).toBe(6);
    expect(f.stages.every(s => s.previous === null)).toBe(true);
  });

  it('names the biggest loss after visited to started, and skips stages that gained', () => {
    const db = fresh();
    seedFunnel(db);
    // paypal (3) to paid (2) and paid (2) to downloaded (1) lose a third and a half; agreed to paypal gains.
    expect(funnelSummary(db, ctx, '7d', {}, false).biggestLoss).toEqual({ from: 'paid', to: 'downloaded', lost: 1, of: 2 });
  });

  it('measures time to pay, the slowest step, and draft resumers among buyers', () => {
    const db = fresh();
    seedFunnel(db);
    const f = funnelSummary(db, ctx, '7d', {}, false);
    expect(f.medianSecondsToPay).toBe(450); // f1 600 s, f7 300 s
    expect(f.slowestStep).toEqual({ step: 0, medianSeconds: 180 }); // 60 s and 300 s
    expect(f.draftResumedBuyers).toEqual({ count: 1, of: 2 });
  });

  it('counts the checkout events and the wizard exits', () => {
    const db = fresh();
    seedFunnel(db);
    const f = funnelSummary(db, ctx, '7d', {}, false);
    expect(f.checkout).toEqual({ cancelled: 1, failed: 1, couponApplied: 1, couponRejected: 1, paidNotDownloaded: 1, opened: 3 });
    expect(f.exits).toEqual([
      { step: 0, left: 0, wentBack: 0 },
      { step: 1, left: 1, wentBack: 1 },
      { step: 2, left: 0, wentBack: 0 },
      { step: 3, left: 0, wentBack: 0 },
      { step: 4, left: 0, wentBack: 0 },
      { step: 5, left: 1, wentBack: 0 },
    ]);
  });

  it('lists bundle buttons and offer cards with clicks, buyers and the average order', () => {
    const db = fresh();
    seedFunnel(db);
    expect(funnelSummary(db, ctx, '7d', {}, false).offers).toEqual([
      { key: 'tier:5', label: 'Offer card from 5 stubs', clicks: 2, buyers: 1, averageOrderCents: 899 },
      { key: 'bundle:hero', label: 'Bundle button, top of the home page', clicks: 1, buyers: 1, averageOrderCents: 1598 },
      { key: 'bundle:pricing_card', label: 'Bundle button, price card', clicks: 1, buyers: 0, averageOrderCents: null },
    ]);
  });

  it('applies the device and source filters to the stages', () => {
    const db = fresh();
    seedFunnel(db);
    expect(stagesOf(funnelSummary(db, ctx, '7d', { device: 'phone' }, false))).toMatchObject({ visited: 2, started: 2, paid: 1, downloaded: 0 });
    expect(stagesOf(funnelSummary(db, ctx, '7d', { source: 'google' }, false))).toMatchObject({ visited: 3, paid: 2, downloaded: 1 });
    expect(stagesOf(funnelSummary(db, ctx, '7d', { source: 'unknown' }, false))).toMatchObject({ visited: 1, started: 0 });
  });

  it('has the same stage counts as the permanent totals for the same days', () => {
    const db = fresh();
    seedFunnel(db);
    new RollupService({ db, tz: TZ, paypalEnv: 'sandbox', retentionDays: 90, now: () => NOW }).run({ force: true });
    const rows = db.prepare("SELECT dim, SUM(value) AS value FROM daily_stats WHERE metric = 'funnel_stage' AND day LIKE '____-__-__' AND day >= '2026-11-26' GROUP BY dim").all() as { dim: string; value: number }[];
    expect(Object.fromEntries(rows.map(r => [r.dim, r.value]))).toEqual(stagesOf(funnelSummary(db, ctx, '7d', {}, false)));
  });

  it('gives zeros and nulls, no NaN, on an empty database', () => {
    const f = funnelSummary(fresh(), ctx, '30d', {}, true);
    expect(f.stages.map(s => [s.sessions, s.previous]).every(([a, b]) => a === 0 && b === 0)).toBe(true);
    expect([f.biggestLoss, f.medianSecondsToPay, f.slowestStep, f.draftResumedBuyers]).toEqual([null, null, null, { count: 0, of: 0 }]);
    expect(f.offers).toEqual([]);
    expect(f.exits).toHaveLength(6);
    noNaN(f);
  });
});

describe('GET /api/admin/funnel', () => {
  function boot(c: AdminCtx = ctx) {
    const { service, paypal, db } = makeService();
    const adm = makeAdmin(db, { ctx: c });
    const app = createApp({ config: testConfig, orders: service, telemetry: makeTelemetry(db).telemetry, webhooks: makeWebhooks(db, paypal), admin: adm.deps });
    return { app, db, adm };
  }

  it('answers, filters and refuses what it should', async () => {
    const b = boot();
    seedFunnel(b.db);
    const login = await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    const get = (qs: string) => request(b.app).get(`/api/admin/funnel${qs}`).set('Cookie', cookie);
    const ok = await get('?range=7d&compare=1&device=phone');
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.stages[0]).toEqual({ stage: 'visited', sessions: 2, previous: 0 });
    expect((await get('?range=7d')).body.stages[0].previous).toBeNull();
    for (const range of ['12m', 'all', 'today', 'nope']) expect([range, (await get(`?range=${range}`)).body.error.code]).toEqual([range, 'BAD_RANGE']);
    expect((await get('?range=7d&device=fridge')).body.error.code).toBe('BAD_FILTER');
    expect((await get('?range=7d&source=a%20b')).body.error.code).toBe('BAD_FILTER');
    expect((await get('')).status).toBe(200); // the default range is 30d
  });

  it('answers 400 RANGE_TOO_LARGE for a window over the raw-event limit', async () => {
    const b = boot({ ...ctx, rawEventLimit: 2 });
    seedFunnel(b.db);
    const login = await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    const res = await request(b.app).get('/api/admin/funnel?range=7d').set('Cookie', cookie);
    expect([res.status, res.body.error.code]).toEqual([400, 'RANGE_TOO_LARGE']);
  });

  it('turns a failing query into 500 JSON', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const b = boot();
    const login = await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    b.db.exec('DROP TABLE telemetry_events');
    const res = await request(b.app).get('/api/admin/funnel?range=7d').set('Cookie', cookie);
    quiet.mockRestore();
    expect([res.status, res.body.error.code]).toEqual([500, 'ADMIN_ERROR']);
  });
});
