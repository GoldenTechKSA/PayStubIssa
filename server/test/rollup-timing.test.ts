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

// Skipped unless VISITORS_TIMING=1: an on-disk database with VISITORS_EVENTS (default 200,000) events over 90 days
// and visit rows for a third of the sessions; prints how long a Visitors 90d call takes.
describe.skipIf(!process.env.VISITORS_TIMING)('visitors timing', () => {
  it('measures visitorsSummary(90d) on a large on-disk table', async () => {
    const { visitorsSummary } = await import('../src/admin/metrics/visitors');
    const total = Number(process.env.VISITORS_EVENTS ?? 200_000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visitors-timing-'));
    const db = openDatabase(path.join(dir, 'x.sqlite'));
    const now = new Date('2026-12-03T20:00:00Z');
    const ins = db.prepare(
      `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, props_json, user_agent)
       VALUES (@ts, @ts, 'client', @v, @s, @code, 'e', 'info', @p, 'Mozilla/5.0 (iPhone) Mobile')`,
    );
    const visit = db.prepare(
      `INSERT OR IGNORE INTO telemetry_visits (session_id, visitor_id, started_at, local_day, referrer_host, source, utm_source, utm_medium, utm_campaign, landing_path, device, is_bot)
       VALUES (@s, @v, @ts, '2026-11-01', NULL, @src, NULL, NULL, NULL, '/', 'phone', 0)`,
    );
    const codes = [1002, 1002, 1101, 1103, 1003];
    db.transaction(() => {
      for (let i = 0; i < total; i++) {
        const ts = new Date(now.getTime() - (i / total) * 89 * 86400000).toISOString();
        const code = codes[i % codes.length];
        const p = code === 1002 ? '{"path":"/"}' : code === 1003 ? '{"ms":400}' : code === 1103 ? '{"step":1}' : null;
        const v = `v${i % (total / 8)}`;
        const s = `s${i % (total / 3)}`;
        ins.run({ ts, v, s, code, p });
        if (i % 3 === 0) visit.run({ s, v, ts, src: ['google', 'direct', 'campaign:spring'][i % 9 === 0 ? 0 : i % 2] });
      }
    })();
    const ctx = { tz: 'America/Los_Angeles', paypalEnv: 'sandbox' as const, tiers: [], now: () => now };
    const runs: number[] = [];
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      visitorsSummary(db, ctx, '90d', {});
      runs.push(performance.now() - t0);
    }
    const mem = process.memoryUsage().heapUsed / 1e6;
    console.log(`VISITORS 90d over ${total} events: ${runs.map(r => r.toFixed(0)).join(' / ')} ms; heap after ${mem.toFixed(0)} MB`);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(runs.length).toBe(3);
  }, 600000);
});
