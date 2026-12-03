import type Database from 'better-sqlite3';

const HOUR_MS = 3600000;
const GRACE_MS = 5 * 60000;
const BUCKETS = 10;
const MAX_DAYS_PER_CALL = 2;
const COLS = Array.from({ length: BUCKETS }, (_, i) => `b${i}`);

const SUM_INTO_HOURLY = `INSERT OR REPLACE INTO api_request_hourly (hour, route, status_class, count, sum_ms, max_ms, ${COLS.join(', ')})
     SELECT substr(minute, 1, 13) || ':00Z', route, status_class, SUM(count), SUM(sum_ms), MAX(max_ms),
            ${COLS.map((_, i) => `SUM(CASE WHEN json_valid(buckets_json) THEN COALESCE(json_extract(buckets_json, '$[${i}]'), 0) ELSE 0 END)`).join(', ')}
       FROM api_request_stats WHERE minute >= @from AND minute < @to
      GROUP BY substr(minute, 1, 13), route, status_class`;

/** An hour key has the minute-key shape: 2026-12-03T07:00Z. */
export const hourKey = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString().slice(0, 13) + ':00Z';
const hourMs = (key: string) => Date.parse(key.slice(0, 13) + ':00:00Z');

/**
 * Sums the minute rows of every whole hour that ended at least five minutes ago and has no hourly row yet, into
 * `api_request_hourly` (one statement per day, so each is atomic). A minute row that arrives after its hour was
 * summed is folded in by `resumHours`. A row whose bucket JSON is unreadable adds its count and 5xx but no buckets
 * (the same as the minute reader). Returns the number of hourly rows written. Throws on
 * a database error: the caller decides what that means. At most `maxDays` days of hours are summed per call.
 */
export function rollupRequestHours(db: Database.Database, now: Date, maxDays: number = MAX_DAYS_PER_CALL): number {
  const end = hourMs(hourKey(now.getTime() - GRACE_MS)); // exclusive: the start of the first hour not yet final
  const last = (db.prepare('SELECT MAX(hour) AS h FROM api_request_hourly').get() as { h: string | null }).h;
  // Start at the first minute row at or after the summed part, so a gap of empty days cannot stall the catch-up.
  const after = last !== null ? hourKey(hourMs(last) + HOUR_MS).slice(0, 16) : '';
  const first = (db.prepare('SELECT MIN(minute) AS m FROM api_request_stats WHERE minute >= ?').get(after) as { m: string | null }).m;
  if (first === null) return 0;
  const from = hourMs(first);
  const insert = db.prepare(SUM_INTO_HOURLY);
  let written = 0;
  // At most `maxDays` days per call, so a long backlog is caught up over several flushes; readers combine the
  // summed hours with the minute rows after them, so figures are right meanwhile.
  const stop = Math.min(end, from + maxDays * 24 * HOUR_MS);
  for (let t = from; t < stop; t += 24 * HOUR_MS) {
    const to = Math.min(t + 24 * HOUR_MS, stop);
    written += insert.run({ from: hourKey(t).slice(0, 16), to: hourKey(to).slice(0, 16) }).changes;
  }
  return written;
}

/** Hourly rows older than the cut (an ISO instant). */
export function pruneRequestHours(db: Database.Database, cutIso: string): number {
  return db.prepare('DELETE FROM api_request_hourly WHERE hour < ?').run(cutIso.slice(0, 13) + ':00Z').changes;
}

/** The first minute not covered by hourly rows (a minute key), or null when there are none. */
export function hourlyCoveredUntil(db: Database.Database): string | null {
  const last = (db.prepare('SELECT MAX(hour) AS h FROM api_request_hourly').get() as { h: string | null }).h;
  return last === null ? null : hourKey(hourMs(last) + HOUR_MS);
}

/**
 * Re-sums the given hours (hour keys) that the hourly table already covers: a minute row written after its hour was
 * summed (a failed flush retried later) is thereby counted. Hours at or after the covered-until mark are left for the
 * normal summing. Throws on a database error.
 */
export function resumHours(db: Database.Database, hours: Iterable<string>): void {
  const covered = hourlyCoveredUntil(db);
  if (covered === null) return;
  const insert = db.prepare(SUM_INTO_HOURLY);
  for (const hour of new Set(hours)) {
    if (hour >= covered) continue;
    insert.run({ from: hour.slice(0, 13) + ':00Z', to: hourKey(hourMs(hour) + HOUR_MS) });
  }
}
