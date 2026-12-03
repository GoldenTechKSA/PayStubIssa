import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { openDatabase } from '../src/db';
import { BadCursorError, listOrders, orderDetail, ordersCsv } from '../src/admin/metrics/orders';
import type { AdminCtx } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, rules, testConfig } from './helpers';
import { seedCorrection, seedCorrectionCode, seedEvent, seedOrder, seedVisit, seedWebhookEvent } from './admin-fixtures';

const NOW = new Date('2026-12-02T20:00:00Z');
const ctx: AdminCtx = { tz: 'America/Los_Angeles', paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => NOW };
const fresh = () => openDatabase(':memory:');
const ids = (r: { items: { id: string }[] }) => r.items.map(i => i.id).sort();
const payer = { payer: { email_address: 'jordan@example.com', name: { given_name: 'Jordan', surname: 'Lee' } } };

describe('listOrders', () => {
  it('is empty on an empty database', () => {
    expect(listOrders(fresh(), ctx, { filter: 'all' })).toEqual({ items: [], nextCursor: null });
  });

  it('pages newest first, 50 at a time, with tie groups straddling the page boundaries', () => {
    const db = fresh();
    const rows = [];
    for (let i = 0; i < 120; i++) {
      const at = `2026-12-01T${String(Math.floor(i / 3)).padStart(2, '0')}:00:00.000Z`; // three share a time: 50 and 100 split a group
      rows.push(seedOrder(db, { created_at: at, captured_at: at }));
    }
    const expected = rows
      .sort((x, y) => (x.created_at === y.created_at ? (x.id < y.id ? 1 : -1) : x.created_at < y.created_at ? 1 : -1))
      .map(r => r.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = listOrders(db, ctx, { filter: 'all', cursor });
      expect(r.items.length).toBeLessThanOrEqual(50);
      seen.push(...r.items.map(i => i.id));
      cursor = r.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);
  });

  it('rejects a malformed cursor', () => {
    expect(() => listOrders(fresh(), ctx, { filter: 'all', cursor: '%%%' })).toThrow(BadCursorError);
  });

  it('each filter returns exactly its rows and hides the other environment', () => {
    const db = fresh();
    const paid = seedOrder(db);
    const created = seedOrder(db, { status: 'CREATED' });
    const failed = seedOrder(db, { status: 'FAILED' });
    const refunded = seedOrder(db, { refunded_at: '2026-12-02T19:00:00.000Z', refunded_cents: 899 });
    const disputed = seedOrder(db, { disputed_at: '2026-12-02T19:00:00.000Z' });
    const fix = seedCorrection(db);
    seedOrder(db, { paypal_env: 'live' });
    seedOrder(db, { paypal_env: 'live', status: 'CREATED' });
    seedOrder(db, { paypal_env: 'live', status: 'FAILED' });
    const f = (filter: any) => ids(listOrders(db, ctx, { filter }));
    expect(f('all')).toEqual([paid, created, failed, refunded, disputed, fix].map(r => r.id).sort());
    expect(f('paid')).toEqual([paid, refunded, disputed].map(r => r.id).sort());
    expect(f('created')).toEqual([created.id]);
    expect(f('failed')).toEqual([failed.id]);
    expect(f('refunded')).toEqual([refunded.id]);
    expect(f('disputed')).toEqual([disputed.id]);
    expect(f('corrections')).toEqual([fix.id]);
  });

  it('finds paid orders whose session never printed or downloaded', () => {
    const db = fresh();
    const none = seedOrder(db, { captured_at: '2026-12-02T10:00:00.000Z' });
    const did = seedOrder(db, { captured_at: '2026-12-02T10:00:00.000Z' });
    const recent = seedOrder(db, { captured_at: '2026-12-02T19:45:00.000Z' });
    const unknown = seedOrder(db, { captured_at: '2026-12-02T10:00:00.000Z' });
    for (const [o, s] of [[none, 'S1'], [did, 'S2'], [recent, 'S3']] as const) {
      seedEvent(db, { code: 2102, sessionId: s, ts: o.captured_at!, props: { orderId: o.id } });
    }
    seedEvent(db, { code: 1403, sessionId: 'S2', ts: '2026-12-02T10:05:00.000Z', props: { pages: 1 } });
    expect(ids(listOrders(db, ctx, { filter: 'not_downloaded' }))).toEqual([none.id]);
    const all = listOrders(db, ctx, { filter: 'all' }).items;
    const dl = (id: string) => all.find(i => i.id === id)!.downloaded;
    expect([dl(none.id), dl(did.id), dl(unknown.id)]).toEqual([false, true, null]);
  });

  it('searches by id, capture id and email exactly, never by pattern', () => {
    const db = fresh();
    const a = seedOrder(db, { capture: payer });
    seedOrder(db, { capture: { payer: { email_address: 'other@example.com' } } });
    seedOrder(db, { capture: '{not json' as any });
    db.prepare('UPDATE orders SET capture_json = ? WHERE id = (SELECT MAX(id) FROM orders)').run('{broken');
    const s = (search: string) => ids(listOrders(db, ctx, { filter: 'all', search }));
    expect(s(a.id)).toEqual([a.id]);
    expect(s(a.capture_id!)).toEqual([a.id]);
    expect(s('  Jordan@Example.com ')).toEqual([a.id]);
    for (const bad of ['jordan@', '%@example.com', 'j_rdan@example.com', 'ORD%']) expect(s(bad)).toEqual([]);
    expect(s('x'.repeat(201))).toEqual([]);
  });

  it('puts no buyer anywhere in a list item', () => {
    const db = fresh();
    seedOrder(db, { capture: payer });
    const item = listOrders(db, ctx, { filter: 'all' }).items[0];
    expect(Object.keys(item).sort()).toEqual(['at', 'cents', 'downloaded', 'id', 'state', 'stubs']);
    expect(JSON.stringify(item)).not.toContain('jordan');
  });
});

