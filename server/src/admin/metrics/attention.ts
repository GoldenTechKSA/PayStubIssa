import type Database from 'better-sqlite3';
import type { OrderRow } from '../../db';
import type { AdminCtx } from '../../routes/admin';
import type { AuditRow } from '../auth-service';
import { isPaid } from '../order-facts';
import { localDay } from '../time';
import { realProbe, storageStats, type StorageProbe } from './storage';
import type { AttentionItem, AttentionLevel } from '../types';
import { disputeWindow } from './sales';
import { notDownloadedSince } from './orders';

export type { AttentionItem, AttentionLevel };

/** Every threshold of the needs-attention panel, in one place. */
export const ATTENTION = {
  disputeDays: 30,
  webhookAttentionDays: 7,
  disputeRate: 0.01,
  /** The rate alert needs this many disputed or reversed orders in its window: one case is already its own item, and at low volume one order alone can pass the rate. */
  disputeRateMinOrders: 2,
  spikeWindowHours: 24,
  spikeMinCount: 3,
  spikeFactor: 3,
  spikeBaselineDays: 14,
  quietHours: 48,
  notDownloadedDays: 7,
  codeExpiryDays: 3,
  signInFailures24h: 5,
  lockoutDays: 7,
  apiErrorRate: 0.05,
  apiErrorMinRequests: 20,
  diskUsedShare: 0.8,
  restartWindowHours: 24,
  /** Starts within this many minutes of the first start of a group are one restart event (a deploy that retried). */
  restartGapMinutes: 5,
  /** This many restart events in the window is a crash loop rather than deploys. */
  restartEvents: 4,
  /** Most start rows read per evaluation; reaching it is itself a crash loop (2,000 starts in 24 hours). */
  restartRowCap: 2000,
} as const;

export { BOT_UA_EXCEPTIONS, BOT_UA_PATTERNS } from '../visit-classify';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const SPIKES: { code: number; what: string }[] = [
  { code: 1404, what: 'PDF download failures' },
  { code: 2103, what: 'Payment capture failures' },
  { code: 1307, what: 'PayPal button failures' },
];

interface Extra {
  webhookConfigured: boolean;
  audit: AuditRow[];
  /** The configured database file; the disk check is skipped without it. */
  databasePath?: string;
  storage?: StorageProbe;
}
type Rule = (db: Database.Database, ctx: AdminCtx, extra: Extra, now: number) => AttentionItem[];

const iso = (ms: number) => new Date(ms).toISOString();
const count = (db: Database.Database, sql: string, params: object) => (db.prepare(sql).get(params) as { n: number }).n;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const disputes: Rule = (db, ctx, _e, now) => {
  const since = iso(now - ATTENTION.disputeDays * DAY_MS);
  const rows = db
    .prepare('SELECT * FROM orders WHERE paypal_env = @env AND (disputed_at >= @since OR reversed_at >= @since) ORDER BY created_at, id')
    .all({ env: ctx.paypalEnv, since }) as OrderRow[];
  return rows
    .filter(r => isPaid(r, ctx.paypalEnv))
    .map(r => {
      const at = [r.disputed_at, r.reversed_at].filter((t): t is string => t !== null && t >= since).sort()[0];
      return {
        level: 'critical' as const,
        key: `dispute:${r.id}`,
        text: `Dispute opened on ${localDay(at, ctx.tz)}, check PayPal's Resolution Center`,
        link: { section: 'orders' as const, orderId: r.id },
      };
    });
};

const webhookAttention: Rule = (db, _c, _e, now) => {
  const n = count(db, 'SELECT COUNT(*) AS n FROM telemetry_events WHERE code = 2108 AND ts >= @since', {
    since: iso(now - ATTENTION.webhookAttentionDays * DAY_MS),
  });
  return n === 0
    ? []
    : [{ level: 'critical', key: 'webhook-attention', text: `PayPal reported something that needs a look (${plural(n, 'event')} in the last 7 days)`, link: { section: 'operations' } }];
};

const disputeRate: Rule = (db, ctx) => {
  const { rate, flaggedOrders } = disputeWindow(db, ctx);
  return rate !== null && rate >= ATTENTION.disputeRate && flaggedOrders >= ATTENTION.disputeRateMinOrders
    ? [{ level: 'critical', key: 'dispute-rate', text: `The dispute rate is ${(rate * 100).toFixed(1)}%, at or above ${(ATTENTION.disputeRate * 100).toFixed(1)}%`, link: { section: 'sales' } }]
    : [];
};

