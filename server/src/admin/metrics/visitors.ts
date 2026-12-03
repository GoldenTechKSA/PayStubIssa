import type Database from 'better-sqlite3';
import type { AdminCtx } from '../../routes/admin';
import { fitsRawLimit, RAW_EVENT_LIMIT, RangeTooLargeError, routeOf, windowData, type Counter, type EventRow } from '../rollup';
import { addDays, dayClock, localDay, rangeBounds, type RangeKey } from '../time';
import type { Delta, SourceRow, VisitorsResponse } from '../types';
import { sourceLabel, type Device } from '../visit-classify';

export interface VisitFilter {
  device?: Device;
  source?: string;
}

/** The source filter is a referrer host or campaign tag: a fixed alphabet, so it may ride in a URL. 64 characters, as sources are stored. */
export const SOURCE_FILTER_RE = /^[a-z0-9:._-]{1,64}$/;
export const DEVICE_FILTERS: readonly Device[] = ['phone', 'tablet', 'desktop', 'unknown'];

/** Ranges that read the permanent daily totals instead of raw events (raw events are kept 90 days). */
export const ROLLUP_RANGES: readonly RangeKey[] = ['12m', 'all'];
const DAY_RE = "day LIKE '____-__-__'";
const MONTH_RE = "day LIKE '____-__'";

const sum = (xs: Iterable<number>) => {
  let n = 0;
  for (const x of xs) n += x;
  return n;
};
const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** The sources, most sessions first, from the by-source counters (the union of their keys). */
export function sourceRows(c: { sessions: Counter; started: Counter; orders: Counter; revenue: Counter }): SourceRow[] {
  const keys = new Set([...c.sessions.keys(), ...c.started.keys(), ...c.orders.keys(), ...c.revenue.keys()]);
  return [...keys]
    .map(source => ({
      source,
      label: sourceLabel(source),
      sessions: c.sessions.get(source) ?? 0,
      started: c.started.get(source) ?? 0,
      buyers: c.orders.get(source) ?? 0,
      revenueCents: c.revenue.get(source) ?? 0,
    }))
    .sort((a, b) => b.sessions - a.sessions || b.buyers - a.buyers || (a.source < b.source ? -1 : 1));
}

const split = (rows: SourceRow[]) => ({
  sources: rows.filter(r => !r.source.startsWith('campaign:')),
  campaigns: rows.filter(r => r.source.startsWith('campaign:')),
});

function devicesOf(sessions: Counter, orders: Counter): VisitorsResponse['devices'] {
  return DEVICE_FILTERS.map(device => ({ device, sessions: sessions.get(device) ?? 0, buyers: orders.get(device) ?? 0 })).filter(d => d.sessions > 0 || d.buyers > 0);
}

function pagesOf(views: Counter, landings: Counter, exits: Counter | null): VisitorsResponse['pages'] {
  const paths = new Set([...views.keys(), ...landings.keys(), ...(exits?.keys() ?? [])]);
  return [...paths]
    .map(path => ({ path, views: views.get(path) ?? 0, landings: landings.get(path) ?? 0, exits: exits === null ? null : exits.get(path) ?? 0 }))
    .sort((a, b) => b.views - a.views || b.landings - a.landings || (a.path < b.path ? -1 : 1));
}

/** The first local day with a visit row, when it lies inside the days shown and the range starts before it. */
function untrackedBefore(db: Database.Database, firstDay: string | null, lastDay: string): string | null {
  const first = (db.prepare('SELECT MIN(local_day) AS d FROM telemetry_visits').get() as { d: string | null }).d;
  if (first === null || firstDay === null) return null;
  return first > firstDay && first <= lastDay ? first : null;
}

const nextMonthOf = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

/**
 * Totals path: the visit rows are deleted at retention, so the first tracked day is read from the permanent totals
 * instead: the earliest day with a by-source row that is not `unknown` (before visit rows existed every session was `unknown`),
 * reported when totals exist for an earlier day.
 */
