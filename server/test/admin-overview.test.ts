import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import type { AuditRow } from '../src/admin/auth-service';
import { ATTENTION, BOT_UA_PATTERNS, attentionItems } from '../src/admin/metrics/attention';
import { BOT_UA_EXCEPTIONS } from '../src/admin/visit-classify';
import { overview } from '../src/admin/metrics/overview';
import { salesSummary } from '../src/admin/metrics/sales';
import type { AdminCtx } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, rules, testConfig } from './helpers';
import { seedCorrection, seedCorrectionCode, seedEvent, seedOrder, seedVisit } from './admin-fixtures';

const NOW = new Date('2026-12-02T20:00:00Z');
const ctx: AdminCtx = { tz: 'America/Los_Angeles', paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => NOW };
const fresh = () => openDatabase(':memory:');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 3600000;
const DAY = 24 * HOUR;
const extra = { webhookConfigured: true, audit: [] as AuditRow[] };
const att = (db: Database.Database, e: Partial<typeof extra> = {}) => attentionItems(db, ctx, { ...extra, ...e });
const keys = (db: Database.Database, e: Partial<typeof extra> = {}) => att(db, e).map(i => i.key);
const audit = (event: AuditRow['event'], at: string): AuditRow => ({ at, event, ip: null, userAgent: null, orderId: null });

