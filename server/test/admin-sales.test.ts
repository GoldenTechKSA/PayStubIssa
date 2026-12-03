import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import { salesSummary } from '../src/admin/metrics/sales';
import { factsOf, isPaid, stateOf } from '../src/admin/order-facts';
import type { AdminCtx } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, rules, testConfig } from './helpers';
import { seedCorrection, seedCorrectionCode, seedEvent, seedOrder } from './admin-fixtures';

const NOW = new Date('2026-12-02T20:00:00Z');
const ctx: AdminCtx = { tz: 'America/Los_Angeles', paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => NOW };
const fresh = () => openDatabase(':memory:');

describe('salesSummary', () => {
  it('counts paid sandbox orders only, with corrections and stubs apart', () => {
    const db = fresh();
    seedOrder(db, { qty: 1, unitCents: 899 });
    seedOrder(db, { qty: 2, unitCents: 799 });
    seedOrder(db, { qty: 5, unitCents: 699 });
    seedOrder(db, { paypal_env: 'live' });
    seedCorrection(db);
    seedOrder(db, { status: 'CREATED' });
    const s = salesSummary(db, ctx, '30d');
    expect(s.grossCents.value).toBe(5992);
    expect(s.paidOrders.value).toBe(3);
    expect(s.corrections).toBe(1);
    expect(s.stubs).toBe(8);
    expect(s.stubsPerOrder).toBeCloseTo(8 / 3);
  });

  it('compares with the previous period', () => {
    const db = fresh();
    seedOrder(db, { captured_at: '2026-10-20T18:00:00.000Z' });
    const s = salesSummary(db, ctx, '30d');
    expect(s.grossCents).toEqual({ value: 0, previous: 899 });
    expect(s.paidOrders.previous).toBe(1);
    expect(salesSummary(db, ctx, 'all').grossCents.previous).toBeNull();
  });

  it('buckets by local day and zero-fills', () => {
    const db = fresh();
    seedOrder(db, { captured_at: '2026-12-02T07:30:00.000Z' });
    seedOrder(db, { captured_at: '2026-11-04T07:30:00.000Z' });
    const s = salesSummary(db, ctx, '30d');
    expect(s.revenueByDay).toHaveLength(30);
    expect(s.revenueByDay.find(d => d.day === '2026-12-01')?.value).toBe(899);
    expect(s.revenueByDay.find(d => d.day === '2026-12-02')?.value).toBe(0);
    expect(s.revenueByDay.find(d => d.day === '2026-11-03')?.value).toBe(899);
    expect(s.revenueByDay[29].day).toBe('2026-12-02');
    // 'all' runs from the first sale to today
    expect(salesSummary(db, ctx, 'all').revenueByDay[0].day).toBe('2026-11-03');
  });

  it('counts refunds and reversals by their own date', () => {
    const db = fresh();
    seedOrder(db, { qty: 1, refunded_cents: 899, refunded_at: '2026-12-01T18:00:00.000Z' });
    seedOrder(db, { qty: 2, unitCents: 799, reversed_at: '2026-12-01T19:00:00.000Z' });
    seedOrder(db, { qty: 5, unitCents: 699 });
    const s = salesSummary(db, ctx, '30d');
    expect(s.refundedCents).toBe(2497);
    expect(s.refundedOrders).toBe(2);
    expect(s.netCents).toBe(s.grossCents.value - 2497);
    expect(s.dispute.refunds).toBe(1);
    expect(s.dispute.reversals).toBe(1);
    expect(s.dispute.refundRate).toBeNull(); // under 20 paid orders
    // a refund dated before the range does not reduce this range's net
    const old = fresh();
    seedOrder(old, { refunded_cents: 899, refunded_at: '2026-09-01T18:00:00.000Z' });
    expect(salesSummary(old, ctx, '30d').refundedCents).toBe(0);
  });

  it('never takes back more than the sale: partial refund then reversal in later ranges', () => {
    const db = fresh();
    seedOrder(db, { qty: 2, unitCents: 799, captured_at: '2026-09-20T18:00:00.000Z', refunded_cents: 899, refunded_at: '2026-10-10T18:00:00.000Z', reversed_at: '2026-12-01T18:00:00.000Z' });
    expect(salesSummary(db, ctx, '30d').refundedCents).toBe(699); // the reversal's part: captured minus the earlier refund
    expect(salesSummary(db, ctx, 'all').refundedCents).toBe(1598); // each part counted once
    expect(salesSummary(db, ctx, 'all').refundedOrders).toBe(1);
  });

  it('counts refund and reversal inside one range as the captured amount, one order', () => {
    const db = fresh();
    seedOrder(db, { qty: 2, unitCents: 799, refunded_cents: 899, refunded_at: '2026-12-01T10:00:00.000Z', reversed_at: '2026-12-01T18:00:00.000Z' });
    const s = salesSummary(db, ctx, '30d');
    expect(s.refundedCents).toBe(1598);
    expect(s.refundedOrders).toBe(1);
  });

  it('counts a reversal with no refund, or a refund dated after it, as the full captured amount', () => {
    const db = fresh();
    seedOrder(db, { qty: 2, unitCents: 799, reversed_at: '2026-12-01T18:00:00.000Z' });
    expect(salesSummary(db, ctx, '30d').refundedCents).toBe(1598);
    const later = fresh();
    seedOrder(later, { qty: 2, unitCents: 799, refunded_cents: 899, refunded_at: '2026-12-02T10:00:00.000Z', reversed_at: '2026-12-01T18:00:00.000Z' });
    expect(salesSummary(later, ctx, '30d').refundedCents).toBe(1598);
  });

  it('counts a refund with no amount as an order with 0 cents', () => {
    const db = fresh();
    seedOrder(db, { refunded_at: '2026-12-01T18:00:00.000Z', refunded_cents: null });
    const s = salesSummary(db, ctx, '30d');
    expect(s.refundedCents).toBe(0);
    expect(s.refundedOrders).toBe(1);
  });

  it('falls back to the order total when captured_cents is null', () => {
    const db = fresh();
    seedOrder(db, { captured_cents: null });
    const s = salesSummary(db, ctx, '30d');
    expect(s.grossCents.value).toBe(899);
    expect(s.tiers[0].cents).toBe(899);
  });

  it('gives a refund rate from 20 paid orders up', () => {
    const db = fresh();
    for (let i = 0; i < 20; i++) seedOrder(db, i === 0 ? { refunded_cents: 899, refunded_at: '2026-12-01T18:00:00.000Z' } : {});
    expect(salesSummary(db, ctx, '30d').dispute.refundRate).toBeCloseTo(0.05);
  });

  it('keeps FIX codes out of the coupons', () => {
    const db = fresh();
    seedOrder(db, { coupon_code: 'WELCOME10', qty: 2, unitCents: 799, discountCents: 160 });
    seedCorrection(db, { coupon_code: 'FIX-ABC' });
    const s = salesSummary(db, ctx, '30d');
    expect(s.coupons).toEqual([{ key: 'WELCOME10', label: 'WELCOME10', orders: 1, cents: 1438, discountCents: 160 }]);
    expect(s.couponOrders).toBe(1);
    expect(s.couponDiscountCents).toBe(160);
  });

  it('puts each order in the tier its own quantity falls in', () => {
    const db = fresh();
    seedOrder(db, { qty: 1 });
    seedOrder(db, { qty: 3, unitCents: 799 });
    seedOrder(db, { qty: 4, unitCents: 799 });
    seedOrder(db, { qty: 5, unitCents: 699 });
    seedOrder(db, { qty: 12, unitCents: 599 });
    const s = salesSummary(db, ctx, '30d');
    expect(s.tiers.map(t => [t.key, t.orders])).toEqual([['1', 1], ['2', 2], ['5', 1], ['9', 1]]);
    expect(s.tiers.map(t => t.label)).toEqual(['1 stub', '2–4 stubs', '5–8 stubs', '9+ stubs']);
    expect(s.tiers[0].cents).toBe(899);
  });

  it('counts paid and confirmed per template', () => {
    const db = fresh();
    seedOrder(db, { meta: { templateKey: 'template-simple' } });
    seedOrder(db, { meta: { templateKey: 'template-simple' } });
    seedOrder(db, { meta: { templateId: 3 } });
    for (const sid of ['s1', 's2', 's3']) seedEvent(db, { code: 1202, sessionId: sid, ts: '2026-12-01T18:00:00.000Z', props: { templateKey: 'template-simple' } });
    seedEvent(db, { code: 1202, sessionId: 's1', ts: '2026-12-01T19:00:00.000Z', props: { templateKey: 'template-simple' } }); // same session again
    seedEvent(db, { code: 1202, sessionId: 's4', ts: '2026-12-01T18:00:00.000Z', props: { templateKey: 'template-modern' } });
    const s = salesSummary(db, ctx, '30d');
    const by = (k: string | null) => s.templates.find(t => t.templateKey === k);
    expect(by('template-simple')).toEqual({ templateKey: 'template-simple', paid: 2, confirmed: 3 });
    expect(by('template-modern')).toEqual({ templateKey: 'template-modern', paid: 0, confirmed: 1 });
    expect(by(null)).toEqual({ templateKey: null, paid: 1, confirmed: 0 });
  });

  it('fills confirmed from the permanent totals for 12m and all, within the range', () => {
    const db = fresh();
    seedOrder(db, { meta: { templateKey: 'template-simple' } });
    const put = db.prepare("INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, 'template_confirmed', ?, ?)");
    put.run('2026-11-10', 'template-simple', 4);
    put.run('2026-12-02', 'template-simple', 2);
    put.run('2026-12-02', 'template-modern', 1);
    put.run('2025-01-05', 'template-simple', 9); // before the 12 months
    db.prepare("INSERT INTO daily_stats (day, metric, dim, value) VALUES ('2026-12', 'visitors_month', '', 50)").run(); // not a day
    const confirmed = (range: '12m' | 'all') => Object.fromEntries(salesSummary(db, ctx, range).templates.map(t => [t.templateKey, t.confirmed]));
    expect(confirmed('12m')).toEqual({ 'template-simple': 6, 'template-modern': 1 });
    expect(confirmed('all')).toEqual({ 'template-simple': 15, 'template-modern': 1 });
  });

  it('computes the dispute rate over the three full months before this one', () => {
    const db = fresh();
    seedOrder(db, { unitCents: 2397, captured_at: '2026-10-10T18:00:00.000Z', disputed_at: '2026-10-20T18:00:00.000Z' });
    seedOrder(db, { unitCents: 97603, captured_at: '2026-09-15T18:00:00.000Z' });
    const { dispute } = salesSummary(db, ctx, '30d');
    expect(dispute.soldCents).toBe(100000);
    expect(dispute.disputedCents).toBe(2397);
    expect(dispute.rate).toBeCloseTo(0.02397);
    expect(dispute.disputes).toBe(0); // disputes are counted in the selected range
    expect(dispute.thresholdRate).toBe(0.015);
    expect(salesSummary(fresh(), ctx, '30d').dispute.rate).toBeNull();
  });

  it('reads correction code activity', () => {
    const db = fresh();
    seedCorrectionCode(db, { code: 'FIX-1', createdAt: '2026-12-01T18:00:00.000Z', expiresAt: '2026-12-15T18:00:00.000Z', usedAt: '2026-12-02T10:00:00.000Z' });
    seedCorrectionCode(db, { code: 'FIX-2', createdAt: '2026-11-10T18:00:00.000Z', expiresAt: '2026-11-24T18:00:00.000Z' });
    seedCorrectionCode(db, { code: 'FIX-3', createdAt: '2026-12-01T18:00:00.000Z', expiresAt: '2026-12-15T18:00:00.000Z' });
    expect(salesSummary(db, ctx, '30d').correctionCodes).toEqual({ issued: 3, used: 1, expired: 1 });
  });

  it('counts orders per weekday in the local zone', () => {
    const db = fresh();
    seedOrder(db, { captured_at: '2026-12-01T18:00:00.000Z' }); // Tuesday
    seedOrder(db, { captured_at: '2026-12-02T07:30:00.000Z' }); // Tuesday evening locally (Dec 1)
    const w = salesSummary(db, ctx, '30d').weekdays;
    expect(w).toHaveLength(7);
    expect(w[1]).toEqual({ day: 1, orders: 2 });
  });

  it('sums fees only when every paid order has one', () => {
    const db = fresh();
    const nested = { purchase_units: [{ payments: { captures: [{ seller_receivable_breakdown: { paypal_fee: { value: '0.61' } } }] } }] };
    seedOrder(db, { capture: nested });
    seedOrder(db, { capture: { seller_receivable_breakdown: { paypal_fee: { value: '1.20' } } } });
    expect(salesSummary(db, ctx, '30d').feesCents).toBe(181);
    seedOrder(db, {});
    expect(salesSummary(db, ctx, '30d').feesCents).toBeNull();
  });

  it('is all zeros on an empty database, without NaN', () => {
    const s = salesSummary(fresh(), ctx, '30d');
    expect(s.grossCents).toEqual({ value: 0, previous: 0 });
    expect(s.paidOrders.value).toBe(0);
    expect(s.netCents).toBe(0);
    expect(s.stubs).toBe(0);
    expect(s.stubsPerOrder).toBeNull();
    expect(s.feesCents).toBeNull();
    expect(s.templates).toEqual([]);
    expect(s.revenueByDay.every(d => d.value === 0)).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/NaN|Infinity/);
  });

  it('still counts an order whose quote and capture cannot be read', () => {
    const db = fresh();
    seedOrder(db, { quote_json: '{', capture_json: null });
    seedOrder(db, { qty: 2, unitCents: 799 });
    const s = salesSummary(db, ctx, '30d');
    expect(s.paidOrders.value).toBe(2);
    expect(s.grossCents.value).toBe(899 + 1598);
    expect(s.stubs).toBe(2);
    expect(s.stubsPerOrder).toBe(2);
  });

  it('never carries buyer data', () => {
    const db = fresh();
    seedOrder(db, { capture: { payer: { name: { given_name: 'Jane', surname: 'Private' }, email_address: 'jane@example.com' } } });
    expect(JSON.stringify(salesSummary(db, ctx, '30d'))).not.toMatch(/Jane|jane@/);
  });
});