function trackedFromTotals(db: Database.Database, firstDay: string | null, lastDay: string): string | null {
  if (firstDay === null) return null;
  const first = (
    db.prepare(`SELECT MIN(day) AS d FROM daily_stats WHERE metric = 'sessions_by_source' AND dim != 'unknown' AND ${DAY_RE}`).get() as { d: string | null }
  ).d;
  if (first === null || first > lastDay) return null;
  // Days before the first day with any totals are a gap, not untracked days: compare with the first day that has data.
  const data = (db.prepare(`SELECT MIN(day) AS d FROM daily_stats WHERE metric = 'sessions' AND ${DAY_RE} AND day >= ?`).get(firstDay) as { d: string | null }).d;
  return data !== null && first > data ? first : null;
}

export interface RawWindow {
  from: string;
  to: string;
  /** Local days covered, oldest first. */
  days: string[];
  prevFrom: string | null;
  prevTo: string | null;
}

/**
 * Visitors from raw events (ranges up to 90 days): the same definitions as the roll-up (`windowData`), so
 * a figure does not move when the range switches to the totals. One intended difference: the totals
 * fold a source that fewer than 3 distinct visitors came from that day into `other` and keep the top 50 sources a day, for the
 * privacy of a table kept for good; here every source is shown as it is.
 */
export function visitorsRaw(db: Database.Database, ctx: AdminCtx, range: RangeKey, win: RawWindow, filter: VisitFilter): VisitorsResponse {
  const { tz, paypalEnv } = ctx;
  const limit = ctx.rawEventLimit ?? RAW_EVENT_LIMIT;
  if (!fitsRawLimit(db, win.from, win.to, limit)) throw new RangeTooLargeError();
  const clock = dayClock(win.days, tz);

  // One pass over the window's (robot-free, filtered) client events, in time order. One point per local day: whether a
  // session is a robot, and its source and device, do not depend on the window, so the day's figures are the full
  // window's events bucketed by local day: the same numbers a window per day gives.
  const dayVisitors = new Map<string, Set<string>>();
  const dayStarted = new Map<string, Set<string>>();
  const addTo = (m: Map<string, Set<string>>, day: string, id: string) => {
    let s = m.get(day);
    if (!s) m.set(day, (s = new Set()));
    s.add(id);
  };
  const bounds = new Map<string, { first: number; last: number; n: number }>();
  const lastPage = new Map<string, string>();
  const visitorOf = new Map<string, string>();
  const hours = new Array<number>(24).fill(0);
  const onEvent = (e: EventRow, p: Record<string, unknown>) => {
    if (e.source !== 'client') return;
    if (e.visitor_id || (e.code === 1101 && e.session_id)) {
      const day = clock.dayOf(e.ts);
      if (e.visitor_id) addTo(dayVisitors, day, e.visitor_id);
      if (e.code === 1101 && e.session_id) addTo(dayStarted, day, e.session_id);
    }
    if (e.session_id === null) return;
    const ms = Date.parse(e.ts);
    const b = bounds.get(e.session_id);
    if (b) {
      b.last = ms;
      b.n += 1;
    } else {
      bounds.set(e.session_id, { first: ms, last: ms, n: 1 });
      hours[clock.hourOf(e.ts)] += 1;
    }
    if (e.visitor_id) visitorOf.set(e.session_id, e.visitor_id);
    if (e.code === 1002) lastPage.set(e.session_id, routeOf(p.path));
  };
  const w = windowData(db, paypalEnv, win.from, win.to, filter, { onEvent });
  // The previous period is read only when it, too, is within the limit; otherwise its figure is left out.
  const prev =
    win.prevFrom !== null && win.prevTo !== null && fitsRawLimit(db, win.prevFrom, win.prevTo, limit)
      ? windowData(db, paypalEnv, win.prevFrom, win.prevTo, filter, { newVisitors: false, orders: false })
      : null;

  const byDay = win.days.map(day => ({ day, visitors: dayVisitors.get(day)?.size ?? 0, started: dayStarted.get(day)?.size ?? 0 }));
  const visitors = w.visitors.size;
  const sessions = w.sessions.size;
  const exits: Counter = new Map();
  for (const route of lastPage.values()) exits.set(route, (exits.get(route) ?? 0) + 1);

  const buyerVisitors = new Set<string>();
  for (const sid of w.paidBySession.keys()) {
    const v = visitorOf.get(sid);
    if (v) buyerVisitors.add(v);
  }
  const seenBefore = db.prepare('SELECT 1 FROM telemetry_events WHERE visitor_id = ? AND ts < ? LIMIT 1');
  let returningBuyers = 0;
  for (const v of buyerVisitors) if (seenBefore.get(v, win.from)) returningBuyers += 1;

  const rows = sourceRows({ sessions: w.sessionsBySource, started: w.startedBySource, orders: w.ordersBySource, revenue: w.revenueBySource });
  const visitorsDelta: Delta = { value: visitors, previous: prev ? prev.visitors.size : null };

  return {
    range,
    fromRollup: false,
    partial: false,
    untrackedBefore: untrackedBefore(db, win.days[0] ?? null, win.days[win.days.length - 1] ?? ''),
    visitorsPartial: false,
    visitors: visitorsDelta,
    sessions,
    newVisitors: w.newVisitors,
    returningVisitors: Math.max(0, visitors - w.newVisitors),
    pagesPerSession: sessions > 0 ? sum(w.pageViews.values()) / sessions : null,
    medianSessionSeconds: median([...bounds.values()].filter(b => b.n >= 2).map(b => (b.last - b.first) / 1000)),
    onePageShare: { count: w.onePage, of: sessions },
    returningBuyers: { count: returningBuyers, of: buyerVisitors.size },
    byDay,
    devices: devicesOf(w.sessionsByDevice, w.ordersByDevice),
    hours,
    ...split(rows),
    pages: pagesOf(w.pageViews, w.landings, exits),
  };
}

