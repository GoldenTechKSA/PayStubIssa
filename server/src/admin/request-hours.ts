import type Database from 'better-sqlite3';

const HOUR_MS = 3600000;
const GRACE_MS = 5 * 60000;
const BUCKETS = 10;
const COLS = Array.from({ length: BUCKETS }, (_, i) => `b${i}`);

/** An hour key has the minute-key shape: 2026-12-03T07:00Z. */
export const hourKey = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString().slice(0, 13) + ':00Z';
const hourMs = (key: string) => Date.parse(key.slice(0, 13) + ':00:00Z');

/**
 * Sums the minute rows of every whole hour that ended at least five minutes ago and has no hourly row yet, into
 * `api_request_hourly` (one statement per day, so each is atomic). A minute row that arrives after its hour was
 * summed (a failed flush retried much later) stays in the minute table but is not counted in the hourly view. A
 * row whose bucket JSON is unreadable is left out of the sum. Returns the number of hourly rows written. Throws on
 * a database error: the caller decides what that means.
 */
export function rollupRequestHours(db: Database.Database, now: Date): number {
  const end = hourMs(hourKey(now.getTime() - GRACE_MS)); // exclusive: the start of the first hour not yet final
  const last = (db.prepare('SELECT MAX(hour) AS h FROM api_request_hourly').get() as { h: string | null }).h;
  let from: number;
  if (last !== null) from = hourMs(last) + HOUR_MS;
  else {
    const first = (db.prepare('SELECT MIN(minute) AS m FROM api_request_stats').get() as { m: string | null }).m;
    if (first === null) return 0;
    from = hourMs(first);
  }
  const insert = db.prepare(
    `INSERT OR REPLACE INTO api_request_hourly (hour, route, status_class, count, sum_ms, max_ms, ${COLS.join(', ')})
     SELECT substr(minute, 1, 13) || ':00Z', route, status_class, SUM(count), SUM(sum_ms), MAX(max_ms),
            ${COLS.map((_, i) => `SUM(COALESCE(json_extract(buckets_json, '$[${i}]'), 0))`).join(', ')}
       FROM api_request_stats WHERE minute >= @from AND minute < @to AND json_valid(buckets_json)
      GROUP BY substr(minute, 1, 13), route, status_class`,
  );
  let written = 0;
  for (let t = from; t < end; t += 24 * HOUR_MS) {
    const to = Math.min(t + 24 * HOUR_MS, end);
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
