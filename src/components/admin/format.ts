const EM_DASH = '—';

export function formatCents(cents: number | null | undefined, currency = 'USD'): string {
  if (cents === null || cents === undefined) return EM_DASH;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

/** One-decimal percent, or a dash while the denominator is too small to mean anything. */
export function formatRate(numerator: number, denominator: number, minDenominator = 20): string {
  if (denominator < minDenominator || denominator <= 0) return EM_DASH;
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

export function formatDelta(d: { value: number; previous: number | null }): { text: string; direction: 'up' | 'down' | 'flat' } | null {
  if (d.previous === null) return null;
  if (d.previous === 0) return d.value === 0 ? { text: '0.0%', direction: 'flat' } : { text: 'New', direction: 'up' };
  const pct = ((d.value - d.previous) / d.previous) * 100;
  if (Math.abs(pct) < 0.05) return { text: '0.0%', direction: 'flat' };
  return pct > 0
    ? { text: `+${pct.toFixed(1)}%`, direction: 'up' }
    : { text: `-${Math.abs(pct).toFixed(1)}%`, direction: 'down' };
}

export function formatWhen(iso: string, tz: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch {
    return iso;
  }
}

/** 'YYYY-MM-DD' as a plain calendar date ("Nov 5, 2026"); anything else comes back unchanged. */
export function formatDay(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', dateStyle: 'medium' }).format(d);
}

/** Seconds as m:ss, or a dash when there is no figure. */
export function formatDuration(seconds: number | null): string {
  if (seconds === null) return EM_DASH;
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