type Totals = Map<string, number>;
const key = (metric: string, dim = '') => `${metric}|${dim}`;
const byMetric = (t: Totals, metric: string): Counter => {
  const out: Counter = new Map();
  const prefix = `${metric}|`;
  for (const [k, v] of t) if (k.startsWith(prefix)) out.set(k.slice(prefix.length), v);
  return out;
};

/**
 * Visitors from the permanent daily totals (12m and all). `days` are the local days to read, oldest first, ending today;
 * a day without a `sessions` row is a gap (never written, or its events were deleted before it was totalled): it adds
 * nothing. It sets `partial` only from the first day that has totals through yesterday: days before any totals existed,
 * and today (totalled within the hour), never do. Months come from `visitors_month`, written only while the month's raw data lasted.
 */
export function visitorsTotals(
  db: Database.Database,
  range: RangeKey,
  days: string[],
  prevMonths: { from: string; to: string } | null,
): VisitorsResponse {
  const firstDay = days[0] ?? null;
  const lastDay = days[days.length - 1] ?? '';
  const totals: Totals = new Map();
  const have = new Set<string>();
  const perMonthStarted = new Map<string, number>();
  if (firstDay !== null) {
    const rows = db
      .prepare(`SELECT day, metric, dim, value FROM daily_stats WHERE ${DAY_RE} AND day >= ? AND day <= ?`)
      .all(firstDay, lastDay) as { day: string; metric: string; dim: string; value: number }[];
    for (const r of rows) {
      if (r.metric === 'sessions') have.add(r.day);
      const k = key(r.metric, r.dim);
      totals.set(k, (totals.get(k) ?? 0) + r.value);
      if (r.metric === 'funnel_stage' && r.dim === 'started') perMonthStarted.set(r.day.slice(0, 7), (perMonthStarted.get(r.day.slice(0, 7)) ?? 0) + r.value);
    }
  }

  const months: string[] = [];
  for (const d of days) if (!months.includes(d.slice(0, 7))) months.push(d.slice(0, 7));
  const monthly = new Map<string, number>();
  if (months.length > 0) {
    for (const r of db.prepare(`SELECT day, value FROM daily_stats WHERE metric = 'visitors_month' AND ${MONTH_RE} AND day >= ? AND day <= ?`).all(months[0], months[months.length - 1]) as { day: string; value: number }[]) {
      monthly.set(r.day, r.value);
    }
  }
  const visitors = sum(months.map(m => monthly.get(m) ?? 0));
  const firstTotals = (db.prepare(`SELECT MIN(day) AS d FROM daily_stats WHERE metric = 'sessions' AND ${DAY_RE}`).get() as { d: string | null }).d;
  const partial = firstTotals !== null && days.some(d => d >= firstTotals && d < lastDay && !have.has(d));
  // The previous period's figure is shown only when every month of it has one.
  let previous: number | null = null;
  if (prevMonths !== null) {
    const rows = db
      .prepare(`SELECT value FROM daily_stats WHERE metric = 'visitors_month' AND ${MONTH_RE} AND day >= ? AND day < ?`)
      .all(prevMonths.from, prevMonths.to) as { value: number }[];
    let expected = 0;
    for (let m = prevMonths.from; m < prevMonths.to; m = nextMonthOf(m)) expected += 1;
    previous = rows.length === expected ? sum(rows.map(r => r.value)) : null;
  }

  const get = (metric: string, dim = '') => totals.get(key(metric, dim)) ?? 0;
  const sessions = get('sessions');
  const newVisitors = get('new_visitors');
  const rows = sourceRows({
    sessions: byMetric(totals, 'sessions_by_source'),
    started: byMetric(totals, 'started_by_source'),
    orders: byMetric(totals, 'orders_by_source'),
    revenue: byMetric(totals, 'revenue_cents_by_source'),
  });

  return {
    range,
    fromRollup: true,
    partial,
    untrackedBefore: trackedFromTotals(db, firstDay, lastDay),
    visitorsPartial: months.some(m => !monthly.has(m)),
    visitors: { value: visitors, previous },
    sessions,
    newVisitors,
    returningVisitors: Math.max(0, visitors - newVisitors),
    pagesPerSession: sessions > 0 ? sum(byMetric(totals, 'page_views').values()) / sessions : null,
    medianSessionSeconds: null,
    onePageShare: { count: get('one_page_sessions'), of: sessions },
    returningBuyers: null,
    byDay: months.map(m => ({ day: m, visitors: monthly.get(m) ?? 0, started: perMonthStarted.get(m) ?? 0 })),
    devices: devicesOf(byMetric(totals, 'sessions_by_device'), byMetric(totals, 'orders_by_device')),
    hours: null,
    ...split(rows),
    pages: pagesOf(byMetric(totals, 'page_views'), byMetric(totals, 'landings'), null),
  };
}

