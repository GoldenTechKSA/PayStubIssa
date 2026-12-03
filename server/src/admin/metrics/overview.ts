import type Database from 'better-sqlite3';
import type { AdminCtx } from '../../routes/admin';
import type { AuditRow } from '../auth-service';
import { rangeBounds, type RangeKey } from '../time';
import type { Delta, OverviewResponse } from '../types';
import { BOT_UA_EXCEPTIONS, BOT_UA_PATTERNS, attentionItems } from './attention';
import { listOrders } from './orders';
import { salesSummary } from './sales';

/** Visitor data is kept for 90 days, so these ranges have no visitor figures. */
const VISITOR_RANGES: RangeKey[] = ['today', '7d', '30d', '90d'];

const botParams = {
  ...Object.fromEntries(BOT_UA_PATTERNS.map((p, i) => [`bot${i}`, p])),
  ...Object.fromEntries(BOT_UA_EXCEPTIONS.map((x, i) => [`exc${i}`, x])),
};
/** The lower-cased agent with every exception removed, so "Cubot" is not read as "bot". */
const CLEAN_UA = BOT_UA_EXCEPTIONS.reduce((expr, _, i) => `replace(${expr}, @exc${i}, '')`, 'lower(b.user_agent)');
/** True for events whose session has an event from a robot; SQL over `telemetry_events` aliased `e`. */
const NOT_BOT = `(e.session_id IS NULL OR e.session_id NOT IN (
  SELECT b.session_id FROM telemetry_events b
   WHERE b.session_id IS NOT NULL AND b.user_agent IS NOT NULL AND b.ts >= @from AND b.ts < @to
     AND (${BOT_UA_PATTERNS.map((_, i) => `instr(${CLEAN_UA}, @bot${i}) > 0`).join(' OR ')})))`;

const get = (db: Database.Database, sql: string, params: object) => (db.prepare(sql).get({ ...botParams, ...params }) as { n: number }).n;

function visitorsIn(db: Database.Database, from: string, to: string): number {
  return get(
    db,
    `SELECT COUNT(DISTINCT e.visitor_id) AS n FROM telemetry_events e
      WHERE e.source = 'client' AND e.visitor_id IS NOT NULL AND e.ts >= @from AND e.ts < @to AND ${NOT_BOT}`,
    { from, to },
  );
}

function stageSessions(db: Database.Database, from: string, to: string, env: string, where: string): number {
  return get(
    db,
    `SELECT COUNT(DISTINCT e.session_id) AS n FROM telemetry_events e
      WHERE e.session_id IS NOT NULL AND e.ts >= @from AND e.ts < @to AND ${where} AND ${NOT_BOT}`,
    { from, to, env },
  );
}

function visitorFigures(db: Database.Database, ctx: AdminCtx, range: RangeKey) {
  if (!VISITOR_RANGES.includes(range)) return { visitors: null, funnel: null, buyers: 0, visitorCount: 0 };
  const b = rangeBounds(range, ctx.now(), ctx.tz);
  const from = b.from!;
  const stage = (where: string) => stageSessions(db, from, b.to, ctx.paypalEnv, where);
  const paidWhere = `e.code = 2102 AND json_extract(e.props_json, '$.orderId') IN (
    SELECT id FROM orders WHERE status = 'COMPLETED' AND paypal_env = @env AND corrects_order_id IS NULL)`;
  const visitorCount = visitorsIn(db, from, b.to);
  const buyers = get(
    db,
    `SELECT COUNT(DISTINCT e.visitor_id) AS n FROM telemetry_events e
      WHERE e.source = 'client' AND e.visitor_id IS NOT NULL AND e.ts >= @from AND e.ts < @to AND ${NOT_BOT}
        AND e.session_id IN (SELECT p.session_id FROM telemetry_events p
                              WHERE p.session_id IS NOT NULL AND p.ts >= @from AND p.ts < @to AND p.code = 2102
                                AND json_extract(p.props_json, '$.orderId') IN (
                                  SELECT id FROM orders WHERE status = 'COMPLETED' AND paypal_env = @env AND corrects_order_id IS NULL))`,
    { from, to: b.to, env: ctx.paypalEnv },
  );
  const visitors: Delta = {
    value: visitorCount,
    previous: b.prevFrom === null || b.prevTo === null ? null : visitorsIn(db, b.prevFrom, b.prevTo),
  };
  const funnel: NonNullable<OverviewResponse['funnel']> = [
    { stage: 'visited', sessions: stage("e.source = 'client'") },
    { stage: 'started', sessions: stage('e.code = 1101') },
    { stage: 'review', sessions: stage("e.code = 1103 AND json_extract(e.props_json, '$.step') = 4") },
    { stage: 'paypal', sessions: stage('e.code = 1302') },
    { stage: 'paid', sessions: stage(paidWhere) },
  ];
  return { visitors, funnel, buyers, visitorCount };
}

export function overview(
  db: Database.Database,
  ctx: AdminCtx,
  range: RangeKey,
  extra: { webhookConfigured: boolean; audit: AuditRow[] },
): OverviewResponse {
  const sales = salesSummary(db, ctx, range);
  const { visitors, funnel, buyers, visitorCount } = visitorFigures(db, ctx, range);
  const paid = sales.paidOrders.value;
  return {
    range,
    attention: attentionItems(db, ctx, extra),
    revenueCents: sales.grossCents,
    paidOrders: sales.paidOrders,
    visitors,
    conversion: { rate: visitors !== null && visitorCount > 0 ? buyers / visitorCount : null, buyers, visitors: visitorCount },
    averageOrderCents: paid > 0 ? Math.round(sales.grossCents.value / paid) : null,
    stubsPerOrder: sales.stubsPerOrder,
    refundedCents: sales.refundedCents,
    refundedOrders: sales.refundedOrders,
    revenueByDay: sales.revenueByDay,
    funnel,
    latestOrders: listOrders(db, ctx, { filter: 'all' }).items.slice(0, 5),
  };
}
