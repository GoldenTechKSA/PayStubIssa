import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatCents } from '../components/admin/format';
import { adminApi } from '../components/admin/admin-api';
import type { SalesResponse } from '../components/admin/api-types';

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
      json: async () => r.body ?? {},
    };
  });
}

const FIXTURE: SalesResponse = {
  range: '30d',
  grossCents: { value: 123400, previous: 100000 },
  refundedCents: 1700,
  refundedOrders: 1,
  netCents: 121700,
  feesCents: null,
  paidOrders: { value: 14, previous: 10 },
  corrections: 2,
  stubs: 35,
  stubsPerOrder: 2.5,
  couponDiscountCents: 4321,
  couponOrders: 3,
  revenueByDay: [
    { day: '2026-11-01', value: 1000, previous: 800 },
    { day: '2026-11-02', value: 3000, previous: 2000 },
  ],
  tiers: [
    { key: '1', label: '1 stub', orders: 6, cents: 5000 },
    { key: '2', label: '2–4 stubs', orders: 8, cents: 9000 },
  ],
  coupons: [{ key: 'SAVE10', label: 'SAVE10', orders: 3, cents: 7000, discountCents: 700 }],
  correctionCodes: { issued: 5, used: 3, expired: 1 },
  weekdays: [
    { day: 0, orders: 4 }, { day: 1, orders: 3 }, { day: 2, orders: 0 }, { day: 3, orders: 2 },
    { day: 4, orders: 1 }, { day: 5, orders: 2 }, { day: 6, orders: 2 },
  ],
  templates: [
    { templateKey: 'template-simple', paid: 9, confirmed: 30 },
    { templateKey: 'template-modern', paid: 3, confirmed: null },
    { templateKey: null, paid: 2, confirmed: null },
  ],
  dispute: {
    windowFrom: '2026-09-01', windowTo: '2026-11-30', disputedCents: 2000, soldCents: 100000,
    rate: 0.02, thresholdRate: 0.015, disputes: 1, reversals: 0, refunds: 2, refundRate: 0.05,
  },
};

const TEMPLATES = [
  { configFile: '/configs/template-simple/paystub-config.xml', title: 'Standard Employee Paystub' },
  { configFile: '/configs/template-modern/paystub-config.xml', title: 'Modern Paystub' },
  { configFile: '/configs/template-sidebar/paystub-config.xml', title: 'Sidebar Stub' },
];

function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </ThemeProvider>,
  );
}

function serve(sales: unknown = FIXTURE, status = 200, templates: Reply = { status: 200, type: JSON_T, body: TEMPLATES }) {
  routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
  routes['/api/admin/sales'] = { status, type: JSON_T, body: sales };
  routes['/configs/template-configs.json'] = templates;
}

async function open(sales: unknown = FIXTURE) {
  serve(sales);
  renderAt('/admin/sales');
  await screen.findByText('Gross sales');
}

function tile(label: string) {
  return screen.getAllByText(label).find(e => e.tagName === 'P')!.parentElement as HTMLElement;
}

beforeEach(() => {
  window.localStorage.clear();
  routes = {};
  calls = [];
  mockFetch();
});

