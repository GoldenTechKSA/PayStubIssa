import type Database from 'better-sqlite3';
import { S, formatLine, type Level, type SiteCode } from '../telemetry/codes';
import { deviceOf, isBotUa, sourceOf } from '../admin/visit-classify';
import { PRUNED_THROUGH_KEY } from '../admin/rollup';
import { localDay } from '../admin/time';
import { recordJob } from '../admin/job-runs';
import { scrubProps, type Props } from '../telemetry/scrub';

export interface TelemetryIds {
  sessionId?: string;
  visitorId?: string;
}

export interface IncomingEvent {
  code: number;
  name: string;
  level: Level;
  /** Client clock, milliseconds since the epoch. */
  ts: number;
  props?: Props;
}

export interface IncomingBatch {
  v: 1;
  visitorId: string;
  sessionId: string;
  events: IncomingEvent[];
}

export interface TelemetryServiceDeps {
  db: Database.Database;
  /** false = accept batches and discard them (kill switch). */
  enabled: boolean;
  retentionDays: number;
  /** Hard ceiling on stored rows; prune() deletes the oldest beyond it. */
  maxRows?: number;
  /** IANA zone for the visit's local day; defaults to the admin default. index.ts passes ADMIN_TIMEZONE. */
  timeZone?: string;
  now?: () => Date;
  /** Runs at the top of every prune, before anything is deleted (the daily roll-up). A throw is logged and the prune goes on. */
  beforePrune?: () => void;
  /** Where console lines go; defaults to console.log/warn/error by level. */
  out?: (line: string, level: Level) => void;
}

const VISIT_STARTED = 1006;
const DEFAULT_TIME_ZONE = 'America/Los_Angeles';
const HOST_RE = /^[a-z0-9.-]{1,100}$/;
const UTM_RE = /^[A-Za-z0-9_.-]{1,64}$/;
// Starts with /, no ? # @, and no scrubber placeholder (brackets): plain path characters only.
const PATH_RE = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:%/]*$/;
const checked = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);
const pathOf = (v: unknown): string | null =>
  typeof v === 'string' && v.length <= 200 && PATH_RE.test(v) ? v : null;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Only payment milestones (21xx) are persisted; intake (20xx) and admin (22xx) lines are stdout only. */
const PERSISTED_SERVER_CODE_MIN = 2100;
const PERSISTED_SERVER_CODE_MAX = 2199;
const USER_AGENT_MAX = 256;
const DEFAULT_MAX_ROWS = 2_000_000;
/** How many accepted batches between opportunistic prunes (the daily timer is the backstop). */
const PRUNE_EVERY_BATCHES = 1000;

