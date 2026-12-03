import type Database from 'better-sqlite3';
import type { OrderRow } from '../src/db';

let seq = 0;

export interface SeedOrder extends Partial<OrderRow> {
  qty?: number;
  unitCents?: number;
  discountCents?: number;
  /** Written to client_meta_json (templateKey, termsVersion, attestedAt, ...). */
  meta?: Record<string, unknown> | null;
  /** Written to capture_json. */
  capture?: unknown;
}

/** Insert a full orders row: COMPLETED, sandbox, one stub at 899, captured 2026-12-02T18:00:00Z unless told otherwise. */
export function seedOrder(db: Database.Database, partial: SeedOrder = {}): OrderRow {
  const { qty = 1, unitCents = 899, discountCents = 0, meta, capture, ...cols } = partial;
  const subtotal = qty * unitCents;
  const quote = {
    currency: 'USD',
    lines: [{ type: 'paystub', description: `${qty} pay stubs`, qty, unitCents, subtotalCents: subtotal }],
    discounts: [],
    subtotalCents: subtotal,
    discountCents,
    totalCents: subtotal - discountCents,
  };
  const status = cols.status ?? 'COMPLETED';
  const completed = status === 'COMPLETED';
  const at = cols.captured_at ?? (completed ? '2026-12-02T18:00:00.000Z' : null);
  const row: OrderRow = {
    id: `ORD${++seq}`,
    status,
    paypal_env: 'sandbox',
    currency: 'USD',
    total_cents: subtotal - discountCents,
    quote_json: JSON.stringify(quote),
    coupon_code: null,
    client_meta_json: meta ? JSON.stringify(meta) : null,
    capture_id: completed ? `CAP${seq}` : null,
    captured_cents: completed ? subtotal - discountCents : null,
    capture_json: capture === undefined ? null : JSON.stringify(capture),
    failure_reason: null,
    created_at: at ?? '2026-12-02T17:00:00.000Z',
    captured_at: at,
    updated_at: at ?? '2026-12-02T17:00:00.000Z',
    content_fp: null,
    corrects_order_id: null,
    refunded_cents: null,
    refunded_at: null,
    reversed_at: null,
    disputed_at: null,
    ...cols,
  };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO orders (${names.join(', ')}) VALUES (${names.map(n => '@' + n).join(', ')})`).run(row);
  return row;
}

/** A free corrected order: paypal_env 'none', no capture, the FIX code in coupon_code. */
export function seedCorrection(db: Database.Database, partial: SeedOrder = {}): OrderRow {
  return seedOrder(db, {
    paypal_env: 'none',
    total_cents: 0,
    captured_cents: 0,
    capture_id: null,
    coupon_code: 'FIX-ABC',
    corrects_order_id: 'ORIGINAL',
    ...partial,
  });
}

export function seedEvent(
  db: Database.Database,
  e: { code: number; sessionId?: string | null; visitorId?: string | null; ts: string; props?: Record<string, unknown>; userAgent?: string | null; source?: 'client' | 'server'; level?: 'info' | 'warn' | 'error' },
): void {
  db.prepare(
    `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, props_json, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(e.ts, e.ts, e.source ?? 'client', e.visitorId ?? null, e.sessionId ?? null, e.code, `EVT_${e.code}`, e.level ?? 'info', e.props ? JSON.stringify(e.props) : null, e.userAgent ?? null);
}

export function seedCorrectionCode(
  db: Database.Database,
  c: { code: string; orderId?: string; createdAt: string; expiresAt: string; usedAt?: string | null },
): void {
  db.prepare(
    'INSERT INTO correction_codes (code, order_id, max_qty, created_at, expires_at, used_at) VALUES (?, ?, 1, ?, ?, ?)',
  ).run(c.code, c.orderId ?? 'ORIGINAL', c.createdAt, c.expiresAt, c.usedAt ?? null);
}

export function seedWebhookEvent(
  db: Database.Database,
  e: { id: string; eventType: string; receivedAt: string; outcome?: string; orderId?: string | null; amountCents?: number | null },
): void {
  db.prepare(
    'INSERT INTO paypal_webhook_events (id, event_type, received_at, outcome, order_id, capture_id, amount_cents) VALUES (?, ?, ?, ?, ?, NULL, ?)',
  ).run(e.id, e.eventType, e.receivedAt, e.outcome ?? 'recorded', e.orderId ?? null, e.amountCents ?? null);
}

/** A telemetry_visits row: a desktop, direct, non-bot visit on 2026-12-02 unless told otherwise. */
export function seedVisit(
  db: Database.Database,
  v: { sessionId: string; visitorId?: string; startedAt?: string; localDay?: string; referrerHost?: string | null; source?: string; landingPath?: string | null; device?: string; isBot?: boolean },
): void {
  db.prepare(
    `INSERT INTO telemetry_visits (session_id, visitor_id, started_at, local_day, referrer_host, source, utm_source, utm_medium, utm_campaign, landing_path, device, is_bot)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
  ).run(
    v.sessionId,
    v.visitorId ?? `v_${v.sessionId}`,
    v.startedAt ?? '2026-12-02T18:00:00.000Z',
    v.localDay ?? '2026-12-02',
    v.referrerHost ?? null,
    v.source ?? 'direct',
    v.landingPath === undefined ? '/' : v.landingPath,
    v.device ?? 'desktop',
    v.isBot ? 1 : 0,
  );
}
