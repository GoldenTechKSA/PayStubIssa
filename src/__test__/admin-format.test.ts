import { describe, it, expect } from '@jest/globals';
import { formatCents, formatDelta, formatRate, formatWhen } from '../components/admin/format';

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
});