/** Whether a code is spiking: more than the minimum in the last 24 hours and over the factor times the daily average of the baseline fortnight before. */
export function spikeOf(db: Database.Database, code: number, now: number): { recent: number; spike: boolean } {
  const windowStart = now - ATTENTION.spikeWindowHours * HOUR_MS;
  const baselineStart = windowStart - ATTENTION.spikeBaselineDays * DAY_MS;
  const recent = count(db, 'SELECT COUNT(*) AS n FROM telemetry_events WHERE code = @code AND ts >= @from AND ts <= @to', {
    code,
    from: iso(windowStart),
    to: iso(now),
  });
  if (recent <= ATTENTION.spikeMinCount) return { recent, spike: false };
  const before = count(db, 'SELECT COUNT(*) AS n FROM telemetry_events WHERE code = @code AND ts >= @from AND ts < @to', {
    code,
    from: iso(baselineStart),
    to: iso(windowStart),
  });
  return { recent, spike: recent > (ATTENTION.spikeFactor * before) / ATTENTION.spikeBaselineDays };
}

const spikes: Rule = (db, _c, _e, now) => {
  const out: AttentionItem[] = [];
  for (const { code, what } of SPIKES) {
    const { recent, spike } = spikeOf(db, code, now);
    if (spike) out.push({ level: 'serious', key: `spike:${code}`, text: `${what}: ${recent} in the last 24 hours`, link: { section: 'operations' } });
  }
  return out;
};

const quiet: Rule = (db, ctx, _e, now) => {
  const windowStart = now - ATTENTION.quietHours * HOUR_MS;
  const sale = "status = 'COMPLETED' AND paypal_env = @env AND corrects_order_id IS NULL AND captured_at";
  const recent = count(db, `SELECT COUNT(*) AS n FROM orders WHERE ${sale} >= @from AND ${sale} <= @to`, {
    env: ctx.paypalEnv,
    from: iso(windowStart),
    to: iso(now),
  });
  if (recent > 0) return [];
  const before = count(db, `SELECT COUNT(*) AS n FROM orders WHERE ${sale} >= @from AND ${sale} < @to`, {
    env: ctx.paypalEnv,
    from: iso(windowStart - ATTENTION.spikeBaselineDays * DAY_MS),
    to: iso(windowStart),
  });
  return before / ATTENTION.spikeBaselineDays >= 1
    ? [{ level: 'serious', key: 'no-orders', text: 'No completed order in the last 48 hours, after a fortnight of at least one a day', link: { section: 'sales' } }]
    : [];
};

const webhookMissing: Rule = (_d, _c, extra) =>
  extra.webhookConfigured
    ? []
    : [{ level: 'serious', key: 'webhook-missing', text: 'PayPal webhooks are not set up, so refunds and disputes will not reach the ledger', link: { section: 'operations' } }];

const webhookRejected: Rule = (db, _c, _e, now) => {
  const n = count(db, 'SELECT COUNT(*) AS n FROM telemetry_events WHERE code = 2107 AND ts >= @since', {
    since: iso(now - ATTENTION.webhookAttentionDays * DAY_MS),
  });
  return n === 0
    ? []
    : [{ level: 'serious', key: 'webhook-rejected', text: `A webhook was rejected for a bad signature (${plural(n, 'time')} in the last 7 days)`, link: { section: 'operations' } }];
};

const notDownloaded: Rule = (db, ctx, _e, now) => {
  const rows = notDownloadedSince(db, ctx, iso(now - ATTENTION.notDownloadedDays * DAY_MS));
  if (rows.length === 0) return [];
  return [
    {
      level: 'warning',
      key: 'not-downloaded',
      text: `${plural(rows.length, 'order')} paid in the last 7 days and never printed or downloaded`,
      link: { section: 'orders', ...(rows.length === 1 ? { orderId: rows[0].id } : {}) },
    },
  ];
};

const codeExpiring: Rule = (db, _c, _e, now) => {
  const n = count(db, 'SELECT COUNT(*) AS n FROM correction_codes WHERE used_at IS NULL AND expires_at > @now AND expires_at <= @until', {
    now: iso(now),
    until: iso(now + ATTENTION.codeExpiryDays * DAY_MS),
  });
  return n === 0
    ? []
    : [{ level: 'warning', key: 'code-expiring', text: `${plural(n, 'correction code')} unused and expiring within 3 days`, link: { section: 'orders' } }];
};

const signIns: Rule = (_d, _c, extra, now) => {
  const out: AttentionItem[] = [];
  const failed = extra.audit.filter(a => a.event === 'login_failed' && a.at >= iso(now - DAY_MS)).length;
  if (failed >= ATTENTION.signInFailures24h) {
    out.push({ level: 'warning', key: 'sign-in-failures', text: `${failed} failed admin sign-ins in the last 24 hours`, link: { section: 'operations' } });
  }
  const locked = extra.audit.filter(a => a.event === 'locked_out' && a.at >= iso(now - ATTENTION.lockoutDays * DAY_MS)).length;
  if (locked > 0) {
    out.push({ level: 'warning', key: 'locked-out', text: `Admin sign-in was locked ${plural(locked, 'time')} in the last 7 days`, link: { section: 'operations' } });
  }
  return out;
};

