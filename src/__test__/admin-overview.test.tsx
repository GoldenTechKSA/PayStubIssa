import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatCents, formatRate } from '../components/admin/format';
import type { OverviewResponse } from '../components/admin/api-types';
import { TrendChart } from '../components/admin/trend-chart';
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
};

function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </ThemeProvider>,
  );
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
  });

  it('lists attention items in order with the level as a word and links to the order', async () => {
    serve();
    renderAt('/admin');
    const items = await screen.findAllByRole('listitem', { name: undefined });
    const text = items.map(i => i.textContent).join('|');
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
    renderAt('/admin');
    await screen.findByText(formatCents(FIXTURE.revenueCents.value));
    expect(calls.some(c => c.endsWith('/overview?range=30d'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(calls.some(c => c.endsWith('/overview?range=7d'))).toBe(true));
  });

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
  const pts = FIXTURE.revenueByDay;
  const fmt = (v: number) => formatCents(v);

  it('has a text alternative and a legend only for two series', () => {
    const { rerender } = render(<TrendChart series={[{ label: 'Revenue', points: pts }]} format={fmt} />);
    expect(screen.getByRole('img', { name: /Revenue/ })).toBeTruthy();
    expect(screen.queryByTestId('chart-legend')).toBeNull();
    expect(screen.getByRole('table', { name: /Revenue/ })).toBeTruthy();
    rerender(<TrendChart series={[{ label: 'Revenue', points: pts }, { label: 'Previous period', points: pts, muted: true }]} format={fmt} />);
    expect(screen.getByTestId('chart-legend').textContent).toMatch(/Previous period/);
  });

  it('shows day and values in a tooltip on hover', async () => {
    render(<TrendChart series={[{ label: 'Revenue', points: pts }]} format={fmt} />);
    const svg = screen.getByRole('img', { name: /Revenue/ });
    svg.getBoundingClientRect = () => ({ left: 0, width: 720, top: 0, height: 190, right: 720, bottom: 190, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    await userEvent.hover(svg, { clientX: 700 } as any);
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.mouseMove(svg, { clientX: 700, clientY: 50 });
    expect(await screen.findByTestId('chart-tooltip')).toBeTruthy();
    expect(screen.getByTestId('chart-tooltip').textContent).toContain(fmt(2000));
  });
});

describe('AttentionPanel', () => {
  it('renders the empty sentence', () => {
    render(<MemoryRouter><AttentionPanel items={[]} /></MemoryRouter>);
    expect(screen.getByText('Nothing needs attention.')).toBeTruthy();
  });
});
