import { describe, it, expect } from '@jest/globals';
import { formatCents, formatDelta, formatHour, formatRate, formatWhen, hourLabels, shortId } from '../components/admin/format';

describe('admin formatting', () => {
  it('formats cents through Intl, and null as a dash', () => {
    expect(formatCents(123456)).toBe(new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(1234.56));
    expect(formatCents(null)).toBe('—');
    expect(formatCents(undefined)).toBe('—');
  });

  it('shows a rate only once the denominator is big enough', () => {
    expect(formatRate(3, 19)).toBe('—');
    expect(formatRate(1, 20)).toBe('5.0%');
    expect(formatRate(1, 4, 1)).toBe('25.0%');
  });

  it('describes a change against the previous period', () => {
    expect(formatDelta({ value: 5, previous: null })).toBeNull();
    expect(formatDelta({ value: 110, previous: 100 })).toEqual({ text: '+10.0%', direction: 'up' });
    expect(formatDelta({ value: 90, previous: 100 })).toEqual({ text: '-10.0%', direction: 'down' });
    expect(formatDelta({ value: 100, previous: 100 })?.direction).toBe('flat');
    expect(formatDelta({ value: 3, previous: 0 })?.direction).toBe('up');
  });

  it('formats a moment in the given time zone', () => {
    const text = formatWhen('2026-12-02T08:30:00Z', 'America/Los_Angeles');
    expect(text).toContain('Dec 2, 2026');
    expect(text).toMatch(/12:30\s?AM/);
  });

  describe('hourly labels', () => {
    const LA = 'America/Los_Angeles';

    it('changes the weekday across local midnight', () => {
      const before = formatHour('2026-12-03T07:59:00.000Z', LA);
      const after = formatHour('2026-12-03T08:00:00.000Z', LA);
      expect(before).toMatch(/^Wed.*11\sPM$/);
      expect(after).toMatch(/^Thu.*12\sAM$/);
    });

    it('leaves every label plain on an ordinary day and on the spring-forward day', () => {
      const hours = (start: string) => Array.from({ length: 24 }, (_, h) => new Date(Date.parse(start) + h * 3600_000).toISOString());
      for (const start of ['2026-12-02T00:00:00.000Z', '2026-03-08T00:00:00.000Z']) {
        const labels = hourLabels(hours(start), LA);
        expect(new Set(labels).size).toBe(24);
        expect(labels.some(l => /P[DS]T/.test(l))).toBe(false);
      }
    });

    it('adds the zone abbreviation only to the repeated hour of the fall-back night', () => {
      const isos = Array.from({ length: 24 }, (_, h) => new Date(Date.parse('2026-11-01T00:00:00.000Z') + h * 3600_000).toISOString());
      const labels = hourLabels(isos, LA);
      expect(new Set(labels).size).toBe(24);
      const i = isos.indexOf('2026-11-01T08:00:00.000Z');
      expect(labels[i]).toMatch(/Sun.*1\sAM\sPDT$/);
      expect(labels[i + 1]).toMatch(/Sun.*1\sAM\sPST$/);
      expect(labels.filter(l => /P[DS]T/.test(l))).toHaveLength(2);
    });
  });

  it('shortens an order id to its first eight characters', () => {
    expect(shortId('ord_12345678abcdef')).toBe('ord_1234');
  });
});