/** More than 5% of the last hour's measured requests ended in a 5xx, out of at least 20. */
const apiErrors: Rule = (db, _c, _e, now) => {
  const r = db
    .prepare("SELECT COALESCE(SUM(count), 0) AS n, COALESCE(SUM(CASE WHEN status_class = '5xx' THEN count ELSE 0 END), 0) AS e FROM api_request_stats WHERE minute >= ? AND minute <= ?")
    .get(iso(now - HOUR_MS).slice(0, 16) + 'Z', iso(now).slice(0, 16) + 'Z') as { n: number; e: number };
  return r.n >= ATTENTION.apiErrorMinRequests && r.e / r.n > ATTENTION.apiErrorRate
    ? [{ level: 'serious', key: 'api-errors', text: `${r.e} of ${plural(r.n, 'request')} in the last hour failed on the server (${((r.e / r.n) * 100).toFixed(1)}%)`, link: { section: 'operations' } }]
    : [];
};

const diskSpace: Rule = (_d, _c, extra) => {
  if (!extra.databasePath) return [];
  const { diskUsedShare } = storageStats(extra.databasePath, extra.storage ?? realProbe);
  return diskUsedShare !== null && diskUsedShare > ATTENTION.diskUsedShare
    ? [{ level: 'warning', key: 'disk-space', text: `The server disk is ${(diskUsedShare * 100).toFixed(0)}% full`, link: { section: 'operations' } }]
    : [];
};

/**
 * Four or more restart events in the last 24 hours. Starts are grouped into events anchored at each group's FIRST
 * start: a start more than 5 minutes after that anchor begins a new event, so five boots in a deploy retry are one
 * event, and a process that crashes every couple of minutes makes a new event every 5 minutes. A working day's
 * deploys (a few events) raise nothing. (`api.restarts` on the Operations response is a different, plain count.)
 */
const restarts: Rule = (db, _c, _e, now) => {
  const rows = db.prepare('SELECT at FROM process_starts WHERE at >= ? AND at <= ? ORDER BY at LIMIT ?').all(iso(now - ATTENTION.restartWindowHours * HOUR_MS), iso(now), ATTENTION.restartRowCap) as { at: string }[];
  if (rows.length >= ATTENTION.restartRowCap) {
    return [{ level: 'warning', key: 'restarts', text: `The server restarted at least ${ATTENTION.restartRowCap} times in the last 24 hours; check the server logs`, link: { section: 'operations' } }];
  }
  let events = 0;
  let groupStart = -Infinity;
  for (const { at } of rows) {
    const t = Date.parse(at);
    if (t - groupStart > ATTENTION.restartGapMinutes * 60000) {
      events++;
      groupStart = t;
    }
  }
  return events >= ATTENTION.restartEvents
    ? [{ level: 'warning', key: 'restarts', text: `The server restarted ${events} separate times in the last 24 hours; check the server logs`, link: { section: 'operations' } }]
    : [];
};

const RULES: [string, Rule][] = [
  ['disputes', disputes],
  ['webhook-attention', webhookAttention],
  ['dispute-rate', disputeRate],
  ['spikes', spikes],
  ['no-orders', quiet],
  ['webhook-missing', webhookMissing],
  ['webhook-rejected', webhookRejected],
  ['not-downloaded', notDownloaded],
  ['code-expiring', codeExpiring],
  ['sign-ins', signIns],
  ['api-errors', apiErrors],
  ['disk-space', diskSpace],
  ['restarts', restarts],
];

const ORDER: Record<AttentionLevel, number> = { critical: 0, serious: 1, warning: 2 };

/** Everything that needs the owner's eye, critical first. One broken check never hides the others. */
export function attentionItems(db: Database.Database, ctx: AdminCtx, extra: Extra): AttentionItem[] {
  const now = ctx.now().getTime();
  const items: AttentionItem[] = [];
  for (const [name, rule] of RULES) {
    try {
      items.push(...rule(db, ctx, extra, now));
    } catch (err) {
      console.error(`[admin] attention rule "${name}" failed`, err);
      items.push({ level: 'serious', key: `rule-error:${name}`, text: `A check could not run: ${name}`, link: null });
    }
  }
  return items.map((item, i) => ({ item, i })).sort((a, b) => ORDER[a.item.level] - ORDER[b.item.level] || a.i - b.i).map(x => x.item);
}
