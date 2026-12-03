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
