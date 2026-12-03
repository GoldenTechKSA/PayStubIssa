import type Database from 'better-sqlite3';
import type { RequestHandler } from 'express';
import { recordJob } from './job-runs';
import { pruneRequestHours, resumHours, rollupRequestHours } from './request-hours';
import { INTAKE_REJECTED_METRIC, INTAKE_SCRUBBED_METRIC } from './rollup';
import { localDay } from './time';

/** Upper edges of the duration buckets, in ms. A request slower than the last edge lands in the overflow bucket. */
export const BUCKET_EDGES_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const;
const BUCKET_COUNT = BUCKET_EDGES_MS.length + 1;

export const UNMATCHED = 'unmatched';
const MAX_ROUTE_LENGTH = 120;
/** In-memory ceiling: the key space is the app's routes x four status classes x the minutes since the last flush, plus `unmatched`. */
const MAX_ENTRIES = 2000;
const FLUSH_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;
export const REQUEST_STATS_RETENTION_DAYS = 30;
export const MARKER_RETENTION_DAYS = 90;

interface Entry {
  minute: string;
  route: string;
  statusClass: string;
  count: number;
  sumMs: number;
  maxMs: number;
  buckets: number[];
}

export interface IntakeCounts {
  batchesRejected: number;
  scrubbed: number;
}

export interface RequestStatsDeps {
  db: Database.Database;
  now?: () => Date;
  /** IANA zone of the local day the intake counters are added to; defaults to the admin default. */
  tz?: string;
  /** Hands over (and zeroes) the telemetry intake counts; flushed with the request counters. */
  takeIntake?: () => IntakeCounts;
  /** Puts intake counts back after a failed write. */
  returnIntake?: (c: IntakeCounts) => void;
}

const bucketOf = (ms: number): number => {
  const i = BUCKET_EDGES_MS.findIndex(edge => ms <= edge);
  return i === -1 ? BUCKET_EDGES_MS.length : i;
};

/**
 * Every prefix app.ts mounts a router at (`''` = a route on the app itself). Express 5's `req.baseUrl` is the request's own
 * text for the mount, in whatever casing the client sent, so it is matched against this list case-insensitively and the
 * STORED text is the list's string, never the request's. A new `app.use('/api/...', router)` in app.ts MUST be added here
 * (a test fails when one is missing); an unlisted mount is recorded as `unmatched`.
 */
export const KNOWN_MOUNTS: readonly string[] = ['', '/api/payments', '/api/payments/webhook', '/api/telemetry', '/api/admin'];

/** A route pattern worth storing: a known mount plus the route's definition string, no trailing slash. Anything else is `unmatched`. */
function patternOf(baseUrl: unknown, routePath: unknown): string {
  if (typeof routePath !== 'string' || typeof baseUrl !== 'string') return UNMATCHED;
  const lower = baseUrl.toLowerCase();
  const mount = KNOWN_MOUNTS.find(m => m === lower);
  if (mount === undefined) return UNMATCHED;
  let pattern = mount + routePath;
  if (pattern.length > 1 && pattern.endsWith('/')) pattern = pattern.slice(0, -1);
  return pattern.length > 0 && pattern.length <= MAX_ROUTE_LENGTH ? pattern : UNMATCHED;
}

const isSkipped = (path: string): boolean => {
  const p = path.toLowerCase();
  return p === '/api/health' || p === '/api/admin' || p.startsWith('/api/admin/');
};

/**
 * Request timing aggregated per UTC minute, route pattern and status class: counts, total and maximum duration and a
 * fixed duration histogram. Never the URL, an id, a query string or an address. Everything runs outside the request's
 * success path: the middleware does its work in try/catch on `finish`, reads no body, and the flush is a timer.
 */
export class RequestStats {
  private readonly now: () => Date;
  private entries = new Map<string, Entry>();
  private flushTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: RequestStatsDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  middleware(): RequestHandler {
    return (req, res, next) => {
      try {
        if (!isSkipped(req.path)) this.watch(req, res);
      } catch {
        /* never into the request */
      }
      next();
    };
  }

