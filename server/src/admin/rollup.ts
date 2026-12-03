import type Database from 'better-sqlite3';
import type { OrderRow } from '../db';
import { capturedOf, isPaid } from './order-facts';
import { dayStartUtc, localDay } from './time';
import { isBotUa, type Device } from './visit-classify';

export const FUNNEL_STAGES = ['visited', 'started', 'step1', 'step2', 'step3', 'step4', 'step5', 'agreed', 'paypal', 'paid', 'downloaded'] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

export interface RollupDeps {
  db: Database.Database;
  tz: string;
  paypalEnv: string;
  retentionDays: number;
  now?: () => Date;
}

/** The app's pages (src/constants/page-meta.ts); any other path is written as `other`. */
export const KNOWN_ROUTES: readonly string[] = ['/', '/create', '/offers', '/aboutUsPage', '/FAQPage', '/contactUsPage', '/privacy', '/accessibility', '/terms'];
export const DEVICES: readonly string[] = ['phone', 'tablet', 'desktop', 'unknown'] satisfies readonly Device[];
const SOURCE_RE = /^[a-z0-9:._-]{1,64}$/;
const TEMPLATE_RE = /^template-[a-z0-9-]{1,56}$/;
const SITE_CODE_RE = /^\d{4}$/;
const MAX_SOURCES = 50;
/** A source seen from fewer distinct visitors than this on a day is written as `other`: a rare tag could name one person. */
export const MIN_SOURCE_VISITORS = 3;
/** Fixed labels that name nobody and are never folded. */
const OPEN_SOURCES: readonly string[] = ['direct', 'unknown'];
/** admin_state key: the largest event ts a prune has deleted. Days starting at or before it are partly gone. */
export const PRUNED_THROUGH_KEY = 'telemetry_pruned_through';
const MIN_GAP_MS = 60 * 60 * 1000;
const RECOMPUTE_DAYS = 3;
const DAY_MS = 86400000;

const pad = (n: number) => String(n).padStart(2, '0');
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const monthOf = (day: string) => day.slice(0, 7);
const prevMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
};
const nextMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
};

export type Counter = Map<string, number>;
const bump = (c: Counter, key: string, by = 1) => c.set(key, (c.get(key) ?? 0) + by);

export interface EventRow {
  session_id: string | null;
  visitor_id: string | null;
  ts: string;
  code: number;
  level: string;
  source: string;
  props_json: string | null;
  user_agent: string | null;
}

