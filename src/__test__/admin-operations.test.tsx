import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatBytes, formatCents, formatDay, formatHour, formatMs } from '../components/admin/format';
import type { OperationsResponse } from '../components/admin/api-types';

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

const FIXTURE: OperationsResponse = {
  range: '24h',
  api: { startedAt: '2026-12-02T18:30:00.000Z', restarts: 3, requests: 5000, errors5xx: 25, errorRate: 0.005, p50Ms: 84, p95Ms: 1200 },
  paypal: { env: 'live', webhookConfigured: true, lastWebhookAt: '2026-12-03T01:00:00.000Z' },
  pageLoad: { p50Ms: 900, p75Ms: 2500, samples: 321, tooMany: false },
  storage: { databaseBytes: 5 * 1024 * 1024, diskUsedShare: 0.42, processRssBytes: 150 * 1024 * 1024 },
  errorsOverTime: Array.from({ length: 24 }, (_, h) => ({
    at: `2026-12-02T${String(h).padStart(2, '0')}:00:00.000Z`, browser: h % 3, server: h % 2,
  })),
  checkout: {
    ordersStarted: 11, captured: 7, captureFailed: 2, createFailed: 1, buttonsFailed: 3,
    pdfGenerated: 6, pdfFailed: 4, pdfFailedAboveNormal: true, mismatchShown: 5,
  },
  topErrors: [
    { code: 1901, name: 'error.uncaught', message: 'Cannot read properties of undefined', count: 12, sessions: 9, lastAt: '2026-12-03T00:30:00.000Z' },
    { code: 2103, name: 'orders.capture_failed', message: '<img src=x onerror=alert(1)>', count: 2, sessions: 2, lastAt: '2026-12-02T22:00:00.000Z' },
  ],
  topErrorsTooMany: false,
  webhookEvents: [
    { at: '2026-12-03T01:00:00.000Z', eventType: 'PAYMENT.CAPTURE.COMPLETED', outcome: 'completed', cents: 1798 },
    { at: '2026-12-02T20:00:00.000Z', eventType: 'CUSTOMER.DISPUTE.CREATED', outcome: 'recorded', cents: null },
  ],
  intake: { days: ['2026-12-02', '2026-12-03'], webhookRejected: 1, batchesRejected: 4, scrubbed: 6 },
  audit: [
    { at: '2026-12-03T02:00:00.000Z', event: 'login_ok', ip: '203.0.113.9', userAgent: 'Mozilla/5.0 Test', orderId: null },
    { at: '2026-12-03T02:05:00.000Z', event: 'order_viewed', ip: '203.0.113.9', userAgent: 'Mozilla/5.0 Test', orderId: 'ord_12345678abcdef' },
    { at: '2026-12-03T01:00:00.000Z', event: 'login_failed', ip: null, userAgent: null, orderId: null },
    { at: '2026-12-03T00:00:00.000Z', event: 'mystery_event' as any, ip: null, userAgent: null, orderId: null },
  ],
  retention: { oldestTelemetryDay: '2026-09-04', oldestOrderAt: '2026-10-12T17:00:00.000Z', lastPrune: '2026-12-03T00:10:00.000Z', lastRollup: null },
  slowRoutes: [
    { route: '/api/payments/orders/:id/capture', requests: 40, p95Ms: 3400, errors5xx: 2 },
    { route: 'unmatched', requests: 90, p95Ms: 12, errors5xx: 0 },
  ],
};

function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </ThemeProvider>,
  );
}
function serve(body: unknown = FIXTURE, status = 200) {
  routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
  routes['/api/admin/operations'] = { status, type: JSON_T, body };
}
async function open(body: unknown = FIXTURE, path = '/admin/operations') {
  serve(body);
  renderAt(path);
  await screen.findByRole('heading', { name: 'Operations' });
  await screen.findByText('Checkout health');
}
function tile(label: string) {
  return screen.getAllByText(label).find(e => e.tagName === 'P')!.parentElement as HTMLElement;
}
function card(title: string) {
  return screen.getByRole('heading', { name: title }).parentElement as HTMLElement;
}
const opCalls = () => calls.filter(c => c.includes('/operations'));

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  routes = {};
  calls = [];
  mockFetch();
});

