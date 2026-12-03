import type Database from 'better-sqlite3';
import type { OrderRow } from '../../db';
import type { AdminCtx } from '../../routes/admin';
import { capturedOf, factsOf, isPaid, stateOf } from '../order-facts';
import { DEVICES, firstPaymentSessions } from '../rollup';
import { rangeBounds, type RangeKey } from '../time';
import { sourceLabel, type Device } from '../visit-classify';
import type { OrderDetailResponse, OrderFilter, OrderListItem, OrdersListResponse, TimelineItem } from '../types';

export type { OrderFilter };

const PAGE = 50;
const SEARCH_MAX = 200;
const TIMELINE_MAX = 500;
const HOUR_MS = 3600000;

export class BadCursorError extends Error {}

const PHRASES: Record<number, string | ((p: any) => string)> = {
  1101: 'Started the wizard',
  1102: p => (typeof p?.name === 'string' ? `Viewed step: ${p.name}` : 'Viewed a step'),
  1103: p => (typeof p?.name === 'string' ? `Finished step: ${p.name}` : 'Finished a step'),
  1104: 'Went back a step',
  1201: 'Picked a template',
  1202: 'Confirmed the template',
  1301: 'Ticked the agreement',
  1302: 'Opened PayPal',
  1303: 'Started the payment',
  1304: 'Browser saw the payment succeed',
  1305: 'Payment failed',
  1306: 'Cancelled the payment',
  1309: 'Applied a coupon',
  1310: 'A coupon was rejected',
  1401: 'Clicked Print',
  1402: 'Clicked Download PDF',
  1403: p => (typeof p?.pages === 'number' ? `Downloaded PDF (${p.pages} pages)` : 'Downloaded PDF'),
  1404: 'PDF download failed',
  2102: 'Payment captured',
};

function textOf(code: number, name: string, props: string | null): string {
  const phrase = PHRASES[code];
  if (phrase === undefined) return name;
  if (typeof phrase === 'string') return phrase;
  let parsed: any = null;
  try {
    parsed = props ? JSON.parse(props) : null;
  } catch {
    /* a bad props blob only costs the detail in the phrase */
  }
  return phrase(parsed);
}

/** Orders this environment shows: its own, plus free corrections. The other environment's rows stay hidden. */
const VISIBLE = "o.paypal_env IN (@env, 'none')";

const FILTER_SQL: Record<OrderFilter, string> = {
  all: '1',
  paid: "o.status = 'COMPLETED' AND o.paypal_env = @env AND o.corrects_order_id IS NULL",
  created: "o.status = 'CREATED' AND o.paypal_env = @env AND o.corrects_order_id IS NULL",
  failed: "o.status = 'FAILED' AND o.paypal_env = @env AND o.corrects_order_id IS NULL",
  refunded: 'o.paypal_env = @env AND (o.refunded_at IS NOT NULL OR o.reversed_at IS NOT NULL)',
  disputed: 'o.paypal_env = @env AND o.disputed_at IS NOT NULL',
  corrections: "(o.paypal_env = 'none' OR o.corrects_order_id IS NOT NULL)",
  not_downloaded: `o.status = 'COMPLETED' AND o.paypal_env = @env AND o.corrects_order_id IS NULL
    AND o.captured_at < @hourAgo
    AND EXISTS (SELECT 1 FROM telemetry_events s
                 WHERE s.code = 2102 AND s.session_id IS NOT NULL AND json_extract(s.props_json, '$.orderId') = o.id)
    AND NOT EXISTS (SELECT 1 FROM telemetry_events s
                      JOIN telemetry_events t ON t.session_id = s.session_id AND t.code IN (1401, 1403)
                     WHERE s.code = 2102 AND json_extract(s.props_json, '$.orderId') = o.id)`,
};

/** json_extract on a malformed capture would throw; CASE keeps it from being evaluated then. */
const emailAt = (path: string) => `CASE WHEN json_valid(o.capture_json) THEN lower(json_extract(o.capture_json, '${path}')) END`;

const encodeCursor = (createdAt: string, id: string) => Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') return { createdAt: v[0], id: v[1] };
  } catch {
    /* falls through */
  }
  throw new BadCursorError('Bad cursor');
}

