import type Database from 'better-sqlite3';
import type { AdminCtx } from '../../routes/admin';
import type { AuditRow } from '../auth-service';
import { windowData, type FunnelStage } from '../rollup';
import { rangeBounds, type RangeKey } from '../time';
import type { Delta, OverviewResponse } from '../types';
import { attentionItems } from './attention';
import { listOrders } from './orders';
import { salesSummary } from './sales';
import { sourceRows } from './visitors';

/** Visitor data is kept for 90 days, so these ranges have no visitor figures. */
const VISITOR_RANGES: RangeKey[] = ['today', '7d', '30d', '90d'];

/** Distinct visitors of the given sessions, read from the events of the window. */
export function visitorsOfSessions(w: ReturnType<typeof windowData>, sessions: Iterable<string>): Set<string> {
  const wanted = new Set(sessions);
  const out = new Set<string>();
  for (const e of w.events) if (e.source === 'client' && e.visitor_id && e.session_id !== null && wanted.has(e.session_id)) out.add(e.visitor_id);
  return out;
}

/**
 * Visitor and funnel figures from the same definitions as the roll-up (`windowData`): a robot is a session whose
 * visit row says so, or, with no visit row, any event of it with a robot's user agent, whatever day that event falls on.
 * A buyer is a visitor of a session that paid (a paid order's earliest [2102], robots left out).
 */
function visitorFigures(db: Database.Database, ctx: AdminCtx, range: RangeKey) {
  if (!VISITOR_RANGES.includes(range)) return { visitors: null, funnel: null, buyers: 0, visitorCount: 0, buyersBySource: null };
  const b = rangeBounds(range, ctx.now(), ctx.tz);
  const w = windowData(db, ctx.paypalEnv, b.from!, b.to, {}, { newVisitors: false });
  const prev = b.prevFrom === null || b.prevTo === null ? null : windowData(db, ctx.paypalEnv, b.prevFrom, b.prevTo, {}, { newVisitors: false, orders: false });
  const visitorCount = w.visitors.size;
  const buyers = visitorsOfSessions(w, w.paidBySession.keys()).size;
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
  return { visitors, funnel, buyers, visitorCount, buyersBySource };
}

export function overview(
  db: Database.Database,
  ctx: AdminCtx,
  range: RangeKey,
  extra: { webhookConfigured: boolean; audit: AuditRow[] },
): OverviewResponse {
  const sales = salesSummary(db, ctx, range);
  const { visitors, funnel, buyers, visitorCount, buyersBySource } = visitorFigures(db, ctx, range);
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
    buyersBySource,
    latestOrders: listOrders(db, ctx, { filter: 'all' }).items.slice(0, 5),
  };
}