describe('attention rules', () => {
  it('has nothing to say on an empty database, except a missing webhook', () => {
    const db = fresh();
    expect(att(db)).toEqual([]);
    expect(att(db, { webhookConfigured: false }).map(i => [i.level, i.key])).toEqual([['serious', 'webhook-missing']]);
  });

  it('flags a dispute or reversal from the last 30 days, one item per order, and nothing older', () => {
    const db = fresh();
    const d = seedOrder(db, { disputed_at: ago(29 * DAY), captured_at: ago(40 * DAY) });
    const r = seedOrder(db, { reversed_at: ago(2 * DAY), captured_at: ago(40 * DAY) });
    seedOrder(db, { disputed_at: ago(31 * DAY), captured_at: ago(60 * DAY) });
    seedOrder(db, { disputed_at: ago(2 * DAY), paypal_env: 'live' });
    const items = att(db);
    expect(items.map(i => i.key).filter(k => k.startsWith('dispute:')).sort()).toEqual([`dispute:${d.id}`, `dispute:${r.id}`].sort());
    const item = items.find(i => i.key === `dispute:${d.id}`)!;
    expect(item.level).toBe('critical');
    expect(item.text).toBe("Dispute opened on 2026-11-03, check PayPal's Resolution Center");
    expect(item.link).toEqual({ section: 'orders', orderId: d.id });
  });

  it('flags a [2108] webhook-attention event from the last 7 days, not an older one', () => {
    const db = fresh();
    seedEvent(db, { code: 2108, ts: ago(8 * DAY), source: 'server' });
    expect(keys(db)).toEqual([]);
    seedEvent(db, { code: 2108, ts: ago(6 * DAY), source: 'server' });
    const [i] = att(db);
    expect([i.level, i.key]).toEqual(['critical', 'webhook-attention']);
  });

  it('flags a dispute rate of 1.0% or more over the three full months before, not less', () => {
    const lastOctober = '2026-10-10T18:00:00.000Z'; // inside the window, more than 30 days ago
    const below = fresh();
    for (let i = 0; i < 100; i++) seedOrder(below, { captured_at: lastOctober });
    seedOrder(below, { captured_at: lastOctober, disputed_at: '2026-10-12T18:00:00.000Z' }); // 1 of 101
    expect(keys(below)).toEqual([]);

    const over = fresh();
    for (let i = 0; i < 98; i++) seedOrder(over, { captured_at: lastOctober });
    seedOrder(over, { captured_at: lastOctober, disputed_at: '2026-10-12T18:00:00.000Z' });
    seedOrder(over, { captured_at: lastOctober, disputed_at: '2026-10-13T18:00:00.000Z' }); // 2 of 100
    const [i] = att(over);
    expect([i.level, i.key, i.link]).toEqual(['critical', 'dispute-rate', { section: 'sales' }]);
  });

  it('needs at least two disputed orders in the window before the rate alert fires', () => {
    const lastOctober = '2026-10-10T18:00:00.000Z';
    const one = fresh();
    for (let i = 0; i < 9; i++) seedOrder(one, { captured_at: lastOctober });
    seedOrder(one, { captured_at: lastOctober, disputed_at: '2026-10-12T18:00:00.000Z' }); // 1 of 10: 10%, one order
    expect(keys(one)).toEqual([]);
    seedOrder(one, { captured_at: lastOctober, reversed_at: '2026-10-13T18:00:00.000Z' }); // a reversal counts as the second
    expect(keys(one)).toEqual(['dispute-rate']);
  });

  it.each([
    [1404, 'spike:1404'],
    [2103, 'spike:2103'],
    [1307, 'spike:1307'],
  ])('flags a spike of [%i] above 3 and above three times the 14-day daily average', (code, key) => {
    const at = (n: number) => ago(n * HOUR);
    const three = fresh();
    for (let i = 0; i < 3; i++) seedEvent(three, { code, ts: at(2 + i) });
    expect(keys(three)).toEqual([]);

    const four = fresh();
    for (let i = 0; i < 4; i++) seedEvent(four, { code, ts: at(2 + i) });
    const [spike] = att(four);
    expect([spike.level, spike.key]).toEqual(['serious', key]);

    // 28 events in the 14 days before is 2 a day: 6 is not above 3x, 7 is.
    const busy = (n: number) => {
      const db = fresh();
      for (let i = 0; i < 28; i++) seedEvent(db, { code, ts: ago(2 * DAY + i * 10 * HOUR) });
      for (let i = 0; i < n; i++) seedEvent(db, { code, ts: at(2 + i) });
      return keys(db);
    };
    expect(busy(6)).toEqual([]);
    expect(busy(7)).toEqual([key]);
  });

  it('flags a quiet shop only after a busy fortnight and 48 hours with no completed order', () => {
    const fortnight = (n: number, extraOrder = false) => {
      const db = fresh();
      for (let i = 0; i < n; i++) seedOrder(db, { captured_at: ago(5 * DAY) });
      if (extraOrder) seedOrder(db, { captured_at: ago(47 * HOUR) });
      return att(db);
    };
    const [quiet] = fortnight(14);
    expect([quiet.level, quiet.key]).toEqual(['serious', 'no-orders']);
    expect(fortnight(13)).toEqual([]);
    expect(fortnight(14, true).map(i => i.key)).not.toContain('no-orders');
  });

  it('flags an unconfigured webhook, and a [2107] rejection from the last 7 days', () => {
    const db = fresh();
    seedEvent(db, { code: 2107, ts: ago(8 * DAY), source: 'server' });
    expect(keys(db)).toEqual([]);
    seedEvent(db, { code: 2107, ts: ago(1 * DAY), source: 'server' });
    const [i] = att(db);
    expect([i.level, i.key]).toEqual(['serious', 'webhook-rejected']);
    expect(keys(db, { webhookConfigured: false }).sort()).toEqual(['webhook-missing', 'webhook-rejected']);
  });

  it('flags orders paid in the last 7 days and never downloaded, but not once printed or when older', () => {
    const db = fresh();
    const fresh7 = seedOrder(db, { captured_at: ago(2 * DAY) });
    seedEvent(db, { code: 2102, sessionId: 'S1', ts: ago(2 * DAY), source: 'server', props: { orderId: fresh7.id } });
    const [i] = att(db);
    expect([i.level, i.key]).toEqual(['warning', 'not-downloaded']);

    seedEvent(db, { code: 1403, sessionId: 'S1', ts: ago(2 * DAY) });
    expect(keys(db)).toEqual([]);

    const old = seedOrder(db, { captured_at: ago(8 * DAY) });
    seedEvent(db, { code: 2102, sessionId: 'S2', ts: ago(8 * DAY), source: 'server', props: { orderId: old.id } });
    expect(keys(db)).toEqual([]);
  });

  it('flags an unused correction code that expires within 3 days', () => {
    const db = fresh();
    seedCorrectionCode(db, { code: 'FIX-LATER', createdAt: ago(5 * DAY), expiresAt: new Date(NOW.getTime() + 4 * DAY).toISOString() });
    seedCorrectionCode(db, { code: 'FIX-USED', createdAt: ago(5 * DAY), expiresAt: new Date(NOW.getTime() + 1 * DAY).toISOString(), usedAt: ago(1 * DAY) });
    seedCorrectionCode(db, { code: 'FIX-GONE', createdAt: ago(20 * DAY), expiresAt: ago(1 * DAY) });
    expect(keys(db)).toEqual([]);
    seedCorrectionCode(db, { code: 'FIX-SOON', createdAt: ago(10 * DAY), expiresAt: new Date(NOW.getTime() + 2 * DAY).toISOString() });
    const [i] = att(db);
    expect([i.level, i.key]).toEqual(['warning', 'code-expiring']);
    expect(i.text).not.toContain('FIX-SOON');
  });

  it('flags 5 failed sign-ins in 24 hours or any lockout in 7 days', () => {
    const db = fresh();
    const fails = (n: number) => Array.from({ length: n }, (_, i) => audit('login_failed', ago(i * HOUR)));
    expect(keys(db, { audit: fails(4) })).toEqual([]);
    const [i] = att(db, { audit: fails(5) });
    expect([i.level, i.key]).toEqual(['warning', 'sign-in-failures']);
    expect(keys(db, { audit: [...fails(4), audit('login_failed', ago(25 * HOUR))] })).toEqual([]);

    expect(keys(db, { audit: [audit('locked_out', ago(8 * DAY))] })).toEqual([]);
    const [lock] = att(db, { audit: [audit('locked_out', ago(6 * DAY))] });
    expect([lock.level, lock.key]).toEqual(['warning', 'locked-out']);
  });

  it('lists critical, then serious, then warning', () => {
    const db = fresh();
    seedCorrectionCode(db, { code: 'FIX-SOON', createdAt: ago(10 * DAY), expiresAt: new Date(NOW.getTime() + 1 * DAY).toISOString() });
    seedEvent(db, { code: 2107, ts: ago(1 * DAY), source: 'server' });
    seedOrder(db, { disputed_at: ago(2 * DAY), captured_at: ago(40 * DAY) });
    const levels = att(db).map(i => i.level);
    expect([...new Set(levels)]).toEqual(['critical', 'serious', 'warning']);
  });

  it('turns a failing rule into one serious item and keeps the rest', () => {
    const db = fresh();
    seedEvent(db, { code: 2107, ts: ago(1 * DAY), source: 'server' });
    const broken = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('correction_codes')) throw new Error('boom');
            return target.prepare(sql);
          };
        }
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const items = attentionItems(broken, ctx, extra);
    expect(items.map(i => [i.level, i.key, i.text])).toEqual(
      expect.arrayContaining([
        ['serious', 'rule-error:code-expiring', 'A check could not run: code-expiring'],
        ['serious', 'webhook-rejected', expect.any(String)],
      ]),
    );
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('exports the thresholds and bot patterns as the brief states', () => {
    expect(ATTENTION.disputeDays).toBe(30);
    expect(BOT_UA_PATTERNS).toEqual(['bot', 'crawl', 'spider', 'headless', 'lighthouse', 'pingdom', 'uptime', 'monitor']);
    expect(BOT_UA_EXCEPTIONS).toEqual(['cubot']);
  });
});

