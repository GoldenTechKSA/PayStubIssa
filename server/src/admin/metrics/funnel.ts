import type Database from 'better-sqlite3';
import type { AdminCtx } from '../../routes/admin';
import { fitsRawLimit, FUNNEL_STAGES, RAW_EVENT_LIMIT, RangeTooLargeError, windowData, type EventRow, type FunnelStage } from '../rollup';
import { rangeBounds } from '../time';
import type { FunnelResponse } from '../types';
import type { VisitFilter } from './visitors';

const WIZARD_STEPS = [0, 1, 2, 3, 4, 5];
const PLACEMENT_RE = /^[a-z0-9_]{1,32}$/;
const PLACEMENT_LABELS: Record<string, string> = { hero: 'Bundle button, top of the home page', pricing_card: 'Bundle button, price card' };

const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const intIn = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : null);

/** The biggest share lost between neighbouring stages, leaving out visited to started (most visitors never mean to start). */
function biggestLoss(stages: FunnelResponse['stages']): FunnelResponse['biggestLoss'] {
  let best: NonNullable<FunnelResponse['biggestLoss']> | null = null;
  let bestShare = 0;
  for (let i = 1; i < stages.length; i++) {
    const from = stages[i - 1];
    const to = stages[i];
    if (from.stage === 'visited' || from.sessions <= 0) continue;
    const lost = from.sessions - to.sessions;
    if (lost <= 0) continue;
    const share = lost / from.sessions;
    if (share > bestShare) {
      bestShare = share;
      best = { from: from.stage, to: to.stage, lost, of: from.sessions };
    }
  }
  return best;
}

