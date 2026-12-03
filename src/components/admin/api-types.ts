/**
 * Copies of the server's admin response shapes. Keep in step with:
 *   server/src/admin/types.ts        (Delta, DayPoint, NamedCount, SalesResponse)
 *   server/src/admin/time.ts         (RangeKey)
 *   server/src/admin/order-facts.ts  (OrderState)
 *   server/src/admin/metrics/orders.ts (OrderListItem, OrdersListResponse, OrderDetailResponse)
 *   server/src/admin/metrics/overview.ts and attention.ts (OverviewResponse, AttentionItem)
 *   server/src/admin/types.ts        (SourceRow, VisitorsResponse), server/src/admin/visit-classify.ts (Device)
 * These are hand-kept copies, so the server file and this one must change together.
 */
export type RangeKey = 'today' | '7d' | '30d' | '90d' | '12m' | 'all';

export type Device = 'phone' | 'tablet' | 'desktop' | 'unknown';

export type OrderState = 'paid' | 'created' | 'failed' | 'refunded' | 'reversed' | 'disputed' | 'correction';

export interface Delta {
  value: number;
  previous: number | null;
}
export interface DayPoint {
  day: string;
  value: number;
  previous: number | null;
}
export interface NamedCount {
  key: string;
  label: string;
  orders: number;
  cents: number;
}

export interface SalesResponse {
  range: RangeKey;
  grossCents: Delta;
  refundedCents: number;
  refundedOrders: number;
  netCents: number;
  feesCents: number | null;
  paidOrders: Delta;
  corrections: number;
  stubs: number;
  stubsPerOrder: number | null;
  couponDiscountCents: number;
  couponOrders: number;
  revenueByDay: DayPoint[];
  /** One per price tier, key = minQty, label e.g. '2–4 stubs'. */
  tiers: NamedCount[];
  /** cents = revenue, plus the discount the code gave. */
  coupons: Array<NamedCount & { discountCents: number }>;
  correctionCodes: { issued: number; used: number; expired: number };
  /** 0 = Monday, in the admin time zone. */
  weekdays: { day: 0 | 1 | 2 | 3 | 4 | 5 | 6; orders: number }[];
  /** `confirmed` = sessions with a template-confirmed event in range; null for ranges over 90 days. */
  templates: { templateKey: string | null; paid: number; confirmed: number | null }[];
  dispute: {
    windowFrom: string;
    windowTo: string;
    disputedCents: number;
    soldCents: number;
    rate: number | null;
    thresholdRate: 0.015;
    disputes: number;
    reversals: number;
    refunds: number;
    refundRate: number | null;
  };
}

export interface OrderListItem {
  id: string;
  at: string;
  stubs: number | null;
  cents: number;
  state: OrderState;
  /** null = activity older than retention, or unknown. */
  downloaded: boolean | null;
}
export interface OrdersListResponse {
  items: OrderListItem[];
  nextCursor: string | null;
}
export interface TimelineItem {
  at: string;
  code: number;
  text: string;
}
export interface OrderDetailResponse {
  id: string;
  state: OrderState;
  env: string;
  createdAt: string;
  capturedAt: string | null;
  cents: number;
  stubs: number | null;
  unitCents: number | null;
  couponCode: string | null;
  discountCents: number;
  buyer: { name: string | null; email: string | null } | null;
  captureId: string | null;
  templateKey: string | null;
  termsVersion: string | null;
  attestedAt: string | null;
  refundedCents: number | null;
  refundedAt: string | null;
  reversedAt: string | null;
  disputedAt: string | null;
  correctsOrderId: string | null;
  correctedByOrderIds: string[];
  correctionCodes: { code: string; createdAt: string; expiresAt: string; usedAt: string | null }[];
  /** null when no telemetry remains for the order's session. */
  timeline: TimelineItem[] | null;
  /** Where the buyer's visit came from and on what kind of device; null when no visit row remains for the order's session. */
  cameFrom: { sourceLabel: string; device: Device } | null;
  webhookEvents: { at: string; eventType: string; outcome: string; cents: number | null }[];
  /** 'node scripts/correction-code.js <id>' */
  correctionCommand: string;
}

export type AttentionLevel = 'critical' | 'serious' | 'warning';
export interface AttentionItem {
  level: AttentionLevel;
  key: string;
  text: string;
  link: { section: 'orders' | 'sales' | 'operations'; orderId?: string } | null;
}

export interface OverviewResponse {
  range: RangeKey;
  attention: AttentionItem[];
  revenueCents: Delta;
  paidOrders: Delta;
  /** null for ranges over 90 days (visitor data is kept for 90 days), and when `tooManyVisits`. */
  visitors: Delta | null;
  /** true when the range holds more events than the raw-event limit: `visitors`, `funnel` and `buyersBySource` are then null (never an error). */
  tooManyVisits: boolean;
  conversion: { rate: number | null; buyers: number; visitors: number };
  averageOrderCents: number | null;
  stubsPerOrder: number | null;
  refundedCents: number;
  refundedOrders: number;
  revenueByDay: DayPoint[];
  /** null for ranges over 90 days, and when `tooManyVisits`. */
  funnel: { stage: 'visited' | 'started' | 'review' | 'paypal' | 'paid'; sessions: number }[] | null;
  latestOrders: OrderListItem[];
  /** Paid orders by where the visit came from, largest revenue first (sources with no order are left out); null for ranges over 90 days, and when `tooManyVisits`. */
  buyersBySource: SourceRow[] | null;
}

