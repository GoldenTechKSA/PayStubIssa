import type Database from 'better-sqlite3';
import type { OrderRow } from '../../db';
import type { AdminCtx } from '../../routes/admin';
import type { PriceTier } from '../../services/pricing';
import { capturedOf, factsOf, isCorrectionRow, isPaid, type OrderFacts } from '../order-facts';
import { localDay, rangeBounds, threeFullMonthsBefore, type RangeBounds, type RangeKey } from '../time';
import type { DayPoint, NamedCount, SalesResponse } from '../types';

const DAY_MS = 86400000;
const MIN_ORDERS_FOR_RATE = 20;
const CONFIRMED_MAX_RANGES: RangeKey[] = ['today', '7d', '30d', '90d'];

interface Paid {
  row: OrderRow;
  facts: OrderFacts;
  cents: number;
  day: string; // local capture day
}

const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayString = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** `at` in [from, to): `from` null means no lower bound. */
const within = (at: string | null, from: string | null, to: string): boolean =>
  at !== null && (from === null || at >= from) && at < to;

function loadOrders(db: Database.Database, since: string | null): OrderRow[] {
  if (since === null) return db.prepare("SELECT * FROM orders WHERE status = 'COMPLETED'").all() as OrderRow[];
  return db
    .prepare(
      `SELECT * FROM orders WHERE status = 'COMPLETED'
         AND (captured_at >= @since OR refunded_at >= @since OR reversed_at >= @since OR disputed_at >= @since)`,
    )
    .all({ since }) as OrderRow[];
}

