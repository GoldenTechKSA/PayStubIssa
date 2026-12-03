import type Database from 'better-sqlite3';
import type { AdminCtx } from '../../routes/admin';
import type { AuditRow } from '../auth-service';
import { fitsRawLimit, RAW_EVENT_LIMIT, windowData, type FunnelStage } from '../rollup';
import { rangeBounds, type RangeKey } from '../time';
import type { Delta, OverviewResponse } from '../types';
import { attentionItems } from './attention';
import { listOrders } from './orders';
import { salesSummary } from './sales';
import { sourceRows } from './visitors';

/** Visitor data is kept for 90 days, so these ranges have no visitor figures. */
const VISITOR_RANGES: RangeKey[] = ['today', '7d', '30d', '90d'];

/** Distinct visitors of the given sessions, read from their client events in the window [from, to). */
export function visitorsOfSessions(db: Database.Database, from: string, to: string, sessions: Iterable<string>): Set<string> {
  const ids = [...sessions];
  if (ids.length === 0) return new Set();
  const rows = db
    .prepare(
      `SELECT DISTINCT visitor_id FROM telemetry_events
        WHERE source = 'client' AND visitor_id IS NOT NULL AND ts >= ? AND ts < ? AND session_id IN (SELECT value FROM json_each(?))`,
    )
    .all(from, to, JSON.stringify(ids)) as { visitor_id: string }[];
  return new Set(rows.map(r => r.visitor_id));
}

/**
 * Visitor and funnel figures from the same definitions as the roll-up (`windowData`): a robot is a session whose
 * visit row says so, or, with no visit row, any event of it with a robot's user agent, whatever day that event falls on.
 * A buyer is a visitor of a session that paid (a paid order's earliest [2102], robots left out). A window holding more
 * events than the raw-event limit is not read: the figures come back null and `tooManyVisits` says why.
 */
function visitorFigures(db: Database.Database, ctx: AdminCtx, range: RangeKey) {
  const none = { visitors: null, funnel: null, buyers: 0, visitorCount: 0, buyersBySource: null, tooManyVisits: false };
  if (!VISITOR_RANGES.includes(range)) return none;
  const b = rangeBounds(range, ctx.now(), ctx.tz);
  const limit = ctx.rawEventLimit ?? RAW_EVENT_LIMIT;
  if (!fitsRawLimit(db, b.from!, b.to, limit)) return { ...none, tooManyVisits: true };
  const w = windowData(db, ctx.paypalEnv, b.from!, b.to, {}, { newVisitors: false });
  const prev =
    b.prevFrom === null || b.prevTo === null || !fitsRawLimit(db, b.prevFrom, b.prevTo, limit)
      ? null
      : windowData(db, ctx.paypalEnv, b.prevFrom, b.prevTo, {}, { newVisitors: false, orders: false });
  const visitorCount = w.visitors.size;
  const buyers = visitorsOfSessions(db, b.from!, b.to, w.paidBySession.keys()).size;
  const visitors: Delta = { value: visitorCount, previous: prev ? prev.visitors.size : null };
  const stage = (s: FunnelStage) => w.stages.get(s)!.size;
  const funnel: NonNullable<OverviewResponse['funnel']> = [
    { stage: 'visited', sessions: stage('visited') },
    { stage: 'started', sessions: stage('started') },
    { stage: 'review', sessions: stage('step5') },
    { stage: 'paypal', sessions: stage('paypal') },
    { stage: 'paid', sessions: stage('paid') },
  ];
  const buyersBySource = sourceRows({ sessions: w.sessionsBySource, started: w.startedBySource, orders: w.ordersBySource, revenue: w.revenueBySource })
    .filter(r => r.buyers > 0)
    .sort((x, y) => y.revenueCents - x.revenueCents || (x.source < y.source ? -1 : 1));
  return { visitors, funnel, buyers, visitorCount, buyersBySource, tooManyVisits: false };
}

export function overview(
  db: Database.Database,
  ctx: AdminCtx,
  range: RangeKey,
  extra: { webhookConfigured: boolean; audit: AuditRow[]; databasePath?: string },
): OverviewResponse {
  const sales = salesSummary(db, ctx, range);
  const { visitors, funnel, buyers, visitorCount, buyersBySource, tooManyVisits } = visitorFigures(db, ctx, range);
  const paid = sales.paidOrders.value;
  return {
    range,
    attention: attentionItems(db, ctx, extra),
    revenueCents: sales.grossCents,
    paidOrders: sales.paidOrders,
    visitors,
    tooManyVisits,
    conversion: { rate: visitors !== null && visitorCount > 0 ? buyers / visitorCount : null, buyers, visitors: visitorCount },
    averageOrderCents: paid > 0 ? Math.round(sales.grossCents.value / paid) : null,
    stubsPerOrder: sales.stubsPerOrder,
    refundedCents: sales.refundedCents,
    refundedOrders: sales.refundedOrders,
    revenueByDay: sales.revenueByDay,
    funnel,
    buyersBySource,
    latestOrders: listOrders(db, ctx, { filter: 'all', completedOnly: true }).items.slice(0, 5),
  };
}
