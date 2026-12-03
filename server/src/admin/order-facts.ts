import type { OrderRow } from '../db';
import { moneyToCents } from '../services/pricing';

export interface OrderFacts {
  qty: number | null;
  unitCents: number | null;
  discountCents: number;
  templateKey: string | null;
  termsVersion: string | null;
  attestedAt: string | null;
  buyer: { name: string | null; email: string | null } | null;
  feeCents: number | null;
  isCorrection: boolean;
}

export type OrderState = 'paid' | 'created' | 'failed' | 'refunded' | 'reversed' | 'disputed' | 'correction';

/** Parse a stored JSON column; anything missing or malformed is null, never an exception. */
function parse(text: string | null): any {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The capture object: nested in a browser order's capture response, or the resource itself from a webhook. */
function captureOf(captureJson: any): any {
  return captureJson?.purchase_units?.[0]?.payments?.captures?.[0] ?? captureJson;
}

function feeOf(captureJson: any): number | null {
  const value = captureOf(captureJson)?.seller_receivable_breakdown?.paypal_fee?.value;
  if (typeof value !== 'string') return null;
  try {
    return moneyToCents(value);
  } catch {
    return null;
  }
}

function buyerOf(captureJson: any): OrderFacts['buyer'] {
  // Order search matches both places, so the order page must read both.
  const from = (who: any): OrderFacts['buyer'] => {
    if (!who || typeof who !== 'object') return null;
    const name = [str(who.name?.given_name), str(who.name?.surname)].filter(Boolean).join(' ');
    const buyer = { name: name || null, email: str(who.email_address) };
    return buyer.name || buyer.email ? buyer : null;
  };
  return from(captureJson?.payer) ?? from(captureJson?.payment_source?.paypal);
}

export const isCorrectionRow = (row: OrderRow): boolean => row.paypal_env === 'none' || row.corrects_order_id !== null;

export function factsOf(row: OrderRow): OrderFacts {
  const quote = parse(row.quote_json);
  const meta = parse(row.client_meta_json);
  const capture = parse(row.capture_json);

  const lines: any[] = Array.isArray(quote?.lines) ? quote.lines : [];
  const qtys = lines.map(l => num(l?.qty)).filter((q): q is number => q !== null);

  return {
    qty: qtys.length > 0 ? qtys.reduce((a, b) => a + b, 0) : null,
    unitCents: num(lines[0]?.unitCents),
    discountCents: num(quote?.discountCents) ?? 0,
    templateKey: str(meta?.templateKey),
    termsVersion: str(meta?.termsVersion),
    attestedAt: str(meta?.attestedAt),
    buyer: buyerOf(capture),
    feeCents: feeOf(capture),
    isCorrection: isCorrectionRow(row),
  };
}

export function stateOf(row: OrderRow): OrderState {
  if (row.disputed_at) return 'disputed';
  if (row.reversed_at) return 'reversed';
  if (row.refunded_at) return 'refunded';
  if (isCorrectionRow(row)) return 'correction';
  if (row.status === 'COMPLETED') return 'paid';
  return row.status === 'FAILED' ? 'failed' : 'created';
}

/** A real sale in the environment the API runs in: completed, matching env, not a free correction. */
export function isPaid(row: OrderRow, env: string): boolean {
  return row.status === 'COMPLETED' && row.paypal_env === env && !isCorrectionRow(row);
}

/** What an order brought in: the captured amount, or the order total when capture was not recorded. */
export const capturedOf = (r: OrderRow): number => r.captured_cents ?? r.total_cents;