function paidIn(orders: OrderRow[], ctx: AdminCtx, from: string | null, to: string): Paid[] {
  return orders
    .filter(r => isPaid(r, ctx.paypalEnv) && within(r.captured_at, from, to))
    .map(row => ({ row, facts: factsOf(row), cents: capturedOf(row), day: localDay(row.captured_at!, ctx.tz) }));
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function tierLabel(tiers: PriceTier[], i: number): string {
  const lo = tiers[i].minQty;
  if (i + 1 >= tiers.length) return `${lo}+ stubs`;
  const hi = tiers[i + 1].minQty - 1;
  return hi === lo ? `${lo} stub${lo === 1 ? '' : 's'}` : `${lo}–${hi} stubs`;
}

function byTier(paid: Paid[], tiers: PriceTier[]): NamedCount[] {
  const out: NamedCount[] = tiers.map((t, i) => ({ key: String(t.minQty), label: tierLabel(tiers, i), orders: 0, cents: 0 }));
  for (const p of paid) {
    const qty = p.facts.qty;
    if (qty === null) continue;
    let at = -1;
    tiers.forEach((t, i) => {
      if (qty >= t.minQty) at = i;
    });
    if (at < 0) continue;
    out[at].orders += 1;
    out[at].cents += p.cents;
  }
  return out;
}

function byCoupon(paid: Paid[]): SalesResponse['coupons'] {
  const map = new Map<string, SalesResponse['coupons'][number]>();
  for (const p of paid) {
    const code = p.row.coupon_code;
    if (!code) continue;
    const entry = map.get(code) ?? { key: code, label: code, orders: 0, cents: 0, discountCents: 0 };
    entry.orders += 1;
    entry.cents += p.cents;
    entry.discountCents += p.facts.discountCents;
    map.set(code, entry);
  }
  return [...map.values()].sort((a, b) => b.orders - a.orders || a.key.localeCompare(b.key));
}

/** Local days of the range; for 'all', from the first sale to today. */
function daysOf(bounds: RangeBounds, paid: Paid[], today: string): string[] {
  if (bounds.from !== null) return bounds.days;
  if (paid.length === 0) return [];
  const first = paid.reduce((m, p) => (p.day < m ? p.day : m), today);
  const out: string[] = [];
  for (let ms = dayMs(first); ms <= dayMs(today); ms += DAY_MS) out.push(dayString(ms));
  return out;
}

function revenueByDay(days: string[], paid: Paid[], prev: Paid[], prevFrom: string | null, ctx: AdminCtx): DayPoint[] {
  const cur = new Map<string, number>();
  for (const p of paid) cur.set(p.day, (cur.get(p.day) ?? 0) + p.cents);
  // The previous period is laid alongside by day offset from its own start.
  const before = new Array<number>(days.length).fill(0);
  if (prevFrom !== null) {
    const start = dayMs(localDay(prevFrom, ctx.tz));
    for (const p of prev) {
      const i = Math.round((dayMs(p.day) - start) / DAY_MS);
      if (i >= 0 && i < before.length) before[i] += p.cents;
    }
  }
  return days.map((day, i) => ({ day, value: cur.get(day) ?? 0, previous: prevFrom === null ? null : before[i] }));
}

function weekdays(paid: Paid[]): SalesResponse['weekdays'] {
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (const p of paid) counts[(new Date(`${p.day}T00:00:00Z`).getUTCDay() + 6) % 7] += 1;
  return counts.map((orders, day) => ({ day: day as 0 | 1 | 2 | 3 | 4 | 5 | 6, orders }));
}

function templates(db: Database.Database, paid: Paid[], bounds: RangeBounds, range: RangeKey, tz: string): SalesResponse['templates'] {
  const rows = new Map<string | null, { paid: number; confirmed: number | null }>();
  const row = (k: string | null) => {
    let r = rows.get(k);
    if (!r) rows.set(k, (r = { paid: 0, confirmed: 0 }));
    return r;
  };
  for (const p of paid) row(p.facts.templateKey).paid += 1;
  if (CONFIRMED_MAX_RANGES.includes(range)) {
    const found = db
      .prepare(
        `SELECT json_extract(props_json, '$.templateKey') AS k, COUNT(DISTINCT session_id) AS n
           FROM telemetry_events
          WHERE code = 1202 AND session_id IS NOT NULL AND ts >= @from AND ts < @to
            AND json_extract(props_json, '$.templateKey') IS NOT NULL
          GROUP BY k`,
      )
      .all({ from: bounds.from, to: bounds.to }) as { k: string; n: number }[];
    for (const f of found) row(f.k).confirmed = f.n;
  } else {
    // 12m and all: the raw events are gone, so the permanent daily totals answer (one session is counted once per local day it confirmed on).
    const found = db
      .prepare(
        `SELECT dim AS k, SUM(value) AS n FROM daily_stats
          WHERE metric = 'template_confirmed' AND day LIKE '____-__-__' AND (@fromDay IS NULL OR day >= @fromDay) AND day < @toDay
          GROUP BY dim`,
      )
      .all({ fromDay: bounds.from === null ? null : localDay(bounds.from, tz), toDay: localDay(bounds.to, tz) }) as { k: string; n: number }[];
    for (const f of found) row(f.k).confirmed = f.n;
  }
  return [...rows.entries()]
    .map(([templateKey, r]) => ({ templateKey, ...r }))
    .sort((a, b) => b.paid - a.paid || (b.confirmed ?? 0) - (a.confirmed ?? 0) || String(a.templateKey).localeCompare(String(b.templateKey)));
}

function correctionCodes(db: Database.Database, bounds: RangeBounds, nowIso: string): SalesResponse['correctionCodes'] {
  const count = (sql: string, params: object) => (db.prepare(sql).get(params) as { n: number }).n;
  const p = { from: bounds.from, to: bounds.to, now: nowIso };
  const lo = (col: string) => `(@from IS NULL OR ${col} >= @from)`;
  return {
    issued: count(`SELECT COUNT(*) AS n FROM correction_codes WHERE ${lo('created_at')} AND created_at < @to`, p),
    used: count(`SELECT COUNT(*) AS n FROM correction_codes WHERE ${lo('used_at')} AND used_at < @to`, p),
    expired: count(
      `SELECT COUNT(*) AS n FROM correction_codes
        WHERE used_at IS NULL AND ${lo('expires_at')} AND expires_at < @to AND expires_at < @now`,
      p,
    ),
  };
}

/** The Sales page's dispute figures for the three full months before now (the window does not depend on the range). */
/** The paid orders disputed or reversed inside the three full months before this one: the dispute rate's numerator. */
function flaggedInWindow(orders: OrderRow[], ctx: AdminCtx): OrderRow[] {
  const win = threeFullMonthsBefore(ctx.now(), ctx.tz);
  return orders.filter(r => isPaid(r, ctx.paypalEnv) && (within(r.disputed_at, win.from, win.to) || within(r.reversed_at, win.from, win.to)));
}

/** The dispute rate of the three full months before this one, and how many orders it rests on (the attention rule needs both). */
export function disputeWindow(db: Database.Database, ctx: AdminCtx): { rate: number | null; flaggedOrders: number } {
  const now = ctx.now();
  const orders = loadOrders(db, threeFullMonthsBefore(now, ctx.tz).from);
  return { rate: disputeSection(orders, ctx, rangeBounds('today', now, ctx.tz), null).rate, flaggedOrders: flaggedInWindow(orders, ctx).length };
}

function disputeSection(orders: OrderRow[], ctx: AdminCtx, bounds: RangeBounds, refundRate: number | null): SalesResponse['dispute'] {
  const win = threeFullMonthsBefore(ctx.now(), ctx.tz);
  const sold = paidIn(orders, ctx, win.from, win.to);
  const flagged = flaggedInWindow(orders, ctx);
  const soldCents = sum(sold.map(p => p.cents));
  const disputedCents = sum(flagged.map(capturedOf));
  const paidOrders = orders.filter(r => isPaid(r, ctx.paypalEnv));
  const count = (col: 'disputed_at' | 'reversed_at' | 'refunded_at') =>
    paidOrders.filter(r => within(r[col], bounds.from, bounds.to)).length;
  return {
    windowFrom: win.from,
    windowTo: win.to,
    disputedCents,
    soldCents,
    rate: soldCents > 0 ? disputedCents / soldCents : null,
    thresholdRate: 0.015,
    disputes: count('disputed_at'),
    reversals: count('reversed_at'),
    refunds: count('refunded_at'),
    refundRate,
  };
}

export function salesSummary(db: Database.Database, ctx: AdminCtx, range: RangeKey): SalesResponse {
  const now = ctx.now();
  const bounds = rangeBounds(range, now, ctx.tz);
  const win = threeFullMonthsBefore(now, ctx.tz);
  const since = bounds.from === null ? null : [bounds.prevFrom ?? bounds.from, win.from].sort()[0];
  const orders = loadOrders(db, since);

  const paid = paidIn(orders, ctx, bounds.from, bounds.to);
  const prev = bounds.prevFrom === null || bounds.prevTo === null ? null : paidIn(orders, ctx, bounds.prevFrom, bounds.prevTo);

  // Money taken back, dated by the refund or reversal itself. One order never gives back more
  // than it took: a reversal counts what an earlier refund left, a later refund counts nothing.
  let refundedCents = 0;
  let refundedOrders = 0;
  for (const r of orders) {
    if (!isPaid(r, ctx.paypalEnv)) continue;
    const captured = capturedOf(r);
    const reversedFirst = r.reversed_at !== null && (r.refunded_at === null || r.refunded_at > r.reversed_at);
    const refund = r.refunded_at !== null && !reversedFirst ? Math.min(r.refunded_cents ?? 0, captured) : 0;
    const reversal = r.reversed_at !== null ? captured - refund : 0;
    const refundIn = r.refunded_at !== null && within(r.refunded_at, bounds.from, bounds.to);
    const reversalIn = within(r.reversed_at, bounds.from, bounds.to);
    if (refundIn) refundedCents += refund;
    if (reversalIn) refundedCents += reversal;
    if (refundIn || reversalIn) refundedOrders += 1;
  }

  const gross = sum(paid.map(p => p.cents));
  const withQty = paid.filter(p => p.facts.qty !== null);
  const stubs = sum(withQty.map(p => p.facts.qty as number));
  const fees = paid.map(p => p.facts.feeCents);
  const couponOrders = paid.filter(p => p.row.coupon_code);

  return {
    range,
    grossCents: { value: gross, previous: prev ? sum(prev.map(p => p.cents)) : null },
    refundedCents,
    refundedOrders,
    netCents: gross - refundedCents,
    feesCents: paid.length > 0 && fees.every(f => f !== null) ? sum(fees as number[]) : null,
    paidOrders: { value: paid.length, previous: prev ? prev.length : null },
    corrections: orders.filter(r => isCorrectionRow(r) && within(r.captured_at, bounds.from, bounds.to)).length,
    stubs,
    stubsPerOrder: withQty.length > 0 ? stubs / withQty.length : null,
    couponDiscountCents: sum(couponOrders.map(p => p.facts.discountCents)),
    couponOrders: couponOrders.length,
    revenueByDay: revenueByDay(daysOf(bounds, paid, localDay(now.toISOString(), ctx.tz)), paid, prev ?? [], bounds.prevFrom, ctx),
    tiers: byTier(paid, ctx.tiers),
    coupons: byCoupon(paid),
    correctionCodes: correctionCodes(db, bounds, now.toISOString()),
    weekdays: weekdays(paid),
    templates: templates(db, paid, bounds, range, ctx.tz),
    dispute: disputeSection(orders, ctx, bounds, paid.length >= MIN_ORDERS_FOR_RATE ? refundedOrders / paid.length : null),
  };
}
