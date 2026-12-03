import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db';
import { TelemetryService, type IncomingBatch } from '../src/services/telemetry';

const ids = { visitorId: 'v_abcdefghij', sessionId: 's_abcdefghij' };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const visit = (props: Record<string, any>, ts = Date.parse('2026-12-02T03:30:00Z')) =>
  ({ code: 1006, name: 'visit.started', level: 'info' as const, ts, props });

function boot(now?: () => Date) {
  const db = openDatabase(':memory:');
  const svc = new TelemetryService({ db, enabled: true, retentionDays: 90, timeZone: 'America/Los_Angeles', now, out: () => {} });
  return { db, svc };
}
const batch = (events: any[], sessionId = ids.sessionId): IncomingBatch => ({ v: 1, visitorId: ids.visitorId, sessionId, events });
const visits = (db: Database.Database) => db.prepare('SELECT * FROM telemetry_visits').all() as any[];

describe('migration 6', () => {
  it('keeps existing data and adds two empty tables', () => {
    const db = new Database(':memory:');
    // Build a version-5 database by hand: run migrations, then drop the new tables and rewind.
    const full = openDatabase(':memory:');
    const ddl = (full.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT IN ('telemetry_visits','daily_stats','telemetry_visits_day','api_request_stats','process_starts','job_runs','job_runs_job','api_request_hourly')").all() as any[]);
    for (const r of ddl) db.exec(r.sql);
    db.exec('INSERT INTO schema_version (version) VALUES (5)');
    const present = (n: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(n);
    expect(present('telemetry_visits')).toBe(false);
    expect(present('daily_stats')).toBe(false);
    db.prepare(
      `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level) VALUES ('2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','client','v','s',1001,'x','info')`,
    ).run();
    expect(db.prepare('SELECT count(*) n FROM orders').get()).toEqual({ n: 0 });
    db.prepare(`INSERT INTO admin_state (key, value) VALUES ('k','v')`).run();
    // An order row: copy a minimal valid one using the column list.
    const cols = (db.prepare('PRAGMA table_info(orders)').all() as any[]).filter(c => c.notnull && c.dflt_value == null && !c.pk);
    const vals: Record<string, any> = { status: 'COMPLETED', paypal_env: 'sandbox', currency: 'USD' };
    const names = ['id', ...cols.map(c => c.name)];
    const params = names.map(n => (n === 'id' ? 'ord1' : (vals[n] ?? (/INT/i.test(cols.find(c => c.name === n).type) ? 1 : 'x'))));
    db.prepare(`INSERT INTO orders (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...params);

    // Applying the real migration code path: reopen through the service of openDatabase on a file.
    const dump = db.serialize();
    db.close();
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig6-'));
    const f = path.join(dir, 'x.sqlite');
    fs.writeFileSync(f, dump);
    const migrated = openDatabase(f);
    expect((migrated.prepare('SELECT version FROM schema_version').get() as any).version).toBe(9);
    expect(migrated.prepare('SELECT count(*) n FROM orders').get()).toEqual({ n: 1 });
    expect(migrated.prepare('SELECT count(*) n FROM telemetry_events').get()).toEqual({ n: 1 });
    expect(migrated.prepare('SELECT count(*) n FROM telemetry_visits').get()).toEqual({ n: 0 });
    expect(migrated.prepare('SELECT count(*) n FROM daily_stats').get()).toEqual({ n: 0 });
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('[1006] visit rows', () => {
  it('creates one row with source, device, local day and no bot flag', () => {
    const { db, svc } = boot();
    svc.ingest(
      batch([visit({ referrerHost: 'l.facebook.com', utmSource: 'Reddit', utmMedium: 'cpc', utmCampaign: 'fall', landingPath: '/offers', automated: false })]),
      IPHONE,
    );
    const rows = visits(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: ids.sessionId,
      visitor_id: ids.visitorId,
      started_at: '2026-12-02T03:30:00.000Z',
      local_day: '2026-12-01',
      referrer_host: 'l.facebook.com',
      source: 'campaign:reddit',
      utm_source: 'Reddit',
      utm_medium: 'cpc',
      utm_campaign: 'fall',
      landing_path: '/offers',
      device: 'phone',
      is_bot: 0,
    });
    expect(db.prepare('SELECT count(*) n FROM telemetry_events').get()).toEqual({ n: 1 });
  });

  it('flags a bot user agent or automated: true', () => {
    const { db, svc } = boot();
    svc.ingest(batch([visit({})], 's_bot1aaaaaa'), GOOGLEBOT);
    svc.ingest(batch([visit({ automated: true })], 's_bot2aaaaaa'), IPHONE);
    const rows = visits(db);
    expect(rows.map(r => r.is_bot)).toEqual([1, 1]);
    expect(rows[0].source).toBe('direct');
  });

  it('keeps the first row for a session', () => {
    const { db, svc } = boot();
    svc.ingest(batch([visit({ referrerHost: 'www.bing.com' })]), IPHONE);
    svc.ingest(batch([visit({ referrerHost: 'www.google.com' })]), IPHONE);
    const rows = visits(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('bing');
  });

  it('stores bad props as null and still stores the batch', () => {
    const { db, svc } = boot();
    const r = svc.ingest(
      batch([
        visit({ referrerHost: 'a'.repeat(300), utmSource: 'bad source', utmMedium: 5, landingPath: '/x?email=a@b.c' }),
        { code: 1103, name: 'wizard.step.completed', level: 'info', ts: Date.now(), props: { step: 1 } },
      ]),
      IPHONE,
    );
    expect(r.stored).toBe(2);
    const row = visits(db)[0];
    expect(row).toMatchObject({ referrer_host: null, source: 'direct', utm_source: null, utm_medium: null, landing_path: null });
    expect(db.prepare('SELECT count(*) n FROM telemetry_events').get()).toEqual({ n: 2 });
  });

  it('rejects path forms that are not paths', () => {
    const { db, svc } = boot();
    svc.ingest(batch([visit({ landingPath: 'offers' })], 's_p1aaaaaaaa'), IPHONE);
    svc.ingest(batch([visit({ landingPath: '/a#b' })], 's_p2aaaaaaaa'), IPHONE);
    svc.ingest(batch([visit({ landingPath: '/' + 'a'.repeat(200) })], 's_p3aaaaaaaa'), IPHONE);
    svc.ingest(batch([visit({ landingPath: '/create' })], 's_p4aaaaaaaa'), IPHONE);
    expect(visits(db).map(r => r.landing_path)).toEqual([null, null, null, '/create']);
  });

  it('never fails the batch when props are absent or odd', () => {
    const { db, svc } = boot();
    const r = svc.ingest(batch([{ code: 1006, name: 'visit.started', level: 'info', ts: Date.now() }]), undefined);
    expect(r.stored).toBe(1);
    expect(visits(db)[0]).toMatchObject({ device: 'unknown', is_bot: 0, source: 'direct' });
  });

  it('still stores the events when the visit row cannot be written', () => {
    const { db, svc } = boot();
    db.exec('DROP TABLE telemetry_visits');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = svc.ingest(batch([visit({ referrerHost: 'www.bing.com' })]), IPHONE);
    expect(r.stored).toBe(1);
    expect(db.prepare('SELECT count(*) n FROM telemetry_events').get()).toEqual({ n: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('bing');
    warn.mockRestore();
  });

  it('prune removes visits past retention', () => {
    let now = new Date('2026-12-02T12:00:00Z');
    const { db, svc } = boot(() => now);
    svc.ingest(batch([visit({}, now.getTime())], 's_old1aaaaaa'), IPHONE);
    now = new Date('2027-03-10T12:00:00Z');
    svc.ingest(batch([visit({}, now.getTime())], 's_new1aaaaaa'), IPHONE);
    svc.prune();
    expect(visits(db).map(r => r.session_id)).toEqual(['s_new1aaaaaa']);
  });
});

describe('visit rows and a client clock that runs ahead', () => {
  it('never start after their receipt, and are pruned at the retention cutoff', () => {
    const now = new Date('2026-12-02T12:00:00Z');
    const { db, svc } = boot(() => now);
    svc.ingest(batch([visit({ referrerHost: 'example.com' }, Date.parse('2026-12-08T12:00:00Z'))]));
    const row = visits(db)[0];
    expect(row.started_at <= now.toISOString()).toBe(true);
    expect(row.local_day).toBe('2026-12-02');
    const later = new Date(now.getTime() + 91 * 86400000);
    const late = new TelemetryService({ db, enabled: true, retentionDays: 90, timeZone: 'America/Los_Angeles', now: () => later, out: () => {} });
    late.prune();
    expect(visits(db)).toHaveLength(0);
  });
});

describe('numeric campaign tags', () => {
  it('reach the event and the visit row with no [2003] line; an email-shaped tag is still redacted', () => {
    const db = openDatabase(':memory:');
    const lines: string[] = [];
    const svc = new TelemetryService({ db, enabled: true, retentionDays: 90, timeZone: 'America/Los_Angeles', out: l => lines.push(l) });
    const r = svc.ingest(batch([visit({ landingPath: '/', utmSource: 'google', utmMedium: 'cpc', utmCampaign: '21034567890' })]), IPHONE);
    expect(r.scrubbed).toEqual([]);
    expect(lines.some(l => l.includes('[2003]'))).toBe(false);
    const row = visits(db)[0];
    expect([row.utm_campaign, row.source]).toEqual(['21034567890', 'campaign:google']);
    expect(JSON.parse((db.prepare('SELECT props_json FROM telemetry_events').get() as any).props_json).utmCampaign).toBe('21034567890');

    const r2 = svc.ingest(batch([visit({ landingPath: '/', utmSource: 'jane@example.com' })], 's_otherone123'), IPHONE);
    expect(r2.scrubbed).toEqual(['utmSource:value']);
    expect(lines.some(l => l.includes('[2003]'))).toBe(true);
    const second = visits(db).find(v => v.session_id === 's_otherone123');
    expect([second.utm_source, second.source]).toEqual([null, 'direct']);
  });
});