describe('order facts', () => {
  it('reads buyer and fee from a browser capture, and null from webhook rows and corrections', () => {
    const db = fresh();
    const browser = seedOrder(db, {
      meta: { templateKey: 'template-simple', termsVersion: 'v1', attestedAt: '2026-12-02T17:00:00Z' },
      capture: {
        payer: { name: { given_name: 'Jane', surname: 'Doe' }, email_address: 'jane@example.com' },
        purchase_units: [{ payments: { captures: [{ seller_receivable_breakdown: { paypal_fee: { value: '0.61' } } }] } }],
      },
    });
    expect(factsOf(browser)).toMatchObject({
      qty: 1, unitCents: 899, discountCents: 0, templateKey: 'template-simple', termsVersion: 'v1',
      attestedAt: '2026-12-02T17:00:00Z', buyer: { name: 'Jane Doe', email: 'jane@example.com' }, feeCents: 61, isCorrection: false,
    });
    const hook = seedOrder(db, { capture: { id: 'CAP', seller_receivable_breakdown: { paypal_fee: { value: '0.61' } } } });
    expect(factsOf(hook)).toMatchObject({ buyer: null, feeCents: 61 });
    const fix = seedCorrection(db);
    expect(factsOf(fix)).toMatchObject({ buyer: null, feeCents: null, isCorrection: true });
    const broken = seedOrder(db, { quote_json: 'nope', client_meta_json: '[', capture_json: '{' });
    expect(factsOf(broken)).toMatchObject({ qty: null, unitCents: null, discountCents: 0, templateKey: null, buyer: null, feeCents: null });
  });

  it('ranks the state: disputed over reversed over refunded over correction over status', () => {
    const db = fresh();
    expect(stateOf(seedOrder(db, { disputed_at: 'x', reversed_at: 'x', refunded_at: 'x' }))).toBe('disputed');
    expect(stateOf(seedOrder(db, { reversed_at: 'x', refunded_at: 'x' }))).toBe('reversed');
    expect(stateOf(seedOrder(db, { refunded_at: 'x' }))).toBe('refunded');
    expect(stateOf(seedCorrection(db))).toBe('correction');
    expect(stateOf(seedOrder(db))).toBe('paid');
    expect(stateOf(seedOrder(db, { status: 'CREATED' }))).toBe('created');
    expect(stateOf(seedOrder(db, { status: 'FAILED' }))).toBe('failed');
  });

  it('counts as paid only a completed, matching-env, non-correction order', () => {
    const db = fresh();
    expect(isPaid(seedOrder(db), 'sandbox')).toBe(true);
    expect(isPaid(seedOrder(db), 'live')).toBe(false);
    expect(isPaid(seedOrder(db, { status: 'CREATED' }), 'sandbox')).toBe(false);
    expect(isPaid(seedCorrection(db), 'sandbox')).toBe(false);
  });
});

describe('GET /api/admin/sales', () => {
  function boot() {
    const { service, paypal, db } = makeService();
    const adm = makeAdmin(db, { ctx });
    const app = createApp({
      config: testConfig,
      orders: service,
      telemetry: makeTelemetry(db).telemetry,
      webhooks: makeWebhooks(db, paypal),
      admin: adm.deps,
    });
    return { app, adm, db };
  }

  it('answers 401 without a session, 200 with one, 400 for a bad range', async () => {
    const b = boot();
    seedOrder(b.db);
    expect((await request(b.app).get('/api/admin/sales')).status).toBe(401);
    const login = await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    const ok = await request(b.app).get('/api/admin/sales').set('Cookie', cookie);
    expect(ok.status).toBe(200);
    expect(ok.body.range).toBe('30d');
    expect(ok.body.grossCents.value).toBe(899);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect((await request(b.app).get('/api/admin/sales?range=7d').set('Cookie', cookie)).body.range).toBe('7d');
    const bad = await request(b.app).get('/api/admin/sales?range=bogus').set('Cookie', cookie);
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('BAD_RANGE');
    expect((await request(b.app).get('/api/admin/sales?range=7d&range=30d').set('Cookie', cookie)).status).toBe(400);
  });
});