  private watch(req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]): void {
    const started = process.hrtime.bigint();
    // Express restores req.baseUrl when a router hands an error on, so by `finish` an error reply no longer knows its
    // router's mount path. The route is assigned (plain property) after baseUrl is set for it: take the pattern then.
    let pattern: string | null = null;
    let routeValue: unknown;
    Object.defineProperty(req, 'route', {
      configurable: true,
      enumerable: true,
      get: () => routeValue,
      set: (v: unknown) => {
        routeValue = v;
        try {
          pattern = patternOf(req.baseUrl, (v as { path?: unknown } | undefined)?.path);
        } catch {
          pattern = null;
        }
      },
    });
    res.once('finish', () => {
      try {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        // The router's own fall-through 404 is flagged by the app; a stale route from an earlier match must not name it.
        const route = res.locals.unmatchedRoute === true || pattern === null ? UNMATCHED : pattern;
        if (isSkipped(route)) return;
        this.record(route, res.statusCode, ms);
      } catch {
        /* never into the request */
      }
    });
  }

  private record(route: string, status: number, ms: number): void {
    const cls = Math.floor(status / 100);
    if (cls < 2 || cls > 5) return;
    const minute = `${this.now().toISOString().slice(0, 16)}Z`; // UTC minute, e.g. 2026-12-03T07:45Z
    const statusClass = `${cls}xx`;
    const key = `${minute}|${route}|${statusClass}`;
    let e = this.entries.get(key);
    if (!e) {
      if (this.entries.size >= MAX_ENTRIES) return; // only reachable while flushes keep failing
      e = { minute, route, statusClass, count: 0, sumMs: 0, maxMs: 0, buckets: new Array(BUCKET_COUNT).fill(0) };
      this.entries.set(key, e);
    }
    e.count += 1;
    e.sumMs += ms;
    if (ms > e.maxMs) e.maxMs = ms;
    e.buckets[bucketOf(ms)] += 1;
  }

  /** Upsert-adds the in-memory counts (and the intake counters) to the database, then clears them. Never throws. */
  flush(): void {
    this.flushRequests();
    this.flushIntake();
    // Never sum hours while entries wait for a retry: their minute rows are not written yet.
    if (this.entries.size === 0) this.sumHours();
  }

  /** Sums finished hours for the Operations page; cheap when there is nothing new. A failure is one log line. */
  private sumHours(): void {
    try {
      rollupRequestHours(this.deps.db, this.now());
    } catch (err) {
      console.error('[request-stats] hourly summary failed:', err instanceof Error ? err.message : 'unknown error');
    }
  }

  private flushRequests(): void {
    if (this.entries.size === 0) return;
    const taken = this.entries;
    try {
      const { db } = this.deps;
      const read = db.prepare('SELECT buckets_json FROM api_request_stats WHERE minute = ? AND route = ? AND status_class = ?');
      const upsert = db.prepare(
        `INSERT INTO api_request_stats (minute, route, status_class, count, sum_ms, max_ms, buckets_json)
         VALUES (@minute, @route, @statusClass, @count, @sumMs, @maxMs, @buckets)
         ON CONFLICT (minute, route, status_class) DO UPDATE SET
           count = count + excluded.count, sum_ms = sum_ms + excluded.sum_ms,
           max_ms = MAX(max_ms, excluded.max_ms), buckets_json = excluded.buckets_json`,
      );
      let corruptLogged = false;
      db.transaction(() => {
        for (const e of taken.values()) {
          const old = read.get(e.minute, e.route, e.statusClass) as { buckets_json: string } | undefined;
          let buckets = e.buckets;
          if (old) {
            let prev: unknown = null;
            try {
              prev = JSON.parse(old.buckets_json);
            } catch {
              /* treated as zeros below */
            }
            if (Array.isArray(prev) && prev.length === BUCKET_COUNT) {
              buckets = e.buckets.map((n, i) => n + (Number(prev[i]) || 0));
            } else if (!corruptLogged) {
              corruptLogged = true;
              console.error('[request-stats] a stored buckets_json row was unreadable and was restarted from zero');
            }
          }
          upsert.run({ minute: e.minute, route: e.route, statusClass: e.statusClass, count: e.count, sumMs: e.sumMs, maxMs: e.maxMs, buckets: JSON.stringify(buckets) });
        }
      })();
      // Entries recorded while the transaction ran (it is synchronous, so none) are not lost: only the flushed ones go.
      this.entries = new Map([...this.entries].filter(([k]) => !taken.has(k)));
      // A retried flush can write minutes of an hour that was already summed: fold them in.
      try {
        resumHours(db, [...taken.values()].map(e => `${e.minute.slice(0, 13)}:00Z`));
      } catch (err) {
        console.error('[request-stats] hourly re-sum failed:', err instanceof Error ? err.message : 'unknown error');
      }
    } catch (err) {
      console.error('[request-stats] flush failed:', err instanceof Error ? err.message : 'unknown error');
    }
  }

  private flushIntake(): void {
    const { takeIntake, returnIntake, db } = this.deps;
    if (!takeIntake) return;
    let counts: IntakeCounts;
    try {
      counts = takeIntake();
    } catch {
      return;
    }
    if (counts.batchesRejected === 0 && counts.scrubbed === 0) return;
    try {
      const day = localDay(this.now().toISOString(), this.deps.tz ?? 'America/Los_Angeles');
      const upsert = db.prepare(
        `INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, ?, '', ?)
         ON CONFLICT (day, metric, dim) DO UPDATE SET value = value + excluded.value`,
      );
      db.transaction(() => {
        if (counts.batchesRejected > 0) upsert.run(day, INTAKE_REJECTED_METRIC, counts.batchesRejected);
        if (counts.scrubbed > 0) upsert.run(day, INTAKE_SCRUBBED_METRIC, counts.scrubbed);
      })();
    } catch (err) {
      console.error('[request-stats] could not store the intake counters:', err instanceof Error ? err.message : 'unknown error');
      try {
        returnIntake?.(counts);
      } catch {
        /* counts are lost; the log line says so */
      }
    }
  }

  /** Flushes every minute and prunes now and once a day. The timers never keep the process alive. */
  start(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => this.flush(), FLUSH_EVERY_MS);
    this.flushTimer.unref();
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), DAY_MS);
    this.pruneTimer.unref();
  }

  /** Stops the timers and flushes what is pending, so a restart saves the last minute. Safe to call twice. */
  stop(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.flushTimer = null;
    this.pruneTimer = null;
    this.flush();
  }

  /** Deletes request rows older than 30 days, and process-start and job-run markers older than 90. Never throws. */
  prune(): void {
    try {
      const { db } = this.deps;
      const now = this.now();
      const cut = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
      const stats = db.prepare('DELETE FROM api_request_stats WHERE minute < ?').run(cut(REQUEST_STATS_RETENTION_DAYS).slice(0, 16) + 'Z').changes;
      pruneRequestHours(db, cut(REQUEST_STATS_RETENTION_DAYS));
      db.prepare('DELETE FROM process_starts WHERE at < ?').run(cut(MARKER_RETENTION_DAYS));
      db.prepare('DELETE FROM job_runs WHERE at < ?').run(cut(MARKER_RETENTION_DAYS));
      recordJob(db, 'request_stats_prune', `${stats} rows deleted`, now);
    } catch (err) {
      console.error('[request-stats] prune failed:', err instanceof Error ? err.message : 'unknown error');
    }
  }
}

/**
 * The upper edge of the bucket holding the p-th request (p in 0..1), or null with no requests. The overflow bucket has no
 * edge: it answers `maxMs` when the caller has it (the row's max), else the last edge.
 */
export function percentile(edges: readonly number[], buckets: number[], p: number, maxMs?: number): number | null {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const target = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i];
    if (seen >= target) return i < edges.length ? edges[i] : maxMs ?? edges[edges.length - 1];
  }
  return maxMs ?? edges[edges.length - 1];
}