describe('overview', () => {
  it('matches the Sales page for the same range', () => {
    const db = fresh();
    seedOrder(db, { qty: 2, unitCents: 799 });
    seedOrder(db, { qty: 1, refunded_at: ago(1 * HOUR), refunded_cents: 899 });
    seedOrder(db, { captured_at: ago(40 * DAY) });
    seedCorrection(db);
    const o = overview(db, ctx, '30d', extra);
    const s = salesSummary(db, ctx, '30d');
    expect(o.range).toBe('30d');
    expect(o.revenueCents).toEqual(s.grossCents);
    expect(o.paidOrders).toEqual(s.paidOrders);
    expect(o.stubsPerOrder).toBe(s.stubsPerOrder);
    expect(o.refundedCents).toBe(s.refundedCents);
    expect(o.refundedOrders).toBe(s.refundedOrders);
    expect(o.revenueByDay).toEqual(s.revenueByDay);
    expect(o.averageOrderCents).toBe(Math.round(s.grossCents.value / s.paidOrders.value));
    expect(o.latestOrders).toHaveLength(4);
  });

  it('is empty and null-safe on an empty database', () => {
    const o = overview(fresh(), ctx, '30d', extra);
    expect(o.attention).toEqual([]);
    expect(o.conversion).toEqual({ rate: null, buyers: 0, visitors: 0 });
    expect(o.averageOrderCents).toBeNull();
    expect(o.stubsPerOrder).toBeNull();
    expect(o.latestOrders).toEqual([]);
    expect(o.visitors).toEqual({ value: 0, previous: 0 });
    expect(o.funnel!.map(f => f.sessions)).toEqual([0, 0, 0, 0, 0]);
  });

  it('never fails on a range over the raw-event limit: the visitor parts come back null and say why', () => {
    const db = fresh();
    seedOrder(db, { captured_at: ago(3 * HOUR) });
    for (const s of ['A', 'B', 'C']) seedEvent(db, { code: 1002, sessionId: s, visitorId: `v${s}`, ts: ago(4 * HOUR), props: { path: '/' } });
    const ok = overview(db, ctx, '7d', extra);
    expect([ok.tooManyVisits, ok.visitors!.value]).toEqual([false, 3]);
    const o = overview(db, { ...ctx, rawEventLimit: 2 }, '7d', extra);
    expect([o.tooManyVisits, o.visitors, o.funnel, o.buyersBySource]).toEqual([true, null, null, null]);
    expect(o.conversion).toEqual({ rate: null, buyers: 0, visitors: 0 });
    expect(o.paidOrders.value).toBe(1);
    // Only the previous period over the limit: the figure stays, its comparison goes.
    for (const s of ['P', 'Q', 'R', 'S']) seedEvent(db, { code: 1002, sessionId: s, visitorId: `v${s}`, ts: ago(9 * DAY), props: { path: '/' } });
    const prev = overview(db, { ...ctx, rawEventLimit: 3 }, '7d', extra);
    expect([prev.tooManyVisits, prev.visitors]).toEqual([false, { value: 3, previous: null }]);
    expect(overview(db, { ...ctx, rawEventLimit: 2 }, '12m', extra).tooManyVisits).toBe(false);
  });

  it('shows the latest five orders only', () => {
    const db = fresh();
    for (let i = 0; i < 7; i++) seedOrder(db, { created_at: ago(i * HOUR), captured_at: ago(i * HOUR) });
    expect(overview(db, ctx, '30d', extra).latestOrders).toHaveLength(5);
  });

  it('lists completed orders and corrections only: an abandoned or failed checkout is not a latest order', () => {
    const db = fresh();
    const paid = seedOrder(db, { created_at: ago(5 * HOUR), captured_at: ago(5 * HOUR) });
    const refunded = seedOrder(db, { created_at: ago(4 * HOUR), captured_at: ago(4 * HOUR), refunded_at: ago(1 * HOUR), refunded_cents: 899 });
    const fix = seedCorrection(db);
    seedOrder(db, { status: 'CREATED', created_at: ago(2 * HOUR) });
    seedOrder(db, { status: 'FAILED', created_at: ago(1 * HOUR) });
    const got = overview(db, ctx, '30d', extra).latestOrders.map(o => o.id).sort();
    expect(got).toEqual([paid.id, refunded.id, fix.id].sort());
  });

  it('counts visitors and funnel sessions, leaving robots out', () => {
    const db = fresh();
    const buyer = seedOrder(db, { captured_at: ago(3 * HOUR) });
    const ev = (code: number, sessionId: string, visitor: string, props?: Record<string, unknown>, userAgent?: string) => {
      db.prepare(
        `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, props_json, user_agent)
         VALUES (?, ?, 'client', ?, ?, ?, 'E', 'info', ?, ?)`,
      ).run(ago(4 * HOUR), ago(4 * HOUR), visitor, sessionId, code, props ? JSON.stringify(props) : null, userAgent ?? null);
    };
    ev(1001, 'A', 'va');
    ev(1101, 'A', 'va');
    ev(1103, 'A', 'va', { step: 3 });
    ev(1103, 'A', 'va', { step: 4 });
    ev(1302, 'A', 'va');
    seedEvent(db, { code: 2102, sessionId: 'A', ts: ago(3 * HOUR), source: 'server', props: { orderId: buyer.id } });
    ev(1001, 'B', 'vb');
    ev(1101, 'B', 'vb');
    ev(1001, 'C', 'vc', undefined, 'Mozilla/5.0 (compatible; Googlebot/2.1)');
    ev(1101, 'C', 'vc');
    ev(1302, 'C', 'vc');
    // Only the second event of D carries the robot's agent; the whole session still goes.
    ev(1001, 'D', 'vd');
    ev(1101, 'D', 'vd', undefined, 'HeadlessChrome/120');

    const o = overview(db, ctx, '7d', extra);
    expect(o.visitors!.value).toBe(2);
    expect(o.funnel).toEqual([
      { stage: 'visited', sessions: 2 },
      { stage: 'started', sessions: 2 },
      { stage: 'review', sessions: 1 },
      { stage: 'paypal', sessions: 1 },
      { stage: 'paid', sessions: 1 },
    ]);
    expect(o.conversion).toEqual({ rate: 0.5, buyers: 1, visitors: 2 });
  });

  it('counts a Cubot phone as a visitor and drops other robots', () => {
    const db = fresh();
    const uas: Record<string, string> = {
      cubot: 'Mozilla/5.0 (Linux; Android 13; CUBOT KINGKONG) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
      slack: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      ads: 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) Mobile/15E148 Safari/604.1 (compatible; AdsBot-Google-Mobile)',
      foo: 'FooBot 1.0',
      bing: 'Mozilla/5.0 (compatible; bingbot/2.0)',
      google: 'Mozilla/5.0 (compatible; Googlebot/2.1)',
    };
    for (const [k, ua] of Object.entries(uas)) {
      db.prepare(
        `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, user_agent)
         VALUES (?, ?, 'client', ?, ?, 1001, 'E', 'info', ?)`,
      ).run(ago(4 * HOUR), ago(4 * HOUR), `v_${k}`, `s_${k}`, ua);
    }
    expect(overview(db, ctx, '7d', extra).visitors!.value).toBe(1);
  });

  it('trusts the visit row over the user agent, and a robot session stays out whatever day its robot event falls on', () => {
    const db = fresh();
    seedVisit(db, { sessionId: 'R', visitorId: 'vr', isBot: true, startedAt: ago(4 * HOUR) });
    seedEvent(db, { code: 1001, sessionId: 'R', visitorId: 'vr', ts: ago(4 * HOUR) });
    // The visit row says it is a person: an event with a robot-like agent does not change that.
    seedVisit(db, { sessionId: 'P', visitorId: 'vp', startedAt: ago(4 * HOUR) });
    seedEvent(db, { code: 1001, sessionId: 'P', visitorId: 'vp', ts: ago(4 * HOUR), userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    // No visit row: a robot's agent on an event outside the range still marks the whole session.
    seedEvent(db, { code: 1001, sessionId: 'Q', visitorId: 'vq', ts: ago(4 * HOUR) });
    seedEvent(db, { code: 1001, sessionId: 'Q', visitorId: 'vq', ts: ago(30 * DAY), userAgent: 'HeadlessChrome/120' });
    expect(overview(db, ctx, 'today', extra).visitors!.value).toBe(1);
  });

  it('lists paid orders by source, largest revenue first, for ranges with visitor data only', () => {
    const db = fresh();
    const a = seedOrder(db, { captured_at: ago(3 * HOUR) });
    const b = seedOrder(db, { captured_at: ago(3 * HOUR), qty: 2, unitCents: 799 });
    seedVisit(db, { sessionId: 'A', visitorId: 'va', source: 'google', startedAt: ago(4 * HOUR) });
    seedEvent(db, { code: 1001, sessionId: 'A', visitorId: 'va', ts: ago(4 * HOUR) });
    seedEvent(db, { code: 2102, sessionId: 'A', ts: ago(3 * HOUR), source: 'server', props: { orderId: a.id } });
    seedVisit(db, { sessionId: 'B', visitorId: 'vb', source: 'campaign:spring', startedAt: ago(4 * HOUR) });
    seedEvent(db, { code: 1001, sessionId: 'B', visitorId: 'vb', ts: ago(4 * HOUR) });
    seedEvent(db, { code: 2102, sessionId: 'B', ts: ago(3 * HOUR), source: 'server', props: { orderId: b.id } });
    seedVisit(db, { sessionId: 'C', visitorId: 'vc', source: 'direct', startedAt: ago(4 * HOUR) });
    seedEvent(db, { code: 1001, sessionId: 'C', visitorId: 'vc', ts: ago(4 * HOUR) });
    expect(overview(db, ctx, '7d', extra).buyersBySource).toEqual([
      { source: 'campaign:spring', label: 'Campaign: spring', sessions: 1, started: 0, buyers: 1, revenueCents: 1598 },
      { source: 'google', label: 'Google search', sessions: 1, started: 0, buyers: 1, revenueCents: 899 },
    ]);
    expect(overview(db, ctx, '12m', extra).buyersBySource).toBeNull();
    expect(overview(fresh(), ctx, '7d', extra).buyersBySource).toEqual([]);
  });

  it('does not count a session whose only order is a correction as paid', () => {
    const db = fresh();
    const fix = seedCorrection(db, { captured_at: ago(3 * HOUR) });
    seedEvent(db, { code: 1304, sessionId: 'F', ts: ago(3 * HOUR), props: { orderId: fix.id } });
    seedEvent(db, { code: 2105, sessionId: 'F', ts: ago(3 * HOUR), source: 'server', props: { orderId: fix.id } });
    seedEvent(db, { code: 2102, sessionId: 'F', ts: ago(3 * HOUR), source: 'server', props: { orderId: fix.id } });
    const o = overview(db, ctx, '7d', extra);
    expect(o.funnel!.find(f => f.stage === 'paid')!.sessions).toBe(0);
    expect(o.conversion.buyers).toBe(0);
  });

  it.each(['12m', 'all'] as const)('has no visitor figures for %s, but still has revenue', range => {
    const db = fresh();
    seedOrder(db);
    seedEvent(db, { code: 1101, sessionId: 'A', ts: ago(1 * HOUR) });
    const o = overview(db, ctx, range, extra);
    expect(o.visitors).toBeNull();
    expect(o.funnel).toBeNull();
    expect(o.conversion.rate).toBeNull();
    expect(o.revenueCents.value).toBe(899);
  });

  it('carries no buyer name or email', () => {
    const db = fresh();
    seedOrder(db, { disputed_at: ago(1 * DAY), capture: { payer: { email_address: 'jordan@example.com', name: { given_name: 'Jordan', surname: 'Lee' } } } });
    const text = JSON.stringify(overview(db, ctx, '30d', extra));
    expect(text).not.toMatch(/jordan/i);
    expect(text).not.toContain('Lee');
  });
});

describe('GET /api/admin/overview', () => {
  afterEach(() => vi.restoreAllMocks());

  it('answers for a signed-in admin, validates the range and passes the webhook flag', async () => {
    const { service, paypal, db } = makeService();
    const adm = makeAdmin(db, { ctx, webhookConfigured: false });
    const app = createApp({ config: testConfig, orders: service, telemetry: makeTelemetry(db).telemetry, webhooks: makeWebhooks(db, paypal), admin: adm.deps });
    expect((await request(app).get('/api/admin/overview')).status).toBe(401);
    const login = await request(app).post('/api/admin/auth/login').send({ password: adm.password, code: adm.codeNow() });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    const res = await request(app).get('/api/admin/overview?range=7d').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.range).toBe('7d');
    expect(res.body.attention.map((i: any) => i.key)).toContain('webhook-missing');
    expect((await request(app).get('/api/admin/overview?range=bogus').set('Cookie', cookie)).body.error.code).toBe('BAD_RANGE');
  });
});