/** Whether each order's payment session printed or downloaded, in two queries for the whole page. */
function downloadedFor(db: Database.Database, ids: string[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (ids.length === 0) return out;
  const marks = ids.map(() => '?').join(',');
  const sessions = db
    .prepare(
      `SELECT json_extract(props_json, '$.orderId') AS oid, session_id AS sid FROM telemetry_events
        WHERE code = 2102 AND session_id IS NOT NULL AND json_extract(props_json, '$.orderId') IN (${marks})`,
    )
    .all(...ids) as { oid: string; sid: string }[];
  if (sessions.length === 0) return out;
  const sids = [...new Set(sessions.map(s => s.sid))];
  const printed = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT session_id AS sid FROM telemetry_events
            WHERE code IN (1401, 1403) AND session_id IN (${sids.map(() => '?').join(',')})`,
        )
        .all(...sids) as { sid: string }[]
    ).map(r => r.sid),
  );
  for (const s of sessions) out.set(s.oid, out.get(s.oid) === true || printed.has(s.sid));
  return out;
}

/** Paid orders captured since `since` (and over an hour ago) whose payment session never printed or downloaded. */
export function notDownloadedSince(db: Database.Database, ctx: AdminCtx, since: string): OrderRow[] {
  return db
    .prepare(`SELECT o.* FROM orders o WHERE ${VISIBLE} AND (${FILTER_SQL.not_downloaded}) AND o.captured_at >= @since ORDER BY o.captured_at DESC`)
    .all({ env: ctx.paypalEnv, hourAgo: new Date(ctx.now().getTime() - HOUR_MS).toISOString(), since }) as OrderRow[];
}

export function listOrders(
  db: Database.Database,
  ctx: AdminCtx,
  /** `completedOnly` leaves out checkouts that were opened and never finished (CREATED, FAILED); the Overview's latest orders use it. */
  q: { filter: OrderFilter; search?: string; cursor?: string; completedOnly?: boolean },
): OrdersListResponse {
  const search = q.search?.trim() ?? '';
  if (search.length > SEARCH_MAX) return { items: [], nextCursor: null };

  const params: Record<string, string | number> = { env: ctx.paypalEnv, limit: PAGE + 1 };
  const where = [VISIBLE, `(${FILTER_SQL[q.filter]})`];
  if (q.completedOnly) where.push("o.status = 'COMPLETED'");
  if (q.filter === 'not_downloaded') params.hourAgo = new Date(ctx.now().getTime() - HOUR_MS).toISOString();
  if (search !== '') {
    params.q = search;
    where.push(
      search.includes('@')
        ? `(${emailAt('$.payer.email_address')} = lower(@q) OR ${emailAt('$.payment_source.paypal.email_address')} = lower(@q))`
        : '(o.id = @q OR o.capture_id = @q)',
    );
  }
  if (q.cursor !== undefined) {
    const c = decodeCursor(q.cursor);
    params.cAt = c.createdAt;
    params.cId = c.id;
    where.push('(o.created_at < @cAt OR (o.created_at = @cAt AND o.id < @cId))');
  }

  const rows = db
    .prepare(`SELECT o.* FROM orders o WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC, o.id DESC LIMIT @limit`)
    .all(params) as OrderRow[];
  const page = rows.slice(0, PAGE);
  const downloads = downloadedFor(db, page.map(r => r.id));

  const items: OrderListItem[] = page.map(r => ({
    id: r.id,
    at: r.captured_at ?? r.created_at,
    stubs: factsOf(r).qty,
    cents: capturedOf(r),
    state: stateOf(r),
    downloaded: downloads.get(r.id) ?? null,
  }));
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > PAGE && last ? encodeCursor(last.created_at, last.id) : null };
}

/**
 * The sessions an order's page reads from. `attributed` is the session of the order's earliest [2102] (by ts, then id), the
 * same session the roll-up books the order's revenue under (a replayed capture logs a later [2102], possibly under another
 * session); with no [2102] at all (an order never captured) it is the latest PayPal-opened [1302] session. `timeline` is
 * the same, except that when the earliest [2102] carries no session (a capture logged without the browser's session, such
 * as one a webhook finished) it falls back to that [1302] session, so the page still shows what the buyer did. "Came from"
 * reads `attributed` only: the roll-up books such an order under `unknown`, and the page must not name a source the totals
 * do not.
 */
function sessionsOfOrder(db: Database.Database, id: string): { attributed: string | null; timeline: string | null } {
  const opened = (): string | null =>
    (
      db
        .prepare(
          `SELECT session_id AS sid FROM telemetry_events
            WHERE code = 1302 AND session_id IS NOT NULL AND json_extract(props_json, '$.orderId') = ?
            ORDER BY ts DESC, id DESC LIMIT 1`,
        )
        .get(id) as { sid: string } | undefined
    )?.sid ?? null;
  const paid = firstPaymentSessions(db, [id]);
  if (!paid.has(id)) {
    const session = opened();
    return { attributed: session, timeline: session };
  }
  const attributed = paid.get(id) ?? null;
  return { attributed, timeline: attributed ?? opened() };
}

function timelineFor(db: Database.Database, session: string | null): TimelineItem[] | null {
  if (session === null) return null;
  const events = db
    .prepare('SELECT ts, code, name, props_json FROM telemetry_events WHERE session_id = ? ORDER BY ts, id LIMIT ?')
    .all(session, TIMELINE_MAX) as { ts: string; code: number; name: string; props_json: string | null }[];
  return events.length === 0 ? null : events.map(e => ({ at: e.ts, code: e.code, text: textOf(e.code, e.name, e.props_json) }));
}

/** Source and device of the session's visit; null without a visit row. Never the visitor's identity. */
function cameFromOf(db: Database.Database, session: string | null): OrderDetailResponse['cameFrom'] {
  if (session === null) return null;
  const v = db.prepare('SELECT source, device FROM telemetry_visits WHERE session_id = ?').get(session) as { source: string; device: string } | undefined;
  return v ? { sourceLabel: sourceLabel(v.source), device: DEVICES.includes(v.device) ? (v.device as Device) : 'unknown' } : null;
}

export function orderDetail(db: Database.Database, ctx: AdminCtx, id: string): OrderDetailResponse | null {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined;
  if (!row || (row.paypal_env !== ctx.paypalEnv && row.paypal_env !== 'none')) return null;
  const facts = factsOf(row);
  const sessions = sessionsOfOrder(db, id);

  const corrected = db.prepare('SELECT id FROM orders WHERE corrects_order_id = ? ORDER BY created_at, id').all(id) as { id: string }[];
  const codes = db
    .prepare('SELECT code, created_at, expires_at, used_at FROM correction_codes WHERE order_id = ? ORDER BY created_at, code')
    .all(id) as { code: string; created_at: string; expires_at: string; used_at: string | null }[];
  const hooks = db
    .prepare('SELECT received_at, event_type, outcome, amount_cents FROM paypal_webhook_events WHERE order_id = ? ORDER BY received_at, id')
    .all(id) as { received_at: string; event_type: string; outcome: string; amount_cents: number | null }[];

  return {
    id: row.id,
    state: stateOf(row),
    env: row.paypal_env,
    createdAt: row.created_at,
    capturedAt: row.captured_at,
    cents: capturedOf(row),
    stubs: facts.qty,
    unitCents: facts.unitCents,
    couponCode: row.coupon_code,
    discountCents: facts.discountCents,
    buyer: facts.buyer,
    captureId: row.capture_id,
    templateKey: facts.templateKey,
    termsVersion: facts.termsVersion,
    attestedAt: facts.attestedAt,
    refundedCents: row.refunded_cents,
    refundedAt: row.refunded_at,
    reversedAt: row.reversed_at,
    disputedAt: row.disputed_at,
    correctsOrderId: row.corrects_order_id,
    correctedByOrderIds: corrected.map(c => c.id),
    correctionCodes: codes.map(c => ({ code: c.code, createdAt: c.created_at, expiresAt: c.expires_at, usedAt: c.used_at })),
    timeline: timelineFor(db, sessions.timeline),
    cameFrom: cameFromOf(db, sessions.attributed),
    webhookEvents: hooks.map(h => ({ at: h.received_at, eventType: h.event_type, outcome: h.outcome, cents: h.amount_cents })),
    correctionCommand: `node scripts/correction-code.js ${row.id}`,
  };
}

/** One CSV field: quoted when it holds a comma, quote or newline; a leading formula character is defused for spreadsheets. */
function field(v: string | number | null): string {
  if (v === null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function ordersCsv(db: Database.Database, ctx: AdminCtx, range: RangeKey): string {
  const b = rangeBounds(range, ctx.now(), ctx.tz);
  const rows = db
    .prepare(
      `SELECT * FROM orders WHERE status = 'COMPLETED' AND paypal_env = @env AND corrects_order_id IS NULL
          AND captured_at IS NOT NULL AND (@from IS NULL OR captured_at >= @from) AND captured_at < @to
        ORDER BY captured_at, id`,
    )
    .all({ env: ctx.paypalEnv, from: b.from, to: b.to }) as OrderRow[];
  const lines = ['order_id,captured_at,status,stubs,amount_cents,coupon,template,refunded_cents'];
  for (const r of rows) {
    if (!isPaid(r, ctx.paypalEnv)) continue;
    const f = factsOf(r);
    lines.push([r.id, r.captured_at, stateOf(r), f.qty, capturedOf(r), r.coupon_code, f.templateKey, r.refunded_cents].map(field).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