/** One traffic source (or campaign) over the range. Same fields from raw events (up to 90 days) and from the permanent totals. */
export interface SourceRow {
  /** 'campaign:<tag>' | 'google' | ... | 'direct' | 'unknown' | 'other'. Lower-case, from a fixed alphabet. */
  source: string;
  /** Display text for `source`. */
  label: string;
  /** Visits (sessions) that came from it. */
  sessions: number;
  /** Of those, sessions that opened the wizard. */
  started: number;
  /** Paid orders attributed to it (each order counts once, on the day it was captured). */
  buyers: number;
  revenueCents: number;
}

export interface VisitorsResponse {
  range: RangeKey;
  /** true for 12m and all: read from the permanent daily totals; the device and source filters are not available then. */
  fromRollup: boolean;
  /** partial: some day from the first day that has totals through yesterday has no totals row (never written, or events deleted before they were totalled); days before any totals and today never count. Raw ranges are never partial. */
  partial: boolean;
  /** First local day with source and device data, when it falls inside the range and the range starts earlier; days before it have none. Raw: the first visit row. Totals: the first day with a named source in the permanent totals (visit rows are deleted at retention). */
  untrackedBefore: string | null;
  /** Distinct visitors (raw: across the range; totals: the sum of the calendar months' distinct visitors, so a person seen in two months counts twice). `previous` is null when any month of the previous period has no figure. */
  visitors: Delta;
  /**
   * true when the 12m/all `visitors` figure is incomplete: some calendar month in the range has no stored monthly figure and counts as 0
   * (the previous-period figure is null instead when any of its months lacks one). That figure is a sum of monthly distinct visitors,
   * so a person seen in two months counts in both. Always false for raw ranges.
   */
  visitorsPartial: boolean;
  sessions: number;
  /** Visitors with no earlier event on record. */
  newVisitors: number;
  /** visitors minus newVisitors, never below 0. */
  returningVisitors: number;
  /** Page views per session; null with no sessions. */
  pagesPerSession: number | null;
  /** Median time between a session's first and last event, over sessions with two or more events; null from totals or with none. */
  medianSessionSeconds: number | null;
  /** Sessions that viewed one page or fewer and never entered the wizard, out of all sessions. */
  onePageShare: { count: number; of: number };
  /** Buyers (visitors of a paid session) already seen before the range began, out of all buyers; null from totals. */
  returningBuyers: { count: number; of: number } | null;
  /** One point per local day; from totals one point per month with day = 'YYYY-MM' (visitors = that month's distinct visitors). `started` = sessions that opened the wizard. */
  byDay: { day: string; visitors: number; started: number }[];
  /** Only devices with sessions or orders, in the order phone, tablet, desktop, unknown. */
  devices: { device: Device; sessions: number; buyers: number }[];
  /** Sessions started per local hour 0-23, by their first event; null from totals. */
  hours: number[] | null;
  /** Sources other than campaigns, most sessions first. From totals, a source that fewer than 3 distinct visitors came from on a day is inside `other`. */
  sources: SourceRow[];
  /** Sources that start with 'campaign:', most sessions first. */
  campaigns: SourceRow[];
  /** The app's pages ('other' for any path it does not know), most views first. `exits` = sessions whose last page view it was; null from totals. */
  pages: { path: string; views: number; landings: number; exits: number | null }[];
}

/** The eleven funnel stages, in order; step1 to step5 are wizard steps 1 to 5 completed. */
export type FunnelStage = 'visited' | 'started' | 'step1' | 'step2' | 'step3' | 'step4' | 'step5' | 'agreed' | 'paypal' | 'paid' | 'downloaded';

export interface FunnelResponse {
  range: '7d' | '30d' | '90d';
  stages: { stage: FunnelStage; sessions: number; /** null unless compare was asked for, or when the previous period holds too many events to read live. */ previous: number | null }[];
  /** The consecutive pair of stages that lost the largest share of the sessions before it, leaving out visited to started; null with no loss. */
  biggestLoss: { from: FunnelStage; to: FunnelStage; lost: number; of: number } | null;
  /** Median time from a buyer's first wizard entry to the payment; null with no buyer. */
  medianSecondsToPay: number | null;
  /** The wizard step (0-based, as the app reports it) with the longest median time from being shown to being completed; null with no data. */
  slowestStep: { step: number; medianSeconds: number } | null;
  /** Buyers whose wizard opened with a restored draft, out of all buyers. */
  draftResumedBuyers: { count: number; of: number };
  /** Sessions that had each checkout event. */
  checkout: { cancelled: number; failed: number; couponApplied: number; couponRejected: number; paidNotDownloaded: number; opened: number };
  /** One row for each wizard step 0 to 5: sessions whose last exit was there, and sessions that pressed Back there. */
  exits: { step: number; left: number; wentBack: number }[];
  /** Bundle buttons and offer cards. clicks = clicks; buyers = clicking sessions that paid; averageOrderCents = their orders' average, null with no buyer. */
  offers: { key: string; label: string; clicks: number; buyers: number; averageOrderCents: number | null }[];
}
