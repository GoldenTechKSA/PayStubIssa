import type Database from 'better-sqlite3';

export type JobName = 'telemetry_prune' | 'orders_prune' | 'rollup' | 'request_stats_prune';

/**
 * Notes that a background job ran (the Operations page shows the last time of each). Never throws: a failing
 * write is one log line with the error message only, so a prune, a roll-up or boot is never cost by its own marker.
 */
export function recordJob(db: Database.Database, job: JobName, detail?: string, now: Date = new Date()): void {
  try {
    db.prepare('INSERT INTO job_runs (job, at, detail) VALUES (?, ?, ?)').run(job, now.toISOString(), detail ?? null);
  } catch (err) {
    console.error('[job-runs] could not record a job run:', err instanceof Error ? err.message : 'unknown error');
  }
}

/** The latest run of a job, or null. */
export function lastJob(db: Database.Database, job: string): { at: string; detail: string | null } | null {
  const row = db.prepare('SELECT at, detail FROM job_runs WHERE job = ? ORDER BY at DESC, id DESC LIMIT 1').get(job) as
    | { at: string; detail: string | null }
    | undefined;
  return row ?? null;
}

/** One row per boot. Never throws. */
export function recordProcessStart(db: Database.Database, now: Date = new Date()): void {
  try {
    db.prepare('INSERT OR IGNORE INTO process_starts (at) VALUES (?)').run(now.toISOString());
  } catch (err) {
    console.error('[job-runs] could not record the process start:', err instanceof Error ? err.message : 'unknown error');
  }
}

/**
 * Wraps the roll-up so a run that wrote at least one day leaves a `rollup` marker; a run the hourly gate skipped
 * (or one with nothing to write) leaves none. The wrapped `run` returns what the original returned.
 */
export function withRollupMarker(
  rollup: { run: (opts?: { force?: boolean }) => string[] },
  db: Database.Database,
  now: () => Date = () => new Date(),
): { run: (opts?: { force?: boolean }) => string[] } {
  return {
    run: opts => {
      const days = rollup.run(opts);
      if (days.length > 0) recordJob(db, 'rollup', `${days.length} day${days.length === 1 ? '' : 's'} written`, now());
      return days;
    },
  };
}