const defaultOut = (line: string, level: Level): void => {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

export class TelemetryService {
  private readonly now: () => Date;
  private readonly out: (line: string, level: Level) => void;
  private readonly insert: Database.Statement;
  private readonly insertVisit: Database.Statement;
  private readonly insertMany: Database.Transaction<(rows: InsertRow[], visits: VisitRow[]) => void>;
  private pruneTimer: NodeJS.Timeout | null = null;
  private batchesSincePrune = 0;
  private intake = { batchesRejected: 0, scrubbed: 0 };

  constructor(private readonly deps: TelemetryServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.out = deps.out ?? defaultOut;
    this.insert = deps.db.prepare(
      `INSERT INTO telemetry_events (received_at, ts, source, visitor_id, session_id, code, name, level, props_json, user_agent)
       VALUES (@received_at, @ts, @source, @visitor_id, @session_id, @code, @name, @level, @props_json, @user_agent)`,
    );
    this.insertVisit = deps.db.prepare(
      `INSERT OR IGNORE INTO telemetry_visits
         (session_id, visitor_id, started_at, local_day, referrer_host, source, utm_source, utm_medium, utm_campaign, landing_path, device, is_bot)
       VALUES (@session_id, @visitor_id, @started_at, @local_day, @referrer_host, @source, @utm_source, @utm_medium, @utm_campaign, @landing_path, @device, @is_bot)`,
    );
    this.insertMany = deps.db.transaction((rows: InsertRow[], visits: VisitRow[]) => {
      for (const row of rows) this.insert.run(row);
      for (const v of visits) {
        try {
          this.insertVisit.run(v);
        } catch {
          // A visit row is an extra; the batch's events still go in. Session id only in the log.
          console.warn(`[telemetry] could not store the visit row for ${v.session_id}`);
        }
      }
    });
  }

  /** Scrub and store a client batch in one transaction. */
  ingest(batch: IncomingBatch, userAgent?: string): { stored: number; scrubbed: string[] } {
    const scrubbed: string[] = [];
    if (!this.deps.enabled) return { stored: 0, scrubbed };

    const receivedAt = this.now().toISOString();
    const ua = userAgent ? userAgent.slice(0, USER_AGENT_MAX) : null;
    const visits: VisitRow[] = [];
    const rows: InsertRow[] = batch.events.map(e => {
      const { props, removed } = scrubProps(e.props, e.code);
      scrubbed.push(...removed);
      const ts = new Date(e.ts).toISOString();
      if (e.code === VISIT_STARTED) {
        try {
          // A client clock running ahead must not outlive retention: the visit row never starts after its receipt.
          visits.push(this.visitRow(batch, ts > receivedAt ? receivedAt : ts, props, ua));
        } catch {
          // A visit row is an extra; never let it cost the batch. No props in the log line.
          console.warn(`[telemetry] could not build a visit row for ${batch.sessionId}`);
        }
      }
      return {
        received_at: receivedAt,
        ts,
        source: 'client',
        visitor_id: batch.visitorId,
        session_id: batch.sessionId,
        code: e.code,
        name: e.name,
        level: e.level,
        props_json: props && Object.keys(props).length ? JSON.stringify(props) : null,
        user_agent: ua,
      };
    });
    this.insertMany(rows, visits);
    if (++this.batchesSincePrune >= PRUNE_EVERY_BATCHES) {
      this.batchesSincePrune = 0;
      this.prune();
    }

    if (scrubbed.length) {
      this.log(S.TELEMETRY_SCRUBBED, { keys: scrubbed.join(',') }, { sessionId: batch.sessionId, visitorId: batch.visitorId });
    }
    return { stored: rows.length, scrubbed };
  }

  private visitRow(batch: IncomingBatch, startedAt: string, props: Props | undefined, ua: string | null): VisitRow {
    const p: Record<string, unknown> = props ?? {};
    const referrerHost = checked(p.referrerHost, HOST_RE);
    const utmSource = checked(p.utmSource, UTM_RE);
    return {
      session_id: batch.sessionId,
      visitor_id: batch.visitorId,
      started_at: startedAt,
      local_day: localDay(startedAt, this.deps.timeZone ?? DEFAULT_TIME_ZONE),
      referrer_host: referrerHost,
      source: sourceOf({ referrerHost, utmSource }),
      utm_source: utmSource,
      utm_medium: checked(p.utmMedium, UTM_RE),
      utm_campaign: checked(p.utmCampaign, UTM_RE),
      landing_path: pathOf(p.landingPath),
      device: deviceOf(ua),
      is_bot: isBotUa(ua) || p.automated === true ? 1 : 0,
    };
  }

  /**
   * Emit a server site code: always printed; persisted (source = 'server') only for the
   * 21xx payment milestones and only while telemetry is enabled.
   */
  log(site: SiteCode, props?: Props, ids: TelemetryIds = {}): void {
    this.out(formatLine(site, props), site.level);
    // Counts only (never keys or values); the minute flush in request-stats.ts moves them into daily_stats.
    if (site.code === S.TELEMETRY_BATCH_REJECTED.code) this.intake.batchesRejected += 1;
    else if (site.code === S.TELEMETRY_SCRUBBED.code) this.intake.scrubbed += 1;
    if (!this.deps.enabled || site.code < PERSISTED_SERVER_CODE_MIN || site.code > PERSISTED_SERVER_CODE_MAX) return;
    const ts = this.now().toISOString();
    try {
      this.insert.run({
        received_at: ts,
        ts,
        source: 'server',
        visitor_id: ids.visitorId ?? null,
        session_id: ids.sessionId ?? null,
        code: site.code,
        name: site.name,
        level: site.level,
        props_json: props && Object.keys(props).length ? JSON.stringify(props) : null,
        user_agent: null,
      });
    } catch (err) {
      // This runs on the payment path after money has moved; a telemetry failure must
      // never turn into a failed checkout. The stdout line above already carries the fact.
      console.error(`[telemetry] could not persist ${formatLine(site)}:`, err);
    }
  }

  /** Hands over the intake counts ([2002] rejected batches, [2003] scrubbed batches) and starts again from zero. */
  takeIntakeCounts(): { batchesRejected: number; scrubbed: number } {
    const taken = this.intake;
    this.intake = { batchesRejected: 0, scrubbed: 0 };
    return taken;
  }

  /** Puts counts back (a flush that could not write them). */
  returnIntakeCounts(c: { batchesRejected: number; scrubbed: number }): void {
    this.intake.batchesRejected += c.batchesRejected;
    this.intake.scrubbed += c.scrubbed;
  }

  /** Delete rows received more than `retentionDays` ago. Returns the number deleted. */
  prune(): number {
    try {
      this.deps.beforePrune?.();
    } catch (err) {
      // One line, no event data; the prune still runs.
      console.error('[telemetry] roll-up before prune failed:', err instanceof Error ? err.message : 'unknown error');
    }
    const nowIso = this.now().toISOString();
    const cutoff = new Date(this.now().getTime() - this.deps.retentionDays * DAY_MS).toISOString();
    const maxRows = this.deps.maxRows ?? DEFAULT_MAX_ROWS;
    const countSql = `FROM telemetry_events WHERE id <= (SELECT id FROM telemetry_events ORDER BY id DESC LIMIT 1 OFFSET ?)`;
    const db = this.deps.db;
    let byAge = 0;
    let byCount = 0;
    try {
      db.transaction(() => {
        // The newest event time either delete removes: the roll-up treats days up to it as partly gone. A row whose
        // client clock ran ahead (ts after now) is left out, so the mark can never reach days that have not happened.
        const a = (db.prepare('SELECT MAX(ts) AS t FROM telemetry_events WHERE received_at < ? AND ts <= ?').get(cutoff, nowIso) as { t: string | null }).t;
        const b = (db.prepare(`SELECT MAX(ts) AS t ${countSql} AND ts <= ?`).get(maxRows, nowIso) as { t: string | null }).t;
        const newest = [a, b].filter((t): t is string => t !== null).sort().pop() ?? null;
        byAge = db.prepare('DELETE FROM telemetry_events WHERE received_at < ?').run(cutoff).changes;
        db.prepare('DELETE FROM telemetry_visits WHERE started_at < ?').run(cutoff);
        byCount = db.prepare(`DELETE ${countSql}`).run(maxRows).changes;
        if (newest !== null) {
          db.prepare(
            `INSERT INTO admin_state (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE excluded.value > admin_state.value`,
          ).run(PRUNED_THROUGH_KEY, newest);
        }
      })();
    } catch (err) {
      // Never into the intake path; no event data in the line.
      console.error('[telemetry] prune failed:', err instanceof Error ? err.message : 'unknown error');
      return 0;
    }
    recordJob(db, 'telemetry_prune', `${byAge + byCount} rows deleted`, this.now());
    return byAge + byCount;
  }

  /** Prune now and once a day after that. The timer never keeps the process alive. */
  startPruneTimer(): void {
    if (this.pruneTimer) return;
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), DAY_MS);
    this.pruneTimer.unref();
  }

  stopPruneTimer(): void {
    if (!this.pruneTimer) return;
    clearInterval(this.pruneTimer);
    this.pruneTimer = null;
  }
}

interface InsertRow {
  received_at: string;
  ts: string;
  source: 'client' | 'server';
  visitor_id: string | null;
  session_id: string | null;
  code: number;
  name: string;
  level: Level;
  props_json: string | null;
  user_agent: string | null;
}

interface VisitRow {
  session_id: string;
  visitor_id: string;
  started_at: string;
  local_day: string;
  referrer_host: string | null;
  source: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  landing_path: string | null;
  device: string;
  is_bot: 0 | 1;
}