/** Local days from the earliest day with totals to today, for the range 'all' (none when nothing was ever totalled). */
function allDays(db: Database.Database, today: string): string[] {
  const first = (db.prepare(`SELECT MIN(day) AS d FROM daily_stats WHERE metric = 'sessions' AND ${DAY_RE}`).get() as { d: string | null }).d;
  const out: string[] = [];
  if (first === null) return out;
  for (let d = first; d <= today; d = addDays(d, 1)) out.push(d);
  return out;
}

export function visitorsSummary(db: Database.Database, ctx: AdminCtx, range: RangeKey, filter: VisitFilter): VisitorsResponse {
  const now = ctx.now();
  const b = rangeBounds(range, now, ctx.tz);
  if (!ROLLUP_RANGES.includes(range)) {
    return visitorsRaw(db, ctx, range, { from: b.from!, to: b.to, days: b.days, prevFrom: b.prevFrom, prevTo: b.prevTo }, filter);
  }
  // The filters need raw events; the route refuses them with a rollup range, and they are ignored here.
  const today = localDay(now.toISOString(), ctx.tz);
  const days = range === 'all' ? allDays(db, today) : b.days;
  const prevMonths = b.prevFrom === null || b.from === null ? null : { from: localDay(b.prevFrom, ctx.tz).slice(0, 7), to: localDay(b.from, ctx.tz).slice(0, 7) };
  return visitorsTotals(db, range, days, prevMonths);
}