export function propsOf(e: EventRow): Record<string, unknown> {
  if (!e.props_json) return {};
  try {
    const v = JSON.parse(e.props_json);
    return v !== null && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

const pick = (value: unknown, allowed: readonly string[]) => (typeof value === 'string' && allowed.includes(value) ? value : 'other');
export const routeOf = (path: unknown) => {
  if (typeof path !== 'string') return 'other';
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return pick(p, KNOWN_ROUTES);
};
export const sourceDim = (s: string | undefined) => (s === undefined ? 'unknown' : SOURCE_RE.test(s) ? s : 'other');

/** Keep the largest MAX_SOURCES keys (the open labels direct and unknown stay outside the cap); the rest are folded into `other`. */
function capSources(c: Counter): Counter {
  const ranked = [...c.entries()].filter(([k]) => !OPEN_SOURCES.includes(k));
  if (ranked.length <= MAX_SOURCES) return c;
  ranked.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const out: Counter = new Map([...c.entries()].filter(([k]) => OPEN_SOURCES.includes(k)));
  for (const [k, v] of ranked.slice(0, MAX_SOURCES)) out.set(k, v);
  for (const [, v] of ranked.slice(MAX_SOURCES)) bump(out, 'other', v);
  return out;
}

/** Nearest-rank percentile of an ascending array. */
const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];

export function botSessions(db: Database.Database, from: string, to: string): { bots: Set<string>; visits: Map<string, { source: string; device: string; landing: string | null }> } {
  const inWindow = '(SELECT DISTINCT session_id FROM telemetry_events WHERE session_id IS NOT NULL AND ts >= @from AND ts < @to)';
  const visits = new Map<string, { source: string; device: string; landing: string | null }>();
  const bots = new Set<string>();
  for (const v of db
    .prepare(`SELECT session_id, source, device, landing_path, is_bot FROM telemetry_visits WHERE session_id IN ${inWindow}`)
    .all({ from, to }) as { session_id: string; source: string; device: string; landing_path: string | null; is_bot: number }[]) {
    visits.set(v.session_id, { source: v.source, device: v.device, landing: v.landing_path });
    if (v.is_bot === 1) bots.add(v.session_id);
  }
  for (const r of db
    .prepare(`SELECT DISTINCT session_id, user_agent FROM telemetry_events WHERE user_agent IS NOT NULL AND session_id IN ${inWindow}`)
    .all({ from, to }) as { session_id: string; user_agent: string }[]) {
    if (!visits.has(r.session_id) && isBotUa(r.user_agent)) bots.add(r.session_id);
  }
  return { bots, visits };
}

export interface WindowFilter {
  device?: string;
  source?: string;
}

/**
 * Everything the roll-up and the admin's raw (90 days or less) views know about the window [from, to), before
 * any privacy folding of rare sources: robots left out, orders counted once on the day they were captured.
 * The roll-up writes these figures to `daily_stats`; the Visitors and Funnel pages compute them again
 * from here, so a figure does not change when a range switches from raw events to totals.
 */
/**
 * Parts a caller that does not show them can switch off (the roll-up turns nothing off): `newVisitors` is the first-seen
 * probe per visitor, `orders` the per-order attribution (it also fills the funnel's `paid` stage and `paidBySession`).
 */
export interface WindowOptions {
  newVisitors?: boolean;
  orders?: boolean;
}

export function windowData(db: Database.Database, paypalEnv: string, from: string, to: string, filter: WindowFilter = {}, opts: WindowOptions = {}) {
  const { newVisitors: wantNew = true, orders: wantOrders = true } = opts;
  const { bots, visits } = botSessions(db, from, to);
  const all = db
    .prepare('SELECT session_id, visitor_id, ts, code, level, source, props_json, user_agent FROM telemetry_events WHERE ts >= ? AND ts < ? ORDER BY ts, id')
    .all(from, to) as EventRow[];
  const sourceOf = (sid: string | null) => (sid === null ? 'unknown' : sourceDim(visits.get(sid)?.source));
  const deviceOf = (sid: string | null) => (sid === null ? 'unknown' : pick(visits.get(sid)?.device ?? 'unknown', DEVICES));
  // A filter keeps only the sessions whose source and device match (a session with no visit row is `unknown` in both);
  // an event with no session never matches one.
  const filtered = filter.source !== undefined || filter.device !== undefined;
  const passes = (src: string, dev: string) => (filter.source === undefined || filter.source === src) && (filter.device === undefined || filter.device === dev);
  const events = all.filter(e =>
    e.session_id === null ? !filtered && !isBotUa(e.user_agent) : !bots.has(e.session_id) && passes(sourceOf(e.session_id), deviceOf(e.session_id)),
  );

  const clientEvents = events.filter(e => e.source === 'client');
  const sessions = new Set<string>();
  const visitors = new Set<string>();
  for (const e of clientEvents) {
    if (e.session_id) sessions.add(e.session_id);
    if (e.visitor_id) visitors.add(e.visitor_id);
  }

  // New = no earlier event of the visitor on record (history older than the raw data is unknown).
  const earlier = db.prepare('SELECT 1 FROM telemetry_events WHERE visitor_id = ? AND ts < ? LIMIT 1');
  let newVisitors = 0;
  if (wantNew) for (const v of visitors) if (!earlier.get(v, from)) newVisitors += 1;

  const pageViews: Counter = new Map();
  const pagesBySession = new Map<string, number>();
  const enteredWizard = new Set<string>();
  const stages = new Map<FunnelStage, Set<string>>(FUNNEL_STAGES.map(s => [s, new Set<string>()]));
  const exits = new Map<string, number>();
  const templates = new Map<string, Set<string>>();
  const errors: Counter = new Map();
  const loadMs: number[] = [];
  let pdfOk = 0;
  let pdfFailed = 0;

  for (const s of sessions) stages.get('visited')!.add(s);
  for (const e of events) {
    const sid = e.session_id;
    const p = propsOf(e);
    if (e.source === 'client' && e.level === 'error') bump(errors, SITE_CODE_RE.test(String(e.code)) ? String(e.code) : 'other');
    switch (e.code) {
      case 1002:
        bump(pageViews, routeOf(p.path));
        if (sid) pagesBySession.set(sid, (pagesBySession.get(sid) ?? 0) + 1);
        break;
      case 1003:
        if (typeof p.ms === 'number' && Number.isFinite(p.ms) && p.ms >= 0) loadMs.push(p.ms);
        break;
      case 1101:
        if (sid) {
          stages.get('started')!.add(sid);
          enteredWizard.add(sid);
        }
        break;
      case 1103:
        if (sid && typeof p.step === 'number' && Number.isInteger(p.step) && p.step >= 0 && p.step <= 4) stages.get(`step${p.step + 1}` as FunnelStage)!.add(sid);
        break;
      case 1106:
        if (sid) exits.set(sid, typeof p.lastStep === 'number' && Number.isInteger(p.lastStep) && p.lastStep >= 0 && p.lastStep <= 5 ? p.lastStep : -1);
        break;
      case 1202: {
        const key = typeof p.templateKey === 'string' && TEMPLATE_RE.test(p.templateKey) ? p.templateKey : 'other';
        if (sid) {
          if (!templates.has(key)) templates.set(key, new Set());
          templates.get(key)!.add(sid);
        }
        break;
      }
      case 1301:
        if (sid && p.attested === true) stages.get('agreed')!.add(sid);
        break;
      case 1302:
        if (sid) stages.get('paypal')!.add(sid);
        break;
      case 1401:
        if (sid) stages.get('downloaded')!.add(sid);
        break;
      case 1403:
        pdfOk += 1;
        if (sid) stages.get('downloaded')!.add(sid);
        break;
      case 1404:
        pdfFailed += 1;
        break;
    }
  }

  // Orders: the same definition as the admin Orders and Overview pages. A paid order (configured environment,
  // not a correction) always counts once, on the local day it was captured, so a day's revenue by source adds up
  // to its paid revenue. It is attributed to the session of its earliest [2102] (a replayed capture logs another,
  // possibly on a later day); with no [2102], a bot session, or no visit row it goes under source and device
  // `unknown`. The funnel's `paid` stays session-based and leaves bot sessions out.
  const paidBySession: Counter = new Map();
  const ordersBySource: Counter = new Map();
  const revenueBySource: Counter = new Map();
  const ordersByDevice: Counter = new Map();
  const captured = wantOrders
    ? (db
        .prepare("SELECT * FROM orders WHERE status = 'COMPLETED' AND captured_at >= ? AND captured_at < ? ORDER BY captured_at, id")
        .all(from, to) as OrderRow[])
    : [];
  const firstPaidEvent = db.prepare(
    "SELECT session_id FROM telemetry_events WHERE code = 2102 AND json_extract(props_json, '$.orderId') = ? ORDER BY ts, id LIMIT 1",
  );
  const visitOf = db.prepare('SELECT source, device, is_bot FROM telemetry_visits WHERE session_id = ?');
  const uaOf = db.prepare('SELECT DISTINCT user_agent FROM telemetry_events WHERE session_id = ? AND user_agent IS NOT NULL');
  for (const order of captured) {
    if (!isPaid(order, paypalEnv)) continue;
    const hit = firstPaidEvent.get(order.id) as { session_id: string | null } | undefined;
    const sid = hit?.session_id ?? null;
    let src = 'unknown';
    let dev = 'unknown';
    if (sid !== null) {
      const v = visitOf.get(sid) as { source: string; device: string; is_bot: number } | undefined;
      const bot = v ? v.is_bot === 1 : (uaOf.all(sid) as { user_agent: string }[]).some(r => isBotUa(r.user_agent));
      if (!bot) {
        if (v) {
          src = sourceDim(v.source);
          dev = pick(v.device, DEVICES);
        }
        if (sessions.has(sid)) {
          stages.get('paid')!.add(sid);
          bump(paidBySession, sid, capturedOf(order));
        }
      }
    }
    if (!passes(src, dev)) continue;
    bump(ordersBySource, src);
    bump(revenueBySource, src, capturedOf(order));
    bump(ordersByDevice, dev);
  }

  // Distinct visitors per source (a session without a visitor id counts for none): what the roll-up's privacy fold reads.
  const visitorsBySource = new Map<string, Set<string>>();
  for (const e of clientEvents) {
    if (!e.session_id || !e.visitor_id) continue;
    const src = sourceOf(e.session_id);
    if (!visitorsBySource.has(src)) visitorsBySource.set(src, new Set());
    visitorsBySource.get(src)!.add(e.visitor_id);
  }

  const sessionsBySource: Counter = new Map();
  const sessionsByDevice: Counter = new Map();
  const startedBySource: Counter = new Map();
  const landings: Counter = new Map();
  let onePage = 0;
  for (const s of sessions) {
    bump(sessionsBySource, sourceOf(s));
    bump(sessionsByDevice, deviceOf(s));
    if (stages.get('started')!.has(s)) bump(startedBySource, sourceOf(s));
    const landing = visits.get(s)?.landing;
    if (landing !== undefined) bump(landings, routeOf(landing));
    if ((pagesBySession.get(s) ?? 0) <= 1 && !enteredWizard.has(s)) onePage += 1;
  }
  return {
    events, visits, sessions, visitors, newVisitors, pageViews, pagesBySession, enteredWizard, stages, exits, templates, errors,
    loadMs, pdfOk, pdfFailed, paidBySession, ordersBySource, revenueBySource, ordersByDevice, sessionsBySource, sessionsByDevice,
    startedBySource, landings, onePage, visitorsBySource,
  };
}

export class RollupService {
  private readonly now: () => Date;
  private lastCompleted: number | null = null;
  private monthsDay: string | null = null;

  constructor(private readonly deps: RollupDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Recomputes the last three local days and any day with raw data but no totals yet; returns the
   * days written. Skipped (returns []) when it last completed under an hour ago, unless forced:
   * one prune trigger sits in the public telemetry intake path.
   */
  run(opts: { force?: boolean } = {}): string[] {
    const nowMs = this.now().getTime();
    if (!opts.force && this.lastCompleted !== null && nowMs - this.lastCompleted < MIN_GAP_MS && nowMs >= this.lastCompleted) return [];
    const { db, tz } = this.deps;
    const written: string[] = [];
    const cutoff = new Date(nowMs - this.deps.retentionDays * DAY_MS).toISOString();

    const oldest = (db.prepare('SELECT MIN(ts) AS t FROM telemetry_events').get() as { t: string | null }).t;
    const watermark = (db.prepare('SELECT value FROM admin_state WHERE key = ?').get(PRUNED_THROUGH_KEY) as { value: string } | undefined)?.value ?? null;
    if (oldest !== null) {
      const today = localDay(this.now().toISOString(), tz);
      const have = new Set((db.prepare("SELECT day FROM daily_stats WHERE metric = 'sessions' AND day LIKE '____-__-__'").all() as { day: string }[]).map(r => r.day));
      for (let day = localDay(oldest, tz); day <= today; day = addDays(day, 1)) {
        const recent = day >= addDays(today, -(RECOMPUTE_DAYS - 1));
        const missing = !have.has(day);
        if (!recent && !missing) continue;
        const start = dayStartUtc(day, tz);
        if (dayStartUtc(addDays(day, 1), tz) <= oldest) continue;
        // A day that began before the oldest raw event and before the retention cutoff, and already has totals, is partly pruned: its totals are all that is left.
        if (start < oldest && start < cutoff && !missing) continue;
        // A prune has deleted events from this day or before: with totals they are frozen, without them the day stays a gap rather than an undercount.
        if (watermark !== null && start <= watermark) continue;
        this.rollupDay(day);
        written.push(day);
      }
      // The month figures cost a scan of the whole month: once per local day (and on a forced run) is plenty.
      if (opts.force || this.monthsDay !== today) {
        this.rollupMonths(oldest, today, watermark);
        this.monthsDay = today;
      }
    }
    this.lastCompleted = nowMs;
    return written;
  }

  /** Deletes that day's rows, then writes them, in one transaction. */
  rollupDay(day: string): void {
    const { db, tz } = this.deps;
    const from = dayStartUtc(day, tz);
    const to = dayStartUtc(addDays(day, 1), tz);
    const rows = this.statsFor(from, to);
    const del = db.prepare('DELETE FROM daily_stats WHERE day = ?');
    const ins = db.prepare('INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      del.run(day);
      for (const [metric, dim, value] of rows) ins.run(day, metric, dim, value);
    })();
  }

  private statsFor(from: string, to: string): [string, string, number][] {
    const { db, paypalEnv } = this.deps;
    const {
      visitors, sessions, newVisitors, pageViews, stages, exits, templates, errors, loadMs, pdfOk, pdfFailed, ordersBySource,
      revenueBySource, ordersByDevice, sessionsBySource, sessionsByDevice, startedBySource, landings, onePage, visitorsBySource,
    } = windowData(db, paypalEnv, from, to);

    // A source that fewer than MIN_SOURCE_VISITORS distinct visitors came from that day could name one person: it joins
    // `other` in every by-source metric (except the fixed labels direct and unknown).
    const named = new Set([...OPEN_SOURCES, ...[...visitorsBySource].filter(([, v]) => v.size >= MIN_SOURCE_VISITORS).map(([k]) => k)]);
    const fold = (c: Counter): Counter => {
      const out: Counter = new Map();
      for (const [k, v] of c) bump(out, named.has(k) ? k : 'other', v);
      return capSources(out);
    };

    const exitCounts: Counter = new Map();
    for (const step of exits.values()) bump(exitCounts, step < 0 ? 'other' : String(step));
    const templateCounts: Counter = new Map([...templates].map(([k, v]) => [k, v.size]));

    const out: [string, string, number][] = [
      ['visitors', '', visitors.size],
      ['sessions', '', sessions.size],
      ['new_visitors', '', newVisitors],
      ['one_page_sessions', '', onePage],
      ['pdf_generated', '', pdfOk],
      ['pdf_failed', '', pdfFailed],
    ];
    const spread = (metric: string, c: Counter) => {
      for (const [dim, value] of c) out.push([metric, dim, value]);
    };
    spread('page_views', pageViews);
    spread('landings', landings);
    spread('sessions_by_source', fold(sessionsBySource));
    spread('sessions_by_device', sessionsByDevice);
    spread('started_by_source', fold(startedBySource));
    spread('funnel_stage', new Map(FUNNEL_STAGES.map(s => [s, stages.get(s)!.size])));
    spread('wizard_exit_step', exitCounts);
    spread('orders_by_source', fold(ordersBySource));
    spread('revenue_cents_by_source', fold(revenueBySource));
    spread('orders_by_device', ordersByDevice);
    spread('template_confirmed', templateCounts);
    spread('errors', errors);
    if (loadMs.length > 0) {
      loadMs.sort((a, b) => a - b);
      out.push(['page_load_ms_p50', '', percentile(loadMs, 0.5)], ['page_load_ms_p75', '', percentile(loadMs, 0.75)]);
    }
    return out;
  }

  /** Distinct non-bot visitors per calendar month, while raw data still covers the month so far. */
  private rollupMonths(oldest: string, today: string, watermark: string | null): void {
    const { db, tz, retentionDays } = this.deps;
    const cutoff = new Date(this.now().getTime() - retentionDays * DAY_MS).toISOString();
    const thisMonth = monthOf(today);
    const ins = db.prepare("INSERT OR REPLACE INTO daily_stats (day, metric, dim, value) VALUES (?, 'visitors_month', '', ?)");
    for (const month of [prevMonth(thisMonth), thisMonth]) {
      const first = `${month}-01`;
      const from = dayStartUtc(first, tz);
      if (from < cutoff || oldest >= dayStartUtc(addDays(first, 1), tz)) continue;
      // A prune has deleted events from this month or before: an existing figure is frozen, and none is written.
      if (watermark !== null && from <= watermark) continue;
      const to = dayStartUtc(`${nextMonth(month)}-01`, tz);
      const { bots } = botSessions(db, from, to);
      const rows = db
        .prepare("SELECT DISTINCT visitor_id, session_id, user_agent FROM telemetry_events WHERE source = 'client' AND visitor_id IS NOT NULL AND ts >= ? AND ts < ?")
        .all(from, to) as { visitor_id: string; session_id: string | null; user_agent: string | null }[];
      const set = new Set<string>();
      for (const r of rows) if (r.session_id === null ? !isBotUa(r.user_agent) : !bots.has(r.session_id)) set.add(r.visitor_id);
      ins.run(month, set.size);
    }
  }
}
