import type Database from 'better-sqlite3';
import type { OrderRow } from '../db';
import { capturedOf, isPaid } from './order-facts';
import { dayStartUtc, localDay } from './time';
import { isBotUa, type Device } from './visit-classify';
import { telemetryIdRe } from '../routes/schemas';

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
/** Per day, the template keys and error codes kept by name in the permanent totals; the rest are summed under `other`. */
export const MAX_TEMPLATES = 60;
export const MAX_ERROR_CODES = 200;
/** A source seen from fewer distinct visitors than this on a day is written as `other`: a rare tag could name one person. */
export const MIN_SOURCE_VISITORS = 3;
/** Fixed labels that name nobody and are never folded. */
const OPEN_SOURCES: readonly string[] = ['direct', 'unknown'];
/** admin_state key: the largest event ts a prune has deleted. Days starting at or before it are partly gone. */
export const PRUNED_THROUGH_KEY = 'telemetry_pruned_through';
/**
 * Metrics the once-a-minute flush adds to (telemetry intake counters, see request-stats.ts). The day rewrite never deletes or
 * writes them, and the freeze and watermark rules do not apply: they are not derived from raw events.
 */
export const INTAKE_REJECTED_METRIC = 'telemetry_batches_rejected';
export const INTAKE_SCRUBBED_METRIC = 'telemetry_scrubbed';
export const ADDITIVE_METRICS: readonly string[] = [INTAKE_REJECTED_METRIC, INTAKE_SCRUBBED_METRIC];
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

/** Keep the `max` largest keys (labels in `open` stay outside the cap); the rest are folded into `other`, so the total is unchanged. */
function capTop(c: Counter, max: number, open: readonly string[] = []): Counter {
  const ranked = [...c.entries()].filter(([k]) => !open.includes(k));
  if (ranked.length <= max) return c;
  ranked.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const out: Counter = new Map([...c.entries()].filter(([k]) => open.includes(k)));
  for (const [k, v] of ranked.slice(0, max)) out.set(k, v);
  for (const [, v] of ranked.slice(max)) bump(out, 'other', v);
  return out;
}
/** The largest MAX_SOURCES sources a day (direct and unknown stay outside the cap). */
const capSources = (c: Counter) => capTop(c, MAX_SOURCES, OPEN_SOURCES);

/**
 * A campaign tag or referrer host with the shape of the site's own visitor and session ids (`v_` or `s_` and 8 to 48 id
 * characters: the intake's own check, `telemetryIdRe`) is written as `other`: the permanent totals must never hold
 * something that could be a visitor identifier.
 */
export const isIdShaped = (source: string) => telemetryIdRe.test(source.startsWith('campaign:') ? source.slice('campaign:'.length) : source);

/** Nearest-rank percentile of an ascending array. */
const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];

