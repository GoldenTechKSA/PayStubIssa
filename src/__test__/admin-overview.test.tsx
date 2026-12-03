import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatCents, formatRate } from '../components/admin/format';
import type { OverviewResponse } from '../components/admin/api-types';
import { TrendChart, axisTicks } from '../components/admin/trend-chart';
import { AttentionPanel } from '../components/admin/attention-panel';

type Reply = { status: number; type?: string; body?: unknown };
let routes: Record<string, Reply>;
let calls: string[];

const JSON_T = 'application/json';
const SESSION = { signedIn: true, env: 'sandbox', tz: 'America/Los_Angeles', idleMinutes: 30 };

function mockFetch() {
  (global as any).fetch = jest.fn(async (url: string) => {
    calls.push(String(url));
    const path = String(url).split('?')[0];
    const r = routes[path] ?? { status: 404, type: JSON_T, body: { error: { code: 'NOT_FOUND', message: 'x' } } };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? r.type ?? null : null) },
      text: async () => JSON.stringify(r.body ?? {}),
    };
  });
}

const FIXTURE: OverviewResponse = {
  range: '30d',
  attention: [
    { level: 'critical', key: 'a', text: 'A dispute is open', link: { section: 'orders', orderId: 'ord_1' } },
    { level: 'serious', key: 'b', text: 'Refund rate is high', link: { section: 'sales' } },
    { level: 'warning', key: 'c', text: 'Webhook is quiet', link: null },
  ],
  revenueCents: { value: 123400, previous: 100000 },
  paidOrders: { value: 14, previous: 0 },
  visitors: { value: 400, previous: null },
  tooManyVisits: false,
  conversion: { rate: 0.035, buyers: 14, visitors: 400 },
  averageOrderCents: 8814,
  stubsPerOrder: 2.5,
  refundedCents: 1700,
  refundedOrders: 1,
  revenueByDay: [
    { day: '2026-11-01', value: 1000, previous: 800 },
    { day: '2026-11-02', value: 3000, previous: 2000 },
    { day: '2026-11-03', value: 2000, previous: null },
  ],
  funnel: [
    { stage: 'visited', sessions: 400 },
    { stage: 'started', sessions: 90 },
    { stage: 'review', sessions: 40 },
    { stage: 'paypal', sessions: 20 },
    { stage: 'paid', sessions: 14 },
  ],
  latestOrders: [
    { id: 'ord_9', at: '2026-11-03T18:00:00Z', stubs: 2, cents: 1598, state: 'paid', downloaded: true },
    { id: 'ord_8', at: '2026-11-02T18:00:00Z', stubs: 1, cents: 899, state: 'refunded', downloaded: null },
  ],
  buyersBySource: null,
};

function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </ThemeProvider>,
  );
}

function Where() {
  return <span data-testid="where">{useLocation().search}</span>;
}

function serve(overview: unknown = FIXTURE, status = 200) {
  routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
  routes['/api/admin/overview'] = { status, type: JSON_T, body: overview };
}

beforeEach(() => {
  window.localStorage.clear();
  routes = {};
  calls = [];
  mockFetch();
});

