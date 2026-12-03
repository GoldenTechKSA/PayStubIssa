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

/** Bytes as B, KB, MB or GB (1024 steps, one decimal from KB up), or a dash when unknown. */
export function formatBytes(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n < 0) return EM_DASH;
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** Milliseconds: "84 ms" under a second, otherwise seconds with one decimal ("1.2 s"); a dash when there is no figure. */
export function formatMs(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return EM_DASH;
  return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`;
}

/** An instant as the weekday and hour it falls in, in the given zone ("Thu, 3 PM"), for an hourly axis. */
export function formatHour(iso: string, tz: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric' }).format(date);
  } catch {
    return iso;
  }
}