export function botSessions(db: Database.Database, from: string, to: string): { bots: Set<string>; visits: Map<string, { source: string; device: string; landing: string | null }> } {
  const inWindow = db
    .prepare('SELECT DISTINCT session_id FROM telemetry_events WHERE session_id IS NOT NULL AND ts >= ? AND ts < ?')
    .pluck()
    .all(from, to) as string[];
  const visits = new Map<string, { source: string; device: string; landing: string | null }>();
  const bots = new Set<string>();
  if (inWindow.length === 0) return { bots, visits };
  for (const v of db
    .prepare('SELECT session_id, source, device, landing_path, is_bot FROM telemetry_visits WHERE session_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(inWindow)) as { session_id: string; source: string; device: string; landing_path: string | null; is_bot: number }[]) {
    visits.set(v.session_id, { source: v.source, device: v.device, landing: v.landing_path });
    if (v.is_bot === 1) bots.add(v.session_id);
  }
  // A session with no visit row is a robot when any of its events, on whatever day, carries a robot's user agent.
  const unvisited = inWindow.filter(sid => !visits.has(sid));
  if (unvisited.length > 0) {
    for (const r of db
      .prepare('SELECT DISTINCT session_id, user_agent FROM telemetry_events WHERE user_agent IS NOT NULL AND session_id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(unvisited)) as { session_id: string; user_agent: string }[]) {
      if (isBotUa(r.user_agent)) bots.add(r.session_id);
    }
  }
  return { bots, visits };
}

export interface WindowFilter {
  device?: string;
  source?: string;
}

/**
 * Raw views (ranges up to 90 days) read every event of their window on the event loop that checkout shares, so a window
 * holding more events than this is not read: the Visitors and Funnel pages answer RANGE_TOO_LARGE and the Overview leaves
 * its visitor figures out. The roll-up is not limited (it reads one day at a time).
 */
export const RAW_EVENT_LIMIT = 100_000;

/** Whether the window [from, to) holds no more than `limit` events: an indexed count on `ts` that stops one past the limit. */
export function fitsRawLimit(db: Database.Database, from: string, to: string, limit: number = RAW_EVENT_LIMIT): boolean {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM telemetry_events WHERE ts >= ? AND ts < ? LIMIT ?)').get(from, to, limit + 1) as { n: number }).n;
  return n <= limit;
}

/** Thrown by a raw view whose window holds more than the raw-event limit; the admin route answers 400 RANGE_TOO_LARGE. */
export class RangeTooLargeError extends Error {
  constructor() {
    super('This range holds too many visits to read live.');
    this.name = 'RangeTooLargeError';
  }
}

/**
 * The session of each order's earliest [2102] (by ts, then id, across all days; a replayed capture logs another, possibly
 * under another session, later). One scan of the [2102] rows for all the given orders. An order with no [2102] is absent;
 * one whose earliest [2102] carries no session maps to null.
 */
export function firstPaymentSessions(db: Database.Database, orderIds: readonly string[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (orderIds.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT json_extract(props_json, '$.orderId') AS oid, session_id FROM telemetry_events
        WHERE code = 2102 AND json_extract(props_json, '$.orderId') IN (SELECT value FROM json_each(?))
        ORDER BY ts, id`,
    )
    .all(JSON.stringify(orderIds)) as { oid: string; session_id: string | null }[];
  for (const r of rows) if (!out.has(r.oid)) out.set(r.oid, r.session_id);
  return out;
}

/**
 * Parts a caller that does not show them can switch off (the roll-up turns nothing off): `newVisitors` is the first-seen
 * probe per visitor, `orders` the per-order attribution (it also fills the funnel's `paid` stage and `paidBySession`).
 * `onEvent` sees each kept event (robots left out, filter applied), in time order, with its parsed props, during the one
 * pass over the window: a caller that needs per-event figures keeps only what it needs, never the rows.
 */
export interface WindowOptions {
  newVisitors?: boolean;
  orders?: boolean;
  onEvent?: (e: EventRow, props: Record<string, unknown>) => void;
}

/**
 * Everything the roll-up and the admin's raw (90 days or less) views know about the window [from, to), before
 * any privacy folding of rare sources: robots left out, orders counted once on the day they were captured.
 * The roll-up writes these figures to `daily_stats`; the Visitors and Funnel pages compute them again
 * from here, so a figure does not change when a range switches from raw events to totals.
 * The window's events are streamed once (`iterate`), never held in memory together.
 */
export function windowData(db: Database.Database, paypalEnv: string, from: string, to: string, filter: WindowFilter = {}, opts: WindowOptions = {}) {
  const { newVisitors: wantNew = true, orders: wantOrders = true, onEvent } = opts;
  const { bots, visits } = botSessions(db, from, to);
  const sourceOf = (sid: string | null) => (sid === null ? 'unknown' : sourceDim(visits.get(sid)?.source));
  const deviceOf = (sid: string | null) => (sid === null ? 'unknown' : pick(visits.get(sid)?.device ?? 'unknown', DEVICES));
  // A filter keeps only the sessions whose source and device match (a session with no visit row is `unknown` in both);
  // an event with no session never matches one.
  const filtered = filter.source !== undefined || filter.device !== undefined;
  const passes = (src: string, dev: string) => (filter.source === undefined || filter.source === src) && (filter.device === undefined || filter.device === dev);
  const passCache = new Map<string, boolean>();
  const keep = (e: EventRow) => {
    if (e.session_id === null) return !filtered && !isBotUa(e.user_agent);
    let ok = passCache.get(e.session_id);
    if (ok === undefined) {
      ok = !bots.has(e.session_id) && passes(sourceOf(e.session_id), deviceOf(e.session_id));
      passCache.set(e.session_id, ok);
    }
    return ok;
  };

  const sessions = new Set<string>();
  const visitors = new Set<string>();
  const pageViews: Counter = new Map();
  const pagesBySession = new Map<string, number>();
  const enteredWizard = new Set<string>();
  const stages = new Map<FunnelStage, Set<string>>(FUNNEL_STAGES.map(s => [s, new Set<string>()]));
  const exits = new Map<string, number>();
  const templates = new Map<string, Set<string>>();
  const errors: Counter = new Map();
  const loadMs: number[] = [];
  // Distinct visitors per source (a session without a visitor id counts for none): what the roll-up's privacy fold reads.
  const visitorsBySource = new Map<string, Set<string>>();
  let pdfOk = 0;
  let pdfFailed = 0;

  const rows = db
    .prepare('SELECT session_id, visitor_id, ts, code, level, source, props_json, user_agent FROM telemetry_events WHERE ts >= ? AND ts < ? ORDER BY ts, id')
    .iterate(from, to) as IterableIterator<EventRow>;
  for (const e of rows) {
    if (!keep(e)) continue;
    const sid = e.session_id;
    const p = propsOf(e);
    if (e.source === 'client') {
      if (sid) {
        sessions.add(sid);
        stages.get('visited')!.add(sid);
      }
      if (e.visitor_id) visitors.add(e.visitor_id);
      if (sid && e.visitor_id) {
        const src = sourceOf(sid);
        let set = visitorsBySource.get(src);
        if (!set) visitorsBySource.set(src, (set = new Set()));
        set.add(e.visitor_id);
      }
      if (e.level === 'error') bump(errors, SITE_CODE_RE.test(String(e.code)) ? String(e.code) : 'other');
    }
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
    onEvent?.(e, p);
  }

  // New = no earlier event of the visitor on record (history older than the raw data is unknown).
  const earlier = db.prepare('SELECT 1 FROM telemetry_events WHERE visitor_id = ? AND ts < ? LIMIT 1');
  let newVisitors = 0;
  if (wantNew) for (const v of visitors) if (!earlier.get(v, from)) newVisitors += 1;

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
        .all(from, to) as OrderRow[]).filter(o => isPaid(o, paypalEnv))
    : [];
  const firstSession = firstPaymentSessions(db, captured.map(o => o.id));
  const visitOf = db.prepare('SELECT source, device, is_bot FROM telemetry_visits WHERE session_id = ?');
  const uaOf = db.prepare('SELECT DISTINCT user_agent FROM telemetry_events WHERE session_id = ? AND user_agent IS NOT NULL');
  for (const order of captured) {
    const sid = firstSession.get(order.id) ?? null;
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
    visits, sessions, visitors, newVisitors, pageViews, pagesBySession, enteredWizard, stages, exits, templates, errors,
    loadMs, pdfOk, pdfFailed, paidBySession, ordersBySource, revenueBySource, ordersByDevice, sessionsBySource, sessionsByDevice,
    startedBySource, landings, onePage, visitorsBySource,
  };
}

/**
 * Runs the roll-up every hour (it gates itself to once an hour), so the 12m and all ranges lag the raw events by an hour at
 * most rather than by a day. The timer never keeps the process alive; a failing run logs one line with no event data.
 * Returns the function that stops it.
 */
export function startHourlyRollup(rollup: { run: () => unknown }, everyMs: number = MIN_GAP_MS): () => void {
  const timer = setInterval(() => {
    try {
      rollup.run();
    } catch (err) {
      console.error('[rollup] hourly run failed:', err instanceof Error ? err.message : 'unknown error');
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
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
        // One failing day must not cost the days after it (their raw data would later be pruned untotalled).
        try {
          this.rollupDay(day);
          written.push(day);
        } catch (err) {
          console.error(`[rollup] could not total ${day}:`, err instanceof Error ? err.message : 'unknown error');
        }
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
    const del = db.prepare(`DELETE FROM daily_stats WHERE day = ? AND metric NOT IN (${ADDITIVE_METRICS.map(() => '?').join(',')})`);
    const ins = db.prepare('INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      del.run(day, ...ADDITIVE_METRICS);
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
    // `other` in every by-source metric (except the fixed labels direct and unknown), and so does a label shaped like a site id.
    const named = new Set([...OPEN_SOURCES, ...[...visitorsBySource].filter(([, v]) => v.size >= MIN_SOURCE_VISITORS).map(([k]) => k)]);
    const fold = (c: Counter): Counter => {
      const out: Counter = new Map();
      for (const [k, v] of c) bump(out, named.has(k) && !isIdShaped(k) ? k : 'other', v);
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
    spread('template_confirmed', capTop(templateCounts, MAX_TEMPLATES));
    spread('errors', capTop(errors, MAX_ERROR_CODES));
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
    for (const month of [prevMonth(thisMonth), thisMonth]) {
      const first = `${month}-01`;
      const from = dayStartUtc(first, tz);
      if (from < cutoff || oldest >= dayStartUtc(addDays(first, 1), tz)) continue;
      // A prune has deleted events from this month or before: an existing figure is frozen, and none is written.
      if (watermark !== null && from <= watermark) continue;
      try {
        this.rollupMonth(month, from);
      } catch (err) {
        console.error(`[rollup] could not total the month ${month}:`, err instanceof Error ? err.message : 'unknown error');
      }
    }
  }

  /** Writes one month's distinct non-bot visitors. */
  rollupMonth(month: string, from: string): void {
    const { db, tz } = this.deps;
    const to = dayStartUtc(`${nextMonth(month)}-01`, tz);
    const { bots } = botSessions(db, from, to);
    const rows = db
      .prepare("SELECT DISTINCT visitor_id, session_id, user_agent FROM telemetry_events WHERE source = 'client' AND visitor_id IS NOT NULL AND ts >= ? AND ts < ?")
      .all(from, to) as { visitor_id: string; session_id: string | null; user_agent: string | null }[];
    const set = new Set<string>();
    for (const r of rows) if (r.session_id === null ? !isBotUa(r.user_agent) : !bots.has(r.session_id)) set.add(r.visitor_id);
    db.prepare("INSERT OR REPLACE INTO daily_stats (day, metric, dim, value) VALUES (?, 'visitors_month', '', ?)").run(month, set.size);
  }
}
