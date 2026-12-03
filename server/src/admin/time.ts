// Calendar-day math in a named time zone, using only Intl.DateTimeFormat.
// Every instant is an ISO UTC string (toISOString), so results compare
// lexicographically with the timestamps stored in the database.

export type RangeKey = 'today' | '7d' | '30d' | '90d' | '12m' | 'all';
export const RANGE_KEYS: readonly RangeKey[] = ['today', '7d', '30d', '90d', '12m', 'all'];

export interface RangeBounds {
  from: string | null; // inclusive start (local midnight), null for 'all'
  to: string; // exclusive end: local midnight after today
  prevFrom: string | null;
  prevTo: string | null; // equals from
  days: string[]; // local days covered, oldest first ([] for 'all')
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Wall-clock fields of an instant in tz, as a UTC-epoch number (ms, whole seconds). */
function wallAsUtcMs(ms: number, tz: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
}

function offsetMs(ms: number, tz: string): number {
  return wallAsUtcMs(ms, tz) - Math.floor(ms / 1000) * 1000;
}

const pad = (n: number) => String(n).padStart(2, '0');
const dayString = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Calendar arithmetic on a 'YYYY-MM-DD' string (no time zone involved). */
export function addDays(day: string, n: number): string {
  return dayString(dayMs(day) + n * 86400000);
}

function addMonths(day: string, n: number): string {
  const [y, m] = day.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}-01`;
}

export function localDay(iso: string, tz: string): string {
  return dayString(wallAsUtcMs(Date.parse(iso), tz));
}

/** Hour of the local day (0-23) of an instant. */
export function localHour(iso: string, tz: string): number {
  return new Date(wallAsUtcMs(Date.parse(iso), tz)).getUTCHours();
}

export function dayStartUtc(day: string, tz: string): string {
  const wall = dayMs(day);
  // Two passes settle the offset even when it differs at the guess and at midnight.
  let t = wall - offsetMs(wall, tz);
  t = wall - offsetMs(t, tz);
  return new Date(t).toISOString();
}

function daysBetween(first: string, last: string): string[] {
  const out: string[] = [];
  for (let d = first; d <= last; d = addDays(d, 1)) out.push(d);
  return out;
}

export function rangeBounds(key: RangeKey, now: Date, tz: string): RangeBounds {
  const today = localDay(now.toISOString(), tz);
  const to = dayStartUtc(addDays(today, 1), tz);
  if (key === 'all') return { from: null, to, prevFrom: null, prevTo: null, days: [] };

  let first: string;
  let prevFirst: string;
  if (key === '12m') {
    first = addMonths(today, -11);
    prevFirst = addMonths(today, -23);
  } else {
    const n = key === 'today' ? 1 : Number(key.slice(0, -1));
    first = addDays(today, -(n - 1));
    prevFirst = addDays(first, -n);
  }
  const from = dayStartUtc(first, tz);
  return {
    from,
    to,
    prevFrom: dayStartUtc(prevFirst, tz),
    prevTo: from,
    days: daysBetween(first, today),
  };
}

export function threeFullMonthsBefore(now: Date, tz: string): { from: string; to: string } {
  const thisMonth = addMonths(localDay(now.toISOString(), tz), 0);
  return { from: dayStartUtc(addMonths(thisMonth, -3), tz), to: dayStartUtc(thisMonth, tz) };
}