describe('Overview page', () => {
  it('shows where buyers came from when the server sends it, and nothing when it does not', async () => {
    serve({
      ...FIXTURE,
      buyersBySource: [{ source: 'google', label: 'Google', sessions: 50, started: 20, buyers: 4, revenueCents: 7000 }],
    });
    renderAt('/admin');
    expect(await screen.findByText('Where buyers came from')).toBeTruthy();
    expect(screen.getByText('Google')).toBeTruthy();
    expect(screen.getByText(formatCents(7000))).toBeTruthy();
  });

  it('leaves the buyers card out when buyersBySource is null', async () => {
    serve();
    renderAt('/admin');
    await screen.findByText(formatCents(FIXTURE.revenueCents.value));
    expect(screen.queryByText('Where buyers came from')).toBeNull();
  });

  it('shows six tiles with formatted values and no arrow when there is no earlier figure', async () => {
    serve();
    renderAt('/admin');
    expect(await screen.findByText(formatCents(FIXTURE.revenueCents.value))).toBeTruthy();
    for (const label of ['Revenue', 'Paid orders', 'Visitors', 'Conversion', 'Average order', 'Stubs per order']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.getByText(formatRate(14, 400))).toBeTruthy();
    expect(screen.getByText(formatCents(8814))).toBeTruthy();
    expect(screen.getByText('2.5')).toBeTruthy();
    expect(screen.getByText(new RegExp(formatCents(1700).replace('$', '\\$') + ' refunded'))).toBeTruthy();
    // revenue has a previous figure, visitors has none
    expect(screen.getByText(/\+23\.4% up/)).toBeTruthy();
    expect(screen.getAllByText(/vs previous period/)).toHaveLength(1);
    // visitors has previous: null, so its tile shows no comparison line
    const visitors = screen.getAllByText('Visitors').find(e => e.tagName === 'P')!.parentElement as HTMLElement;
    expect(within(visitors).queryByText(/previous period|New/)).toBeNull();
    expect(screen.getByText(/1 order\)/)).toBeTruthy();
  });

  it('lists attention items in order with the level as a word and links to the order', async () => {
    serve();
    renderAt('/admin');
    const panel = (await screen.findByText('Needs attention')).closest('div') as HTMLElement;
    const text = within(panel).getAllByRole('listitem').map(i => i.textContent).join('|');
    expect(text.indexOf('Critical')).toBeLessThan(text.indexOf('Serious'));
    expect(text.indexOf('Serious')).toBeLessThan(text.indexOf('Warning'));
    const link = screen.getByRole('link', { name: /A dispute is open/ });
    expect(link.getAttribute('href')).toBe('/admin/orders/ord_1');
  });

  it('says nothing needs attention when the list is empty', async () => {
    serve({ ...FIXTURE, attention: [] });
    renderAt('/admin');
    expect(await screen.findByText('Nothing needs attention.')).toBeTruthy();
  });

  it('explains missing visitor data and funnel for long ranges', async () => {
    serve({ ...FIXTURE, visitors: null, funnel: null });
    renderAt('/admin');
    await screen.findByText(formatCents(FIXTURE.revenueCents.value));
    expect(screen.getAllByText('Visitor data is kept for 90 days.')).toHaveLength(2);
  });

  it('shows dashes and one caption when the range holds too many visits to count live', async () => {
    serve({ ...FIXTURE, visitors: null, funnel: null, buyersBySource: null, tooManyVisits: true, conversion: { rate: null, buyers: 0, visitors: 0 } });
    renderAt('/admin');
    await screen.findByText(formatCents(FIXTURE.revenueCents.value));
    expect(screen.getAllByText('Too many visits in this range to count live.')).toHaveLength(1);
    expect(screen.queryByText('Visitor data is kept for 90 days.')).toBeNull();
    const funnel = screen.getByRole('heading', { name: 'Funnel' }).parentElement as HTMLElement;
    expect(within(funnel).getByText('—')).toBeTruthy();
    const buyers = screen.getByRole('heading', { name: 'Where buyers came from' }).parentElement as HTMLElement;
    expect(within(buyers).getByText('—')).toBeTruthy();
  });

  it('links the latest orders to their pages and names the status', async () => {
    serve();
    renderAt('/admin');
    const link = await screen.findByRole('link', { name: /ord_9/ });
    expect(link.getAttribute('href')).toBe('/admin/orders/ord_9');
    const row = link.closest('tr') as HTMLElement;
    expect(within(row).getByText('Paid')).toBeTruthy();
    expect(screen.getByText('Refunded')).toBeTruthy();
  });

  it('refetches with the new range when a chip is chosen', async () => {
    serve();
    render(
      <ThemeProvider theme={theme}>
        <MemoryRouter initialEntries={['/admin']}><Where /><App /></MemoryRouter>
      </ThemeProvider>,
    );
    await screen.findByText(formatCents(FIXTURE.revenueCents.value));
    expect(calls.some(c => c.endsWith('/overview?range=30d'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(calls.some(c => c.endsWith('/overview?range=7d'))).toBe(true));
    expect(screen.getByTestId('where').textContent).toBe('?range=7d');
  });

  it('puts the previous-period figures on the page chart', async () => {
    serve();
    renderAt('/admin');
    const table = await screen.findByRole('table', { name: /Revenue by day/ });
    const rows = within(table).getAllByRole('row').map(r => within(r).getAllByRole(r.querySelector('th') ? 'columnheader' : 'cell').map(c => c.textContent));
    expect(rows[0]).toEqual(['Day', 'Revenue', 'Previous period']);
    expect(rows[1]).toEqual(['Nov 1', formatCents(1000), formatCents(800)]);
    expect(rows[3]).toEqual(['Nov 3', formatCents(2000), '—']);
  });

  it('links an item of the operations section to the Operations page', async () => {
    serve({ ...FIXTURE, attention: [{ level: 'warning', key: 'o', text: 'Ops thing', link: { section: 'operations' } }] });
    renderAt('/admin');
    expect((await screen.findByRole('link', { name: 'Ops thing' })).getAttribute('href')).toBe('/admin/operations');
  });

  it.each(['billing', '../../privacy', 'orders/../../x', '__proto__', 'constructor'])(
    'shows an item with the unexpected section %p as plain text, with no link',
    async section => {
      serve({ ...FIXTURE, attention: [{ level: 'warning', key: 'x', text: 'Odd thing', link: { section: section as any } }] });
      renderAt('/admin');
      expect(await screen.findByText('Odd thing')).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Odd thing' })).toBeNull();
    },
  );

  it('shows an inline error with Try again when the fetch fails', async () => {
    serve({ error: { code: 'ADMIN_ERROR', message: 'Boom' } }, 500);
    renderAt('/admin');
    expect(await screen.findByText('Boom')).toBeTruthy();
    serve();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(formatCents(FIXTURE.revenueCents.value))).toBeTruthy();
  });

  it('returns to the sign-in form when the overview answers 401', async () => {
    serve({ error: { code: 'ADMIN_SIGNED_OUT', message: 'Sign in to continue.' } }, 401);
    renderAt('/admin');
    expect(await screen.findByLabelText(/6-digit code/i)).toBeTruthy();
  });
});