describe('orderDetail', () => {
  it('falls back to payment_source.paypal for the buyer when payer is absent', () => {
    const db = fresh();
    const o = seedOrder(db, { capture: { purchase_units: [], payment_source: { paypal: { email_address: 'wallet@example.com', name: { given_name: 'Sam', surname: 'Roe' } } } } });
    expect(orderDetail(db, ctx, o.id)!.buyer).toEqual({ name: 'Sam Roe', email: 'wallet@example.com' });
  });

  it('shows the buyer of a browser order, none for a webhook order or a correction', () => {
    const db = fresh();
    const browser = seedOrder(db, { qty: 2, unitCents: 799, coupon_code: 'SAVE', discountCents: 100, meta: { templateKey: 'template-simple', termsVersion: 'v1' }, capture: { purchase_units: [], ...payer } });
    const hook = seedOrder(db, { capture: { id: 'CAPX', amount: { value: '8.99' } } });
    const original = seedOrder(db);
    const fix = seedCorrection(db, { corrects_order_id: original.id });
    seedCorrectionCode(db, { code: 'FIX-1', orderId: original.id, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-15T00:00:00.000Z' });
    seedWebhookEvent(db, { id: 'W1', eventType: 'PAYMENT.CAPTURE.REFUNDED', receivedAt: '2026-12-02T19:00:00.000Z', orderId: browser.id, amountCents: 100 });

    const d = orderDetail(db, ctx, browser.id)!;
    expect(d.buyer).toEqual({ name: 'Jordan Lee', email: 'jordan@example.com' });
    expect([d.stubs, d.unitCents, d.discountCents, d.couponCode, d.templateKey, d.termsVersion]).toEqual([2, 799, 100, 'SAVE', 'template-simple', 'v1']);
    expect(d.webhookEvents).toEqual([{ at: '2026-12-02T19:00:00.000Z', eventType: 'PAYMENT.CAPTURE.REFUNDED', outcome: 'recorded', cents: 100 }]);
    expect(d.correctionCommand).toBe(`node scripts/correction-code.js ${browser.id}`);
    expect(orderDetail(db, ctx, hook.id)!.buyer).toBeNull();
    const f = orderDetail(db, ctx, fix.id)!;
    expect(f.buyer).toBeNull();
    expect(f.correctsOrderId).toBe(original.id);
    const o = orderDetail(db, ctx, original.id)!;
    expect(o.correctedByOrderIds).toEqual([fix.id]);
    expect(o.correctionCodes).toEqual([{ code: 'FIX-1', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-15T00:00:00.000Z', usedAt: null }]);
    expect(orderDetail(db, ctx, 'NOPE')).toBeNull();
    expect(orderDetail(db, ctx, seedOrder(db, { paypal_env: 'live' }).id)).toBeNull();
  });

  it('builds the timeline from the order session in time order, or null', () => {
    const db = fresh();
    const o = seedOrder(db);
    const bare = seedOrder(db);
    const ev = (code: number, ts: string, props?: any) => seedEvent(db, { code, sessionId: 'S', ts, props });
    ev(1403, '2026-12-02T18:10:00.000Z', { pages: 2 });
    ev(1101, '2026-12-02T17:00:00.000Z');
    ev(1103, '2026-12-02T17:05:00.000Z', { step: 1, name: 'Company' });
    ev(1302, '2026-12-02T17:50:00.000Z', { orderId: o.id });
    ev(2102, '2026-12-02T18:00:00.000Z', { orderId: o.id });
    ev(1999, '2026-12-02T18:20:00.000Z');
    const t = orderDetail(db, ctx, o.id)!.timeline!;
    expect(t.map(x => x.text)).toEqual(['Started the wizard', 'Finished step: Company', 'Opened PayPal', 'Payment captured', 'Downloaded PDF (2 pages)', 'EVT_1999']);
    expect(orderDetail(db, ctx, bare.id)!.timeline).toBeNull();

    // Two sessions name the order: the one that captured it wins, even when the other is newer.
    const two = seedOrder(db);
    seedEvent(db, { code: 1101, sessionId: 'PAY', ts: '2026-12-02T17:00:00.000Z' });
    seedEvent(db, { code: 2102, sessionId: 'PAY', ts: '2026-12-02T17:10:00.000Z', props: { orderId: two.id } });
    seedEvent(db, { code: 1302, sessionId: 'LATER', ts: '2026-12-02T19:00:00.000Z', props: { orderId: two.id } });
    expect(orderDetail(db, ctx, two.id)!.timeline!.map(x => x.text)).toEqual(['Started the wizard', 'Payment captured']);
    // With no capture event, the PayPal-opened session is used.
    const open = seedOrder(db, { status: 'CREATED' });
    seedEvent(db, { code: 1302, sessionId: 'OPEN', ts: '2026-12-02T19:00:00.000Z', props: { orderId: open.id } });
    expect(orderDetail(db, ctx, open.id)!.timeline!.map(x => x.text)).toEqual(['Opened PayPal']);
  });

  it('shows the PayPal-opened session when the earliest [2102] has no session, and still names no source', () => {
    const db = fresh();
    const o = seedOrder(db);
    seedVisit(db, { sessionId: 'BROWSER', source: 'reddit', device: 'phone' });
    seedEvent(db, { code: 1101, sessionId: 'BROWSER', ts: '2026-12-02T17:00:00.000Z' });
    seedEvent(db, { code: 1302, sessionId: 'BROWSER', ts: '2026-12-02T17:50:00.000Z', props: { orderId: o.id } });
    // The capture was logged without the browser's session header (a webhook-finished order, say).
    seedEvent(db, { code: 2102, sessionId: null, source: 'server', ts: '2026-12-02T18:00:00.000Z', props: { orderId: o.id } });
    const d = orderDetail(db, ctx, o.id)!;
    expect(d.timeline!.map(x => x.text)).toEqual(['Started the wizard', 'Opened PayPal']);
    // The roll-up books this order under "unknown", so the page must not name a source the totals do not.
    expect(d.cameFrom).toBeNull();
    // Neither event names a session: nothing to show.
    const none = seedOrder(db);
    seedEvent(db, { code: 2102, sessionId: null, source: 'server', ts: '2026-12-02T18:00:00.000Z', props: { orderId: none.id } });
    expect(orderDetail(db, ctx, none.id)!.timeline).toBeNull();
  });
});

describe('orderDetail cameFrom', () => {
  it('names the source and device of the order session, nothing about the visitor', () => {
    const db = fresh();
    const o = seedOrder(db);
    seedVisit(db, { sessionId: 'S', visitorId: 'secret-visitor', source: 'campaign:spring', device: 'phone' });
    seedEvent(db, { code: 2102, sessionId: 'S', ts: '2026-12-02T18:00:00.000Z', props: { orderId: o.id } });
    const d = orderDetail(db, ctx, o.id)!;
    expect(d.cameFrom).toEqual({ sourceLabel: 'Campaign: spring', device: 'phone' });
    expect(JSON.stringify(d.cameFrom)).not.toContain('secret-visitor');
  });

  it('follows the same session as the timeline, and is null without a visit row or a session', () => {
    const db = fresh();
    const two = seedOrder(db);
    seedVisit(db, { sessionId: 'PAY', source: 'google', device: 'desktop' });
    seedVisit(db, { sessionId: 'LATER', source: 'reddit', device: 'phone' });
    seedEvent(db, { code: 2102, sessionId: 'PAY', ts: '2026-12-02T17:10:00.000Z', props: { orderId: two.id } });
    seedEvent(db, { code: 1302, sessionId: 'LATER', ts: '2026-12-02T19:00:00.000Z', props: { orderId: two.id } });
    expect(orderDetail(db, ctx, two.id)!.cameFrom).toEqual({ sourceLabel: 'Google search', device: 'desktop' });
    const open = seedOrder(db, { status: 'CREATED' });
    seedVisit(db, { sessionId: 'OPEN', source: 'reddit', device: 'phone' });
    seedEvent(db, { code: 1302, sessionId: 'OPEN', ts: '2026-12-02T19:00:00.000Z', props: { orderId: open.id } });
    expect(orderDetail(db, ctx, open.id)!.cameFrom).toEqual({ sourceLabel: 'Reddit', device: 'phone' });
    const noVisit = seedOrder(db);
    seedEvent(db, { code: 2102, sessionId: 'GONE', ts: '2026-12-02T17:10:00.000Z', props: { orderId: noVisit.id } });
    expect(orderDetail(db, ctx, noVisit.id)!.cameFrom).toBeNull();
    expect(orderDetail(db, ctx, seedOrder(db).id)!.cameFrom).toBeNull();
  });

  it('uses the earliest [2102], as the roll-up does, when a replayed capture logs another under a later session', () => {
    const db = fresh();
    const o = seedOrder(db, { captured_at: '2026-12-02T17:10:00.000Z' });
    seedVisit(db, { sessionId: 'FIRST', source: 'google', device: 'phone' });
    seedVisit(db, { sessionId: 'REPLAY', source: 'reddit', device: 'desktop' });
    seedEvent(db, { code: 2102, sessionId: 'REPLAY', ts: '2026-12-03T09:00:00.000Z', props: { orderId: o.id } });
    seedEvent(db, { code: 2102, sessionId: 'FIRST', ts: '2026-12-02T17:10:00.000Z', props: { orderId: o.id } });
    expect(orderDetail(db, ctx, o.id)!.cameFrom).toEqual({ sourceLabel: 'Google search', device: 'phone' });
  });
});

describe('ordersCsv', () => {
  it('has the header, integer cents, no buyer, and defuses and quotes fields', () => {
    const db = fresh();
    seedOrder(db, { capture: payer, coupon_code: '=cmd,"x"', meta: { templateKey: 'template-simple' } });
    seedOrder(db, { captured_at: '2025-01-01T00:00:00.000Z' });
    seedOrder(db, { paypal_env: 'live' });
    seedCorrection(db);
    seedOrder(db, { coupon_code: '\tTAB' });
    seedOrder(db, { coupon_code: '\rCR' });
    const csv = ordersCsv(db, ctx, '30d');
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('order_id,captured_at,status,stubs,amount_cents,coupon,template,refunded_cents');
    expect(csv).toContain("'\tTAB");
    expect(csv).toContain("\"'\rCR\"");
    expect(lines).toHaveLength(4);
    const first = lines.find(l => l.includes('template-simple'))!;
    expect(first).toMatch(/,2026-12-02T18:00:00.000Z,paid,1,899,/);
    expect(first).toContain(`"'=cmd,""x"""`);
    expect(first).toContain('template-simple');
    expect(csv).not.toContain('jordan');
    expect(ordersCsv(db, ctx, 'all').trim().split('\r\n')).toHaveLength(5);
  });
});

describe('admin order routes', () => {
  afterEach(() => vi.restoreAllMocks());

  function boot() {
    const { service, paypal, db } = makeService();
    const adm = makeAdmin(db, { ctx });
    const app = createApp({ config: testConfig, orders: service, telemetry: makeTelemetry(db).telemetry, webhooks: makeWebhooks(db, paypal), admin: adm.deps });
    return { app, db, adm };
  }
  const login = async (b: ReturnType<typeof boot>) => {
    const res = await request(b.app).post('/api/admin/auth/login').send({ password: b.adm.password, code: b.adm.codeNow() });
    return (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
  };

  it('serves list, detail (audited once), csv, and validates input', async () => {
    const b = boot();
    const o = seedOrder(b.db, { capture: payer });
    const c = await login(b);
    const get = (p: string) => request(b.app).get(`/api/admin/${p}`).set('Cookie', c);
    expect((await request(b.app).get('/api/admin/orders')).status).toBe(401);
    const list = await get('orders');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.headers['cache-control']).toBe('no-store');
    expect((await get('orders?filter=bogus')).body.error.code).toBe('BAD_FILTER');
    expect((await get('orders?cursor=%25%25')).body.error.code).toBe('BAD_CURSOR');
    expect((await get('orders.csv?range=bogus')).body.error.code).toBe('BAD_RANGE');
    const audits = () => (b.db.prepare("SELECT order_id FROM admin_audit WHERE event = 'order_viewed'").all() as any[]);
    expect(audits()).toHaveLength(0);
    const d = await get(`orders/${o.id}`);
    expect(d.body.buyer.email).toBe('jordan@example.com');
    expect(audits()).toEqual([{ order_id: o.id }]);
    expect((await get('orders/NOPE')).body.error.code).toBe('ORDER_NOT_FOUND');
    const csv = await get('orders.csv?range=all');
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toContain('attachment');

    vi.spyOn(b.adm.auth, 'audit').mockImplementation(() => {
      throw new Error('disk');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await get(`orders/${o.id}`)).status).toBe(200);
  });

  it('takes the search from the X-Admin-Search header only, exactly', async () => {
    const b = boot();
    const a = seedOrder(b.db, { capture: payer });
    seedOrder(b.db, { capture: { payer: { email_address: 'other@example.com' } } });
    const c = await login(b);
    const search = (text: string) =>
      request(b.app).get('/api/admin/orders').set('Cookie', c).set('X-Admin-Search', encodeURIComponent(text));
    for (const text of ['jordan@example.com', a.id, a.capture_id!]) {
      const r = await search(text);
      expect(r.status).toBe(200);
      expect(r.body.items.map((i: any) => i.id)).toEqual([a.id]);
    }
    for (const bad of ['jordan@', '%@example.com', 'ORD%']) {
      expect((await search(bad)).body.items).toEqual([]);
    }
    expect((await search('x'.repeat(201))).body.items).toEqual([]);
  });

  it('refuses a q query parameter and a malformed search header with 400 BAD_SEARCH', async () => {
    const b = boot();
    seedOrder(b.db, { capture: payer });
    const c = await login(b);
    const q = await request(b.app).get('/api/admin/orders?q=jordan@example.com').set('Cookie', c);
    expect(q.status).toBe(400);
    expect(q.body.error.code).toBe('BAD_SEARCH');
    expect(JSON.stringify(q.body)).not.toContain('jordan');
    const bad = await request(b.app).get('/api/admin/orders').set('Cookie', c).set('X-Admin-Search', '%E0%A4%A');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('BAD_SEARCH');
  });
});
