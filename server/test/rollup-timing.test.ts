import { describe, expect, it } from 'vitest';
import { RollupService } from '../src/admin/rollup';
import { openDatabase } from '../src/db';

// Skipped unless ROLLUP_TIMING=1: seeds ~50,000 events over 90 days and prints how long run() takes.
describe.skipIf(!process.env.ROLLUP_TIMING)('rollup timing', () => {
  it('measures run() on 50,000 events', () => {
    const db = openDatabase(':memory:');
    const now = new Date('2026-12-03T20:00:00Z');
    const ins = db.prepare(
      `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, props_json, user_agent)
       VALUES (@ts, @ts, 'client', @v, @s, @code, 'e', 'info', @p, 'Mozilla/5.0 (iPhone) Mobile')`,
    );
    const codes = [1002, 1002, 1101, 1103, 1003];
    db.transaction(() => {
      for (let i = 0; i < 50000; i++) {
        const ts = new Date(now.getTime() - (i / 50000) * 89 * 86400000).toISOString();
        const code = codes[i % codes.length];
        const p = code === 1002 ? '{"path":"/"}' : code === 1003 ? '{"ms":400}' : code === 1103 ? '{"step":1}' : null;
        ins.run({ ts, v: `v${i % 6000}`, s: `s${i % 15000}`, code, p });
      }
    })();
    const t0 = performance.now();
    const days = new RollupService({ db, tz: 'America/Los_Angeles', paypalEnv: 'sandbox', retentionDays: 90, now: () => now }).run();
    const first = performance.now() - t0;
    const r2 = new RollupService({ db, tz: 'America/Los_Angeles', paypalEnv: 'sandbox', retentionDays: 90, now: () => now });
    const t1 = performance.now();
    const steady = new Set(r2.run({ force: true }));
    void steady;
    console.log(`ROLLUP first run: ${days.length} days in ${first.toFixed(0)} ms; forced re-run ${(performance.now() - t1).toFixed(0)} ms`);
    expect(days.length).toBeGreaterThan(80);
  });
});
