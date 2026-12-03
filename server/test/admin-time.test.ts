import { describe, it, expect } from 'vitest';
import { localDay, dayStartUtc, rangeBounds, threeFullMonthsBefore, RANGE_KEYS } from '../src/admin/time';

const tz = 'America/Los_Angeles';
const NOW = new Date('2026-12-02T20:00:00Z');

function noDupNoGap(days: string[]) {
  expect(new Set(days).size).toBe(days.length);
  for (let i = 1; i < days.length; i++) {
    expect(Date.parse(days[i] + 'T00:00:00Z') - Date.parse(days[i - 1] + 'T00:00:00Z')).toBe(86400000);
  }
}

describe('localDay', () => {
  it('buckets by the local calendar day', () => {
    expect(localDay('2026-12-02T07:59:59Z', tz)).toBe('2026-12-01');
    expect(localDay('2026-12-02T08:00:00Z', tz)).toBe('2026-12-02');
  });
});

describe('dayStartUtc', () => {
  it('returns local midnight as a UTC instant', () => {
    expect(dayStartUtc('2026-07-01', tz)).toBe('2026-07-01T07:00:00.000Z');
    expect(dayStartUtc('2026-12-02', tz)).toBe('2026-12-02T08:00:00.000Z');
  });
  it('is right the day after each clock change', () => {
    expect(dayStartUtc('2026-11-01', tz)).toBe('2026-11-01T07:00:00.000Z');
    expect(dayStartUtc('2026-11-02', tz)).toBe('2026-11-02T08:00:00.000Z'); // 25-hour day before it
    expect(dayStartUtc('2026-03-08', tz)).toBe('2026-03-08T08:00:00.000Z');
    expect(dayStartUtc('2026-03-09', tz)).toBe('2026-03-09T07:00:00.000Z'); // 23-hour day before it
  });
});

describe('rangeBounds', () => {
  it('lists the last seven days with the previous period ending at from', () => {
    const r = rangeBounds('7d', NOW, tz);
    expect(r.days).toEqual(['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
    expect(r.from).toBe(dayStartUtc('2026-11-26', tz));
    expect(r.prevFrom).toBe(dayStartUtc('2026-11-19', tz));
    expect(r.prevTo).toBe(r.from);
    expect(r.to).toBe('2026-12-03T08:00:00.000Z');
  });
  it('today is one day', () => {
    const r = rangeBounds('today', NOW, tz);
    expect(r.days).toEqual(['2026-12-02']);
    expect(r.prevFrom).toBe(dayStartUtc('2026-12-01', tz));
  });
  it('30 days across the November clock change: 30 entries, no duplicate or gap', () => {
    const r = rangeBounds('30d', new Date('2026-11-10T20:00:00Z'), tz);
    expect(r.days).toHaveLength(30);
    expect(r.days).toContain('2026-11-01');
    noDupNoGap(r.days);
    expect(r.from).toBe(dayStartUtc('2026-10-12', tz));
  });
  it('30 days across the March clock change: 30 entries, no duplicate or gap', () => {
    const r = rangeBounds('30d', new Date('2026-03-20T20:00:00Z'), tz);
    expect(r.days).toHaveLength(30);
    expect(r.days).toContain('2026-03-08');
    noDupNoGap(r.days);
    expect(r.prevFrom).toBe(dayStartUtc('2026-01-20', tz));
  });
  it('12m starts on the 1st, eleven months back', () => {
    const r = rangeBounds('12m', NOW, tz);
    expect(r.days[0]).toBe('2026-01-01');
    expect(r.days[r.days.length - 1]).toBe('2026-12-02');
    expect(r.prevFrom).toBe(dayStartUtc('2025-01-01', tz));
    expect(r.prevTo).toBe(r.from);
  });
  it('all has no lower bound and no previous period', () => {
    const r = rangeBounds('all', NOW, tz);
    expect(r).toMatchObject({ from: null, prevFrom: null, prevTo: null, days: [] });
  });
  it('handles every key', () => {
    for (const k of RANGE_KEYS) expect(rangeBounds(k, NOW, tz).to).toBeTruthy();
  });
});

describe('threeFullMonthsBefore', () => {
  it('spans September 1 to December 1 local midnights', () => {
    expect(threeFullMonthsBefore(NOW, tz)).toEqual({
      from: '2026-09-01T07:00:00.000Z',
      to: '2026-12-01T08:00:00.000Z',
    });
  });
  it('crosses a year boundary', () => {
    expect(threeFullMonthsBefore(new Date('2026-02-10T20:00:00Z'), tz)).toEqual({
      from: dayStartUtc('2025-11-01', tz),
      to: dayStartUtc('2026-02-01', tz),
    });
  });
});

describe('dayClock', () => {
  it('gives the same local day and hour as localDay / localHour, across both clock changes and outside the days', async () => {
    const { dayClock, localDay, localHour, addDays } = await import('../src/admin/time');
    for (const tz of ['America/Los_Angeles', 'Asia/Kolkata', 'UTC']) {
      const days: string[] = [];
      for (let d = '2026-03-06'; d <= '2026-03-10'; d = addDays(d, 1)) days.push(d);
      for (let d = '2026-10-30'; d <= '2026-11-03'; d = addDays(d, 1)) days.push(d);
      const clock = dayClock(days, tz);
      for (const start of [Date.parse('2026-03-05T00:00:00Z'), Date.parse('2026-10-29T00:00:00Z')]) {
        for (let ms = start; ms < start + 7 * 86400000; ms += 17 * 60 * 1000) {
          const iso = new Date(ms).toISOString();
          expect(clock.dayOf(iso), `${tz} ${iso}`).toBe(localDay(iso, tz));
          expect(clock.hourOf(iso), `${tz} ${iso}`).toBe(localHour(iso, tz));
        }
      }
    }
  });
});