describe('Sales page', () => {
  it('shows the tiles', async () => {
    await open();
    expect(within(tile('Gross sales')).getByText(formatCents(123400))).toBeTruthy();
    expect(within(tile('Refunded / reversed')).getByText(formatCents(1700))).toBeTruthy();
    const net = tile('Net sales');
    expect(within(net).getByText(formatCents(121700))).toBeTruthy();
    expect(within(net).getByText('before PayPal fees')).toBeTruthy();
    const orders = tile('Paid orders');
    expect(within(orders).getByText('14')).toBeTruthy();
    expect(within(orders).getByText('+ 2 free corrections')).toBeTruthy();
    expect(within(tile('Stubs sold')).getByText('35')).toBeTruthy();
    const coupons = tile('Coupon discounts');
    expect(within(coupons).getByText(formatCents(4321))).toBeTruthy();
  });

  it('shows a PayPal fees line when fees are known', async () => {
    const fees = 3999;
    await open({ ...FIXTURE, feesCents: fees });
    const net = tile('Net sales');
    expect(within(net).getByText(formatCents(FIXTURE.netCents - fees))).toBeTruthy();
    expect(within(net).queryByText(formatCents(FIXTURE.netCents))).toBeNull();
    expect(within(net).queryByText('before PayPal fees')).toBeNull();
    expect(within(net).getByText(new RegExp('PayPal fees'))).toBeTruthy();
    expect(within(net).getByText(new RegExp(formatCents(3999).replace('$', '\\$')))).toBeTruthy();
  });

  it('puts two series on the chart when there are previous values, one otherwise', async () => {
    await open();
    const table = screen.getByRole('table', { name: /This period/ });
    expect(within(table).getAllByRole('columnheader').map(c => c.textContent)).toEqual(['Day', 'This period', 'Previous period']);
  });

  it('puts one series on the chart when nothing is known about the previous period', async () => {
    await open({ ...FIXTURE, revenueByDay: FIXTURE.revenueByDay.map(d => ({ ...d, previous: null })) });
    const table = screen.getByRole('table', { name: /This period/ });
    expect(within(table).getAllByRole('columnheader').map(c => c.textContent)).toEqual(['Day', 'This period']);
  });

  it('shows the dispute risk with the threshold, the estimate sentence and the refund rate', async () => {
    await open();
    const card = screen.getByText('Dispute risk').closest('div') as HTMLElement;
    expect(within(card).getByText('2.0%')).toBeTruthy();
    expect(within(card).getByText(/1\.5%/)).toBeTruthy();
    expect(within(card).getByText("Estimate. PayPal's Resolution Center is the authority.")).toBeTruthy();
    expect(within(card).getByText('5.0%')).toBeTruthy();
  });

  it('shows a dash for a rate that is null', async () => {
    await open({ ...FIXTURE, dispute: { ...FIXTURE.dispute, rate: null, refundRate: null } });
    const card = screen.getByText('Dispute risk').closest('div') as HTMLElement;
    expect(within(card).getAllByText('—').length).toBeGreaterThanOrEqual(2);
  });

  it('renders tiers, coupons and weekdays as bar tables and the correction codes as three figures', async () => {
    await open();
    const tiers = screen.getByRole('heading', { name: 'Order size' }).parentElement as HTMLElement;
    expect(within(tiers).getByText('2–4 stubs')).toBeTruthy();
    expect(within(tiers).getAllByTestId('bar')).toHaveLength(2);
    const coupons = screen.getByRole('heading', { name: 'Coupons' }).parentElement as HTMLElement;
    expect(within(coupons).getByText('SAVE10')).toBeTruthy();
    expect(within(coupons).getByText(new RegExp(formatCents(700).replace('$', '\\$')))).toBeTruthy();
    const days = screen.getByRole('heading', { name: 'Orders by weekday' }).parentElement as HTMLElement;
    expect(within(days).getAllByTestId('bar')).toHaveLength(7);
    expect(within(days).getByText('Mon')).toBeTruthy();
    const codes = screen.getByRole('heading', { name: 'Correction codes' }).parentElement as HTMLElement;
    expect(within(codes).getByText('Issued')).toBeTruthy();
    expect(within(codes).getByText('5')).toBeTruthy();
    expect(within(codes).getByText('Used')).toBeTruthy();
    expect(within(codes).getByText('Expired')).toBeTruthy();
  });

  it('lists templates by title with Confirmed and Paid, the unnamed row, and the gallery ones not chosen', async () => {
    await open();
    const section = screen.getByRole('heading', { name: 'Templates' }).parentElement as HTMLElement;
    expect(await within(section).findByText('Standard Employee Paystub')).toBeTruthy();
    const row = within(section).getByText('Standard Employee Paystub').closest('tr') as HTMLElement;
    expect(within(row).getAllByRole('cell').map(c => c.textContent)).toEqual(['Standard Employee Paystub', '30', '9']);
    const modern = within(section).getByText('Modern Paystub').closest('tr') as HTMLElement;
    expect(within(modern).getAllByRole('cell').map(c => c.textContent)).toEqual(['Modern Paystub', '—', '3']);
    expect(within(section).getAllByRole('columnheader').map(c => c.textContent)).toEqual(['Template', 'Confirmed', 'Paid']);
    const last = within(section).getByText('Before tracking by name').closest('tr') as HTMLElement;
    expect(within(last).getAllByRole('cell').map(c => c.textContent)).toEqual(['Before tracking by name', '—', '2']);
    expect(within(section).getByText('Not chosen in this period')).toBeTruthy();
    expect(within(section).getByText('Sidebar Stub')).toBeTruthy();
  });

  it('says template names are recorded from this release on when no row is named', async () => {
    await open({ ...FIXTURE, templates: [{ templateKey: null, paid: 5, confirmed: null }] });
    expect(await screen.findByText('Template names are recorded from this release on.')).toBeTruthy();
  });

  it('still renders, with the raw key and no not-chosen list, when the template list cannot be fetched', async () => {
    serve(FIXTURE, 200, { status: 500, type: JSON_T, body: {} });
    renderAt('/admin/sales');
    expect(await screen.findByText('template-simple')).toBeTruthy();
    expect(screen.queryByText('Not chosen in this period')).toBeNull();
    expect(screen.getByText('Gross sales')).toBeTruthy();
  });

  it('links Export CSV to the orders export for the range', async () => {
    await open();
    const link = screen.getByRole('link', { name: 'Export CSV' });
    expect(link.getAttribute('href')).toBe(adminApi.ordersCsvUrl('30d'));
    expect(link.hasAttribute('download')).toBe(true);
  });

  it('offers 7d, 30d, 90d, 12m and all time, and refetches on a choice', async () => {
    await open();
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(
      expect.arrayContaining(['7 days', '30 days', '90 days', '12 months', 'All time']),
    );
    expect(screen.queryByRole('button', { name: 'Today' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(calls.some(c => c.endsWith('/sales?range=7d'))).toBe(true));
  });

  it('shows an inline error with Try again', async () => {
    serve({ error: { code: 'ADMIN_ERROR', message: 'Boom' } }, 500);
    renderAt('/admin/sales');
    expect(await screen.findByText('Boom')).toBeTruthy();
    serve();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Gross sales')).toBeTruthy();
  });

  it('returns to the sign-in form when sales answers 401', async () => {
    serve({ error: { code: 'ADMIN_SIGNED_OUT', message: 'Sign in to continue.' } }, 401);
    renderAt('/admin/sales');
    expect(await screen.findByLabelText(/6-digit code/i)).toBeTruthy();
  });
});