export function funnelSummary(
  db: Database.Database,
  ctx: AdminCtx,
  range: '7d' | '30d' | '90d',
  filter: VisitFilter,
  compare: boolean,
): FunnelResponse {
  const b = rangeBounds(range, ctx.now(), ctx.tz);
  const limit = ctx.rawEventLimit ?? RAW_EVENT_LIMIT;
  if (!fitsRawLimit(db, b.from!, b.to, limit)) throw new RangeTooLargeError();

  // Timings and clicks come from the same one pass over the (robot-free, filtered) events, which are in time order.
  const firstEntered = new Map<string, number>();
  const draftRestored = new Set<string>();
  const paidAt = new Map<string, number>();
  const shown = new Map<string, number>(); // `${session}|${step}` -> ts of the first view
  const stepSeconds = new Map<number, number[]>();
  const wentBack = new Map<number, Set<string>>();
  const checkoutSessions = { cancelled: new Set<string>(), failed: new Set<string>(), couponApplied: new Set<string>(), couponRejected: new Set<string>() };
  const clicks = new Map<string, { label: string; clicks: number; sessions: Set<string> }>();
  const click = (k: string, label: string, sid: string | null) => {
    const c = clicks.get(k) ?? { label, clicks: 0, sessions: new Set<string>() };
    c.clicks += 1;
    if (sid) c.sessions.add(sid);
    clicks.set(k, c);
  };
  const done = new Set<string>(); // `${session}|${step}` already timed

  const onEvent = (e: EventRow, p: Record<string, unknown>) => {
    const sid = e.session_id;
    switch (e.code) {
      case 1101:
        if (sid) {
          if (!firstEntered.has(sid)) firstEntered.set(sid, Date.parse(e.ts));
          if (p.draftRestored === true) draftRestored.add(sid);
        }
        break;
      case 1102: {
        const step = intIn(p.step, 0, 5);
        if (sid && step !== null && !shown.has(`${sid}|${step}`)) shown.set(`${sid}|${step}`, Date.parse(e.ts));
        break;
      }
      case 1103: {
        const step = intIn(p.step, 0, 5);
        const k = `${sid}|${step}`;
        const at = shown.get(k);
        const ms = Date.parse(e.ts);
        if (sid && step !== null && at !== undefined && !done.has(k) && ms >= at) {
          done.add(k);
          if (!stepSeconds.has(step)) stepSeconds.set(step, []);
          stepSeconds.get(step)!.push((ms - at) / 1000);
        }
        break;
      }
      case 1104: {
        const step = intIn(p.step, 0, 5);
        if (sid && step !== null) {
          if (!wentBack.has(step)) wentBack.set(step, new Set());
          wentBack.get(step)!.add(sid);
        }
        break;
      }
      case 1004: {
        const n = intIn(p.stubCount, 1, 1000);
        if (n !== null) click(`tier:${n}`, `Offer card from ${n} stub${n === 1 ? '' : 's'}`, sid);
        break;
      }
      case 1005: {
        const placement = typeof p.placement === 'string' && PLACEMENT_RE.test(p.placement) ? p.placement : 'other';
        click(`bundle:${placement}`, PLACEMENT_LABELS[placement] ?? `Bundle button, ${placement}`, sid);
        break;
      }
      case 1305:
        if (sid) checkoutSessions.failed.add(sid);
        break;
      case 1306:
        if (sid) checkoutSessions.cancelled.add(sid);
        break;
      case 1309:
        if (sid) checkoutSessions.couponApplied.add(sid);
        break;
      case 1310:
        if (sid) checkoutSessions.couponRejected.add(sid);
        break;
      case 2102:
        if (sid && !paidAt.has(sid)) paidAt.set(sid, Date.parse(e.ts));
        break;
    }
  };

  const w = windowData(db, ctx.paypalEnv, b.from!, b.to, filter, { newVisitors: false, onEvent });
  // The previous period is compared only when it, too, is within the limit; otherwise `previous` stays null.
  const prev =
    compare && b.prevFrom !== null && b.prevTo !== null && fitsRawLimit(db, b.prevFrom, b.prevTo, limit)
      ? windowData(db, ctx.paypalEnv, b.prevFrom, b.prevTo, filter, { newVisitors: false })
      : null;
  const stages: FunnelResponse['stages'] = FUNNEL_STAGES.map((stage: FunnelStage) => ({
    stage,
    sessions: w.stages.get(stage)!.size,
    previous: prev ? prev.stages.get(stage)!.size : null,
  }));

  const buyers = [...w.paidBySession.keys()];
  const toPay = buyers
    .filter(sid => firstEntered.has(sid) && paidAt.has(sid) && paidAt.get(sid)! >= firstEntered.get(sid)!)
    .map(sid => (paidAt.get(sid)! - firstEntered.get(sid)!) / 1000);
  let slowest: FunnelResponse['slowestStep'] = null;
  for (const [step, secs] of stepSeconds) {
    const m = median(secs)!;
    if (slowest === null || m > slowest.medianSeconds || (m === slowest.medianSeconds && step < slowest.step)) slowest = { step, medianSeconds: m };
  }

  const left = new Map<number, number>();
  for (const step of w.exits.values()) if (step >= 0) left.set(step, (left.get(step) ?? 0) + 1);
  const downloaded = w.stages.get('downloaded')!;

  return {
    range,
    stages,
    biggestLoss: biggestLoss(stages),
    medianSecondsToPay: median(toPay),
    slowestStep: slowest,
    draftResumedBuyers: { count: buyers.filter(sid => draftRestored.has(sid)).length, of: buyers.length },
    checkout: {
      cancelled: checkoutSessions.cancelled.size,
      failed: checkoutSessions.failed.size,
      couponApplied: checkoutSessions.couponApplied.size,
      couponRejected: checkoutSessions.couponRejected.size,
      paidNotDownloaded: buyers.filter(sid => !downloaded.has(sid)).length,
      opened: w.stages.get('paypal')!.size,
    },
    exits: WIZARD_STEPS.map(step => ({ step, left: left.get(step) ?? 0, wentBack: wentBack.get(step)?.size ?? 0 })),
    offers: [...clicks.entries()]
      .map(([key, c]) => {
        const buying = [...c.sessions].filter(sid => w.paidBySession.has(sid));
        const cents = buying.reduce((n, sid) => n + w.paidBySession.get(sid)!, 0);
        return { key, label: c.label, clicks: c.clicks, buyers: buying.length, averageOrderCents: buying.length > 0 ? Math.round(cents / buying.length) : null };
      })
      .sort((a, b) => b.clicks - a.clicks || (a.key < b.key ? -1 : 1)),
  };
}
