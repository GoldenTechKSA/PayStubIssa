import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RollupService } from '../src/admin/rollup';
import { openDatabase } from '../src/db';

// Skipped unless ROLLUP_TIMING=1: an on-disk database with ROLLUP_EVENTS (default 1,000,000) events over 90 days;
// prints how long the first (backfill) run and a steady-state run take.
describe.skipIf(!process.env.ROLLUP_TIMING)('rollup timing', () => {
  it('measures run() on a large on-disk table', () => {
    const total = Number(process.env.ROLLUP_EVENTS ?? 1_000_000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollup-timing-'));
    const db = openDatabase(path.join(dir, 'x.sqlite'));
    const now = new Date('2026-12-03T20:00:00Z');
    const ins = db.prepare(
      `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, props_json, user_agent)
       VALUES (@ts, @ts, 'client', @v, @s, @code, 'e', 'info', @p, 'Mozilla/5.0 (iPhone) Mobile')`,
    );
    const codes = [1002, 1002, 1101, 1103, 1003];
    db.transaction(() => {
      for (let i = 0; i < total; i++) {
        const ts = new Date(now.getTime() - (i / total) * 89 * 86400000).toISOString();
        const code = codes[i % codes.length];
        const p = code === 1002 ? '{"path":"/"}' : code === 1003 ? '{"ms":400}' : code === 1103 ? '{"step":1}' : null;
        ins.run({ ts, v: `v${i % (total / 8)}`, s: `s${i % (total / 3)}`, code, p });
      }
    })();
    const clock = { t: now };
    const svc = new RollupService({ db, tz: 'America/Los_Angeles', paypalEnv: 'sandbox', retentionDays: 90, now: () => clock.t });
    const t0 = performance.now();
    const days = svc.run();
    const first = performance.now() - t0;
    clock.t = new Date(now.getTime() + 2 * 3600000);
    const t1 = performance.now();
    svc.run();
    const steady = performance.now() - t1;
    const t2 = performance.now();
    svc.run({ force: true });
    const forced = performance.now() - t2;
    console.log(`ROLLUP ${total} events: first run ${days.length} days in ${first.toFixed(0)} ms; hourly run ${steady.toFixed(0)} ms; forced run (adds the month figures) ${forced.toFixed(0)} ms`);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(days.length).toBeGreaterThan(80);
  }, 600000);
});
