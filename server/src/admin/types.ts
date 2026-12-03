import type { OrderState } from './order-facts';
import type { RangeKey } from './time';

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

export type OrderFilter = 'all' | 'paid' | 'created' | 'failed' | 'refunded' | 'disputed' | 'corrections' | 'not_downloaded';
export const ORDER_FILTERS: readonly OrderFilter[] = ['all', 'paid', 'created', 'failed', 'refunded', 'disputed', 'corrections', 'not_downloaded'];

export interface OrderListItem {
  id: string;
  at: string;
  stubs: number | null;
  cents: number;
  state: OrderState;
  /** null = no payment session on record (activity older than retention, or unknown). */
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
  webhookEvents: { at: string; eventType: string; outcome: string; cents: number | null }[];
  correctionCommand: string;
}

export type AttentionLevel = 'critical' | 'serious' | 'warning';
export interface AttentionItem {
  level: AttentionLevel;
  /** Stable and unique per item, usable as a list key. */
  key: string;
  text: string;
  link: { section: 'orders' | 'sales' | 'operations'; orderId?: string } | null;
}

export interface OverviewResponse {
  range: RangeKey;
  attention: AttentionItem[];
  revenueCents: Delta;
  paidOrders: Delta;
  /** null for ranges over 90 days (visitor data is kept for 90 days). */
  visitors: Delta | null;
  conversion: { rate: number | null; buyers: number; visitors: number };
  averageOrderCents: number | null;
  stubsPerOrder: number | null;
  refundedCents: number;
  refundedOrders: number;
  revenueByDay: DayPoint[];
  funnel: { stage: 'visited' | 'started' | 'review' | 'paypal' | 'paid'; sessions: number }[] | null;
  /** The five newest visible orders. */
  latestOrders: OrderListItem[];
}