describe('TrendChart', () => {
  const fmt = (v: number) => formatCents(v);
  const pts = [
    { day: '2026-11-01', value: 1000 },
    { day: '2026-11-02', value: 3000 },
    { day: '2026-11-03', value: 2000 },
  ];
  const prev = [
    { day: '2026-11-01', value: 800 },
    { day: '2026-11-02', value: null },
    { day: '2026-11-03', value: 1500 },
  ];

  it('has a text alternative and a legend only for two series', () => {
    const { rerender } = render(<TrendChart width={600} series={[{ label: 'Revenue', points: pts }]} format={fmt} />);
    expect(screen.getByRole('img', { name: /Revenue.*total/ })).toBeTruthy();
    expect(screen.getByRole('table', { name: /Revenue/ })).toBeTruthy();
    expect(document.querySelector('.MuiChartsLegend-root')).toBeNull();
    rerender(<TrendChart width={600} series={[{ label: 'Revenue', points: pts }, { label: 'Previous period', points: prev, muted: true }]} format={fmt} />);
    expect(document.querySelector('.MuiChartsLegend-root')).not.toBeNull();
  });

  it('says "by day" and "Day" for day callers, and "by hour" and "Hour" with unit hour and its own labels', () => {
    const { unmount } = render(<TrendChart width={600} series={[{ label: 'Revenue', points: pts }]} format={fmt} />);
    const dayTable = screen.getByRole('table', { name: 'Revenue by day' });
    expect(within(dayTable).getAllByRole('columnheader')[0].textContent).toBe('Day');
    unmount();
    const hours = [{ day: '2026-12-03T07:00:00.000Z', value: 1 }, { day: '2026-12-03T08:00:00.000Z', value: 2 }];
    render(<TrendChart width={600} unit="hour" labelOf={k => `H:${k.slice(11, 13)}`} series={[{ label: 'Errors', points: hours }]} format={fmt} />);
    const hourTable = screen.getByRole('table', { name: 'Errors by hour' });
    expect(within(hourTable).getAllByRole('columnheader')[0].textContent).toBe('Hour');
    expect(within(hourTable).getByText('H:08')).toBeTruthy();
    expect(screen.getByRole('img', { name: /H:07 to H:08/ })).toBeTruthy();
  });

  it('names the year in the text alternative of a day chart that spans two years', () => {
    render(<TrendChart width={600} series={[{ label: 'Revenue', points: [{ day: '2026-12-30', value: 1 }, { day: '2027-01-02', value: 2 }] }]} format={fmt} />);
    expect(screen.getByRole('img', { name: /Revenue, Dec 30, 2026 to Jan 2, 2027, total/ })).toBeTruthy();
  });

  it('lists the previous-period figure per day and a dash where there is none', () => {
    render(<TrendChart width={600} series={[{ label: 'Revenue', points: pts }, { label: 'Previous period', points: prev, muted: true }]} format={fmt} />);
    const rows = within(screen.getByRole('table', { name: /Revenue/ })).getAllByRole('row');
    const cells = (r: HTMLElement) => within(r).getAllByRole('cell').map(c => c.textContent);
    expect(cells(rows[1])).toEqual(['Nov 1', fmt(1000), fmt(800)]);
    expect(cells(rows[2])).toEqual(['Nov 2', fmt(3000), '—']);
  });

  it('draws a mark for a single point and shows a sensible axis when every value is zero', () => {
    const { container } = render(<TrendChart width={600} series={[{ label: 'Revenue', points: [{ day: '2026-11-01', value: 0 }] }]} format={fmt} />);
    expect(container.querySelectorAll('.MuiLineChart-mark')).toHaveLength(1);
    const labels = Array.from(container.querySelectorAll('.MuiChartsAxis-left .MuiChartsAxis-tickLabel')).map(t => t.textContent);
    expect(labels).toEqual([fmt(0), fmt(5000), fmt(10000)]);
  });

  it('breaks the line where a day has no figure', () => {
    const { container } = render(
      <TrendChart width={600} format={fmt} series={[{ label: 'Revenue', points: pts }, { label: 'Previous period', points: prev, muted: true }]} />,
    );
    const lines = container.querySelectorAll('path.MuiLineChart-line');
    expect(lines).toHaveLength(2);
    expect((lines[0].getAttribute('d') || '').match(/M/g)).toHaveLength(1);
    // prev has a hole in the middle: two separate segments, not one line bridged across it
    expect((lines[1].getAttribute('d') || '').match(/M/g)).toHaveLength(2);
  });

  it('keeps every day at its own position over 400 days, and names the year when the range spans two', () => {
    const start = Date.UTC(2025, 0, 1);
    const days = Array.from({ length: 400 }, (_, i) => ({ day: new Date(start + i * 86400000).toISOString().slice(0, 10), value: i + 1 }));
    const { container } = render(<TrendChart width={900} series={[{ label: 'Revenue', points: days }]} format={fmt} />);
    const xs = Array.from(container.querySelectorAll('.MuiLineChart-mark')).map(m => Number(m.getAttribute('cx')));
    expect(xs).toHaveLength(400);
    xs.forEach((x, i) => { if (i) expect(x).toBeGreaterThan(xs[i - 1]); });
    const rows = within(screen.getByRole('table', { name: /Revenue/ })).getAllByRole('row');
    expect(within(rows[1]).getAllByRole('cell')[0].textContent).toMatch(/, 20\d\d$/);
  });

  it('leaves the year off when every day is in one year', () => {
    render(<TrendChart width={600} series={[{ label: 'Revenue', points: pts }]} format={fmt} />);
    const rows = within(screen.getByRole('table', { name: /Revenue/ })).getAllByRole('row');
    expect(within(rows[1]).getAllByRole('cell')[0].textContent).toBe('Nov 1');
  });

  it('caps the hidden table at the latest 92 days', () => {
    const start = Date.UTC(2026, 0, 1);
    const days = Array.from({ length: 120 }, (_, i) => ({ day: new Date(start + i * 86400000).toISOString().slice(0, 10), value: i }));
    render(<TrendChart width={900} series={[{ label: 'Revenue', points: days }]} format={fmt} />);
    const rows = within(screen.getByRole('table', { name: /Revenue/ })).getAllByRole('row');
    expect(rows).toHaveLength(93);
    expect(within(rows[92]).getAllByRole('cell')[1].textContent).toBe(fmt(119));
    expect(within(rows[1]).getAllByRole('cell')[1].textContent).toBe(fmt(28));
  });

  it('puts whole-unit, evenly stepped ticks on the axis, with a sensible axis when all values are zero', () => {
    expect(axisTicks(3000, 10000)).toEqual([0, 1000, 2000, 3000]);
    expect(axisTicks(3300, 10000)).toEqual([0, 1000, 2000, 3000, 4000]);
    expect(axisTicks(0, 10000)).toEqual([0, 5000, 10000]);
    expect(axisTicks(3, 10).every(Number.isInteger)).toBe(true);
  });
});

describe('AttentionPanel', () => {
  it('renders the empty sentence', () => {
    render(<MemoryRouter><AttentionPanel items={[]} /></MemoryRouter>);
    expect(screen.getByText('Nothing needs attention.')).toBeTruthy();
  });
});