describe('Operations page', () => {
  it('offers 24 hours, 7 days and 30 days and requests the default range', async () => {
    await open();
    const group = screen.getByRole('group', { name: 'Date range' });
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['24 hours', '7 days', '30 days']);
    expect(opCalls()).toEqual(['/api/admin/operations?range=24h']);
    await userEvent.click(within(group).getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(opCalls().pop()).toBe('/api/admin/operations?range=7d'));
  });

  it('shows six status tiles', async () => {
    await open();
    expect(within(tile('API')).getByText(/Running since/)).toBeTruthy();
    expect(within(tile('API')).getByText('3 restarts in this period')).toBeTruthy();
    expect(within(tile('Server errors')).getByText('0.5%')).toBeTruthy();
    expect(within(tile('API speed')).getByText(`${formatMs(84)} typical`)).toBeTruthy();
    expect(within(tile('API speed')).getByText(`Slowest 1 in 20: ${formatMs(1200)}`)).toBeTruthy();
    expect(within(tile('Page load')).getByText(`${formatMs(900)} typical`)).toBeTruthy();
    expect(within(tile('Database')).getByText(formatBytes(5 * 1024 * 1024))).toBeTruthy();
    expect(within(tile('Disk used')).getByText('42%')).toBeTruthy();
  });

  it('shows a dash for unknown speeds, database and disk, and no restarts line at zero', async () => {
    await open({
      ...FIXTURE,
      api: { ...FIXTURE.api, restarts: 0, requests: 0, errors5xx: 0, errorRate: null, p50Ms: null, p95Ms: null },
      pageLoad: { p50Ms: null, p75Ms: null, samples: 0, tooMany: false },
      storage: { databaseBytes: null, diskUsedShare: null, processRssBytes: 1024 },
    });
    expect(within(tile('API speed')).getAllByText(/—/).length).toBeGreaterThan(0);
    expect(within(tile('Page load')).getAllByText(/—/).length).toBeGreaterThan(0);
    expect(within(tile('Database')).getByText('—')).toBeTruthy();
    expect(within(tile('Disk used')).getByText('—')).toBeTruthy();
    expect(within(tile('Server errors')).getByText('—')).toBeTruthy();
    expect(screen.queryByText(/restarts? in this period/)).toBeNull();
  });

  it('shows the server error rate only from 20 requests, and always the counts', async () => {
    await open({ ...FIXTURE, api: { ...FIXTURE.api, requests: 3, errors5xx: 1, errorRate: 1 / 3 } });
    expect(within(tile('Server errors')).getByText('—')).toBeTruthy();
    expect(within(tile('Server errors')).getByText('1 of 3 requests')).toBeTruthy();
  });

  it('shows the server error rate at 20 requests', async () => {
    await open({ ...FIXTURE, api: { ...FIXTURE.api, requests: 20, errors5xx: 1, errorRate: 0.05 } });
    expect(within(tile('Server errors')).getByText('5.0%')).toBeTruthy();
  });

  it('says so when the API start time is unknown', async () => {
    await open({ ...FIXTURE, api: { ...FIXTURE.api, startedAt: null } });
    expect(within(tile('API')).getByText('Running since —')).toBeTruthy();
  });

  it('withholds page-load speeds when there are too many to measure', async () => {
    await open({ ...FIXTURE, pageLoad: { p50Ms: null, p75Ms: null, samples: null, tooMany: true } });
    expect(screen.getByText('Too many page loads in this range to measure live.')).toBeTruthy();
    expect(within(tile('Page load')).getAllByText(/—/).length).toBeGreaterThan(0);
  });

  it('draws the errors chart with a legend of two series', async () => {
    await open();
    const chart = card('Errors over time');
    const table = within(chart).getByRole('table', { name: /In the browser by hour/ });
    expect(within(table).getAllByRole('columnheader').map(c => c.textContent)).toEqual(['Hour', 'In the browser', 'On the server']);
    expect(within(table).getAllByRole('row')).toHaveLength(25);
    const firstRow = within(table).getAllByRole('row')[1];
    expect(within(firstRow).getAllByRole('cell')[0].textContent).toBe(formatHour(FIXTURE.errorsOverTime[0].at, SESSION.tz));
    const legend = chart.querySelector('.MuiChartsLegend-root') as HTMLElement;
    expect(legend).not.toBeNull();
    expect(within(legend).getByText('In the browser')).toBeTruthy();
    expect(within(legend).getByText('On the server')).toBeTruthy();
  });

  it('lists every checkout count and flags a PDF failure rate above normal', async () => {
    await open();
    const c = card('Checkout health');
    const row = (label: string) => within(c).getByText(label).closest('tr') as HTMLElement;
    const counts: Array<[string, number]> = [
      ['Orders started', 11], ['Payments captured', 7], ['Captures that failed', 2], ['Orders that could not be created', 1],
      ['PayPal buttons that failed to load', 3], ['PDFs made', 6], ['PDFs that failed', 4], ['"Not the stub you paid for" shown', 5],
    ];
    for (const [label, n] of counts) expect(within(row(label)).getByText(new RegExp(`^${n}\\b`))).toBeTruthy();
    expect(within(row('PDFs that failed')).getByText(/above normal/)).toBeTruthy();
    expect(within(row('PDFs made')).queryByText(/above normal/)).toBeNull();
  });

  it('leaves out "above normal" when the PDF failures are ordinary', async () => {
    await open({ ...FIXTURE, checkout: { ...FIXTURE.checkout, pdfFailedAboveNormal: false } });
    expect(screen.queryByText(/above normal/)).toBeNull();
  });

  it('shows top errors with code, name and message, and renders a hostile message as text', async () => {
    await open();
    const c = card('Top errors');
    expect(within(c).getByText('[1901]')).toBeTruthy();
    expect(within(c).getByText('error.uncaught')).toBeTruthy();
    expect(within(c).getByText('Cannot read properties of undefined')).toBeTruthy();
    expect(within(c).getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('tells apart "no errors" from "too many errors to list"', async () => {
    await open({ ...FIXTURE, topErrors: [], topErrorsTooMany: false });
    expect(within(card('Top errors')).getByText('No errors in this range.')).toBeTruthy();
  });

  it('explains when there are too many errors to list', async () => {
    await open({ ...FIXTURE, topErrors: [], topErrorsTooMany: true });
    const c = card('Top errors');
    expect(within(c).getByText('Too many errors in this range to list live. Choose a shorter range.')).toBeTruthy();
    expect(within(c).queryByText('No errors in this range.')).toBeNull();
  });

  it('lists webhook events with the amount formatted by the money helper, and a dash when there is none', async () => {
    await open();
    const c = card('PayPal webhook events');
    const first = within(c).getByText('PAYMENT.CAPTURE.COMPLETED').closest('tr') as HTMLElement;
    expect(within(first).getByText('completed')).toBeTruthy();
    expect(within(first).getByText(formatCents(1798))).toBeTruthy();
    const second = within(c).getByText('CUSTOMER.DISPUTE.CREATED').closest('tr') as HTMLElement;
    expect(within(second).getByText('—')).toBeTruthy();
  });

  it('shows the intake counters and the local days the daily ones cover', async () => {
    await open();
    const c = card('Telemetry intake');
    expect(within(c).getByText(new RegExp(`${formatDay('2026-12-02')} and ${formatDay('2026-12-03')}`))).toBeTruthy();
    expect((within(c).getByText('Webhook events refused').closest('tr') as HTMLElement).textContent).toContain('1');
    expect((within(c).getByText('Telemetry batches refused').closest('tr') as HTMLElement).textContent).toContain('4');
    expect((within(c).getByText('Values removed for privacy').closest('tr') as HTMLElement).textContent).toContain('6');
  });

  it('lists slow routes and names the unmatched one in plain words', async () => {
    await open();
    const c = card('Slowest routes');
    const capture = within(c).getByText('/api/payments/orders/:id/capture').closest('tr') as HTMLElement;
    expect(within(capture).getByText(formatMs(3400))).toBeTruthy();
    const other = within(c).getByText('No matching route').closest('tr') as HTMLElement;
    expect(within(other).getByText('90')).toBeTruthy();
    expect(within(c).queryByText('unmatched')).toBeNull();
    expect(within(c).getByText(/matched no route.*(rate-limited|turned away).*malformed/i)).toBeTruthy();
  });

  it('writes the sign-in log in words and links a viewed order', async () => {
    await open();
    const c = card('Admin sign-in log');
    expect(within(c).getAllByText('203.0.113.9').length).toBe(2);
    expect(within(c).getAllByText('Mozilla/5.0 Test').length).toBe(2);
    expect(within(c).getByText('Signed in')).toBeTruthy();
    expect(within(c).getByText('Failed sign-in attempt')).toBeTruthy();
    expect(within(c).getByText(/Viewed order/)).toBeTruthy();
    expect(within(c).getByText('mystery_event')).toBeTruthy();
    const link = within(c).getByRole('link');
    expect(link.getAttribute('href')).toBe('/admin/orders/ord_12345678abcdef');
  });

  it('shows the four retention facts with a dash for unknown ones', async () => {
    await open();
    const c = card('Data retention');
    const row = (label: string) => (within(c).getByText(label).closest('tr') as HTMLElement).textContent as string;
    expect(row('Oldest telemetry')).toContain(formatDay('2026-09-04'));
    expect(row('Oldest order')).toContain('Oct 12, 2026');
    expect(row('Last clean-up')).toContain('Dec');
    expect(row('Last daily roll-up')).toContain('—');
  });

  it('shows PayPal environment and webhook state', async () => {
    await open();
    const c = card('Checkout health');
    expect(within(c).getByText(/PayPal live/)).toBeTruthy();
    expect(within(c).getByText('Webhook set up')).toBeTruthy();
  });

  it('ignores an older reply that arrives after a newer one', async () => {
    serve();
    let releaseFirst: (v: unknown) => void = () => undefined;
    const first = new Promise(r => { releaseFirst = r; });
    const base = (global as any).fetch as (u: string, i: unknown) => Promise<unknown>;
    let n = 0;
    (global as any).fetch = jest.fn(async (url: string, init: any) => {
      if (String(url).includes('/operations')) {
        n += 1;
        if (n === 1) {
          calls.push(String(url));
          await first;
          return { ok: true, status: 200, headers: { get: () => JSON_T }, text: async () => JSON.stringify({ ...FIXTURE, range: '24h', checkout: { ...FIXTURE.checkout, ordersStarted: 111 } }) };
        }
      }
      return base(url, init);
    });
    renderAt('/admin/operations');
    await screen.findByRole('heading', { name: 'Operations' });
    await waitFor(() => expect(n).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    await screen.findByText('Checkout health');
    releaseFirst(undefined);
    await new Promise(r => setTimeout(r, 20));
    const row = within(card('Checkout health')).getByText('Orders started').closest('tr') as HTMLElement;
    expect(row.textContent).toContain('11');
    expect(row.textContent).not.toContain('111');
  });

  it('falls back to the default for a range typed by hand, without sending it', async () => {
    await open(FIXTURE, '/admin/operations?range=90d');
    expect(opCalls()).toEqual(['/api/admin/operations?range=24h']);
    expect(screen.getByRole('button', { name: '24 hours' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a range in the address', async () => {
    await open({ ...FIXTURE, range: '7d' }, '/admin/operations?range=7d');
    expect(opCalls()).toEqual(['/api/admin/operations?range=7d']);
  });

  it('shows an error with Try again', async () => {
    serve({ error: { code: 'X', message: 'It broke' } }, 500);
    renderAt('/admin/operations');
    expect(await screen.findByText('It broke')).toBeTruthy();
    serve();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Checkout health')).toBeTruthy();
  });

  it('goes back to sign-in on a 401', async () => {
    serve({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
    renderAt('/admin/operations');
    expect(await screen.findByRole('button', { name: /sign in/i })).toBeTruthy();
  });

  it('writes nothing to local or session storage', async () => {
    await open();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('is reachable from the navigation', async () => {
    serve();
    renderAt('/admin');
    const link = await screen.findByRole('link', { name: 'Operations' });
    expect(link.getAttribute('href')).toBe('/admin/operations');
    expect(screen.queryByText('Coming in stage 3')).toBeNull();
  });
});

describe('Needs attention rules from the server', () => {
  it.each([['api-errors', 'serious', 'Serious'], ['disk-space', 'warning', 'Warning'], ['restarts', 'warning', 'Warning']])(
    'links the %s item to Operations',
    async (key, level, word) => {
      routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
      routes['/api/admin/overview'] = {
        status: 200, type: JSON_T,
        body: { range: '30d', attention: [{ level, key, text: `Item ${key}`, link: { section: 'operations' } }], revenueCents: { value: 0, previous: null }, paidOrders: { value: 0, previous: null }, visitors: null, tooManyVisits: false, conversion: { rate: null, buyers: 0, visitors: 0 }, averageOrderCents: null, stubsPerOrder: null, refundedCents: 0, refundedOrders: 0, revenueByDay: [], funnel: null, buyersBySource: null, latestOrders: [], webhook: { configured: true, lastAt: null } },
      };
      renderAt('/admin');
      const link = await screen.findByRole('link', { name: `Item ${key}` });
      expect(link.getAttribute('href')).toBe('/admin/operations');
      expect(link.closest('li')!.textContent).toContain(word);
    },
  );
});
