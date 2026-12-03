import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatCents, formatDay, formatRate } from '../components/admin/format';
import type { VisitorsResponse } from '../components/admin/api-types';
import { OPTOUT_KEY } from '../utils/telemetry-optout';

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

const FIXTURE: VisitorsResponse = {
  range: '30d',
  fromRollup: false,
  partial: false,
  untrackedBefore: null,
  visitors: { value: 1234, previous: 1000 },
  visitorsPartial: false,
  sessions: 1500,
  newVisitors: 900,
  returningVisitors: 334,
  pagesPerSession: 2.4,
  medianSessionSeconds: 95,
  onePageShare: { count: 600, of: 1500 },
  returningBuyers: { count: 3, of: 30 },
  byDay: [
    { day: '2026-11-01', visitors: 40, started: 10 },
    { day: '2026-11-02', visitors: 55, started: 12 },
  ],
  devices: [
    { device: 'phone', sessions: 900, buyers: 18 },
    { device: 'desktop', sessions: 12, buyers: 1 },
  ],
  hours: Array.from({ length: 24 }, (_, h) => h),
  sources: [
    { source: 'google', label: 'Google', sessions: 800, started: 200, buyers: 16, revenueCents: 14000 },
    { source: 'bing', label: 'Bing', sessions: 12, started: 3, buyers: 1, revenueCents: 899 },
  ],
  campaigns: [{ source: 'campaign:spring', label: 'Campaign: spring', sessions: 50, started: 20, buyers: 2, revenueCents: 1800 }],
  pages: [{ path: '/create', views: 700, landings: 50, exits: 300 }, { path: '/', views: 900, landings: 800, exits: null }],
};

function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><App /><Where /></MemoryRouter>
    </ThemeProvider>,
  );
}
function Where() {
  return <span data-testid="where">{useLocation().search}</span>;
}

function serve(body: unknown = FIXTURE, status = 200) {
  routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
  routes['/api/admin/visitors'] = { status, type: JSON_T, body };
}
async function open(body: unknown = FIXTURE, path = '/admin/visitors') {
  serve(body);
  renderAt(path);
  await screen.findByText('Left after one page');
}
function tile(label: string) {
  return screen.getAllByText(label).find(e => e.tagName === 'P')!.parentElement as HTMLElement;
}
function card(title: string) {
  return screen.getByRole('heading', { name: title }).parentElement as HTMLElement;
}
const last = () => calls[calls.length - 1];

beforeEach(() => {
  window.localStorage.clear();
  routes = {};
  calls = [];
  mockFetch();
});

describe('Visitors page', () => {
  it('shows the tiles, the chart with two series, devices, hours, sources, campaigns and pages', async () => {
    await open();
    expect(within(tile('Visitors')).getByText('1,234')).toBeTruthy();
    expect(within(tile('Visitors')).getByText(/\+23\.4% up/)).toBeTruthy();
    expect(within(tile('Left after one page')).getByText(formatRate(600, 1500))).toBeTruthy();
    expect(within(tile('Returning buyers')).getByText(formatRate(3, 30))).toBeTruthy();
    expect(within(tile('Median visit length')).getByText('1:35')).toBeTruthy();
    const chart = screen.getByRole('table', { name: /Visitors by day/ });
    expect(within(chart).getAllByRole('columnheader').map(c => c.textContent)).toEqual(['Day', 'Visitors', 'Started a stub']);
    const devices = card('Devices');
    expect(within(devices).getByText('Phone')).toBeTruthy();
    expect(within(devices).getByText(formatRate(18, 900))).toBeTruthy();
    expect(within(card('Visits by hour')).getAllByTestId('bar')).toHaveLength(24);
    const sources = card('Sources');
    const bing = within(sources).getByText('Bing').closest('tr') as HTMLElement;
    // 12 sessions is under the rate floor, so "Bought" is a dash
    expect(within(bing).getAllByText(formatRate(1, 12))).toHaveLength(2); // Started and Bought
    expect(formatRate(1, 12)).toBe('—');
    const google = within(sources).getByText('Google').closest('tr') as HTMLElement;
    expect(within(google).getByText(formatRate(16, 800))).toBeTruthy();
    expect(within(google).getByText(formatCents(14000))).toBeTruthy();
    expect(within(card('Campaigns')).getByText('Campaign: spring')).toBeTruthy();
    expect(within(card('Pages')).getByText('/create')).toBeTruthy();
    expect(screen.getByText('Bots and opted-out browsers are left out. Returning buyers are counted per browser.')).toBeTruthy();
    expect(screen.queryByText(/grouped under Other/)).toBeNull();
  });

  it('refetches with a device filter and writes it to the URL', async () => {
    await open();
    await userEvent.click(screen.getByRole('combobox', { name: 'Device' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Phone' }));
    await waitFor(() => expect(last()).toContain('device=phone'));
    expect(screen.getByTestId('where').textContent).toContain('device=phone');
  });

  it('refetches with a source filter from the sources the page listed', async () => {
    await open();
    await userEvent.click(screen.getByRole('combobox', { name: 'Source' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Google' }));
    await waitFor(() => expect(last()).toContain('source=google'));
    expect(screen.getByTestId('where').textContent).toContain('source=google');
  });

  it('on 12 months and all time disables the filters, hides the hours and explains', async () => {
    await open({ ...FIXTURE, range: '12m', fromRollup: true, hours: null, medianSessionSeconds: null, returningBuyers: null }, '/admin/visitors?range=12m');
    expect(screen.getByText('Filters need visit-level data, which is kept for 90 days.')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Device' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('combobox', { name: 'Source' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('Visits by hour')).toBeNull();
    expect(screen.getByText('In long ranges, sources that fewer than 3 visitors came from on a day are grouped under Other.')).toBeTruthy();
  });

  it('clears a set filter, in the request and the URL, when the range changes to a long one', async () => {
    await open(FIXTURE, '/admin/visitors?device=phone&source=google');
    expect(calls.some(c => c.includes('device=phone') && c.includes('source=google'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: '12 months' }));
    await waitFor(() => expect(last()).toContain('range=12m'));
    expect(last()).not.toContain('device');
    expect(last()).not.toContain('source');
    expect(screen.getByTestId('where').textContent).not.toContain('device');
    expect(screen.getByTestId('where').textContent).not.toContain('source');
  });

  it('never sends a filter that is in the address of a long range', async () => {
    await open({ ...FIXTURE, fromRollup: true, hours: null }, '/admin/visitors?range=all&device=phone');
    expect(calls.filter(c => c.includes('/visitors')).every(c => !c.includes('device'))).toBe(true);
  });

  it('notes the date source and device tracking began', async () => {
    await open({ ...FIXTURE, untrackedBefore: '2026-11-05' });
    expect(screen.getByText(`Traffic source and device are recorded from ${formatDay('2026-11-05')}; earlier visits show as Unknown.`)).toBeTruthy();
  });

  it('notes days with no stored figures when partial', async () => {
    await open({ ...FIXTURE, partial: true });
    expect(screen.getByText(/Some days in this range have no stored figures/)).toBeTruthy();
  });

  it('captions the Visitors tile quietly when monthly figures are missing, and shows no comparison without a previous', async () => {
    await open({ ...FIXTURE, fromRollup: true, hours: null, visitorsPartial: true, visitors: { value: 500, previous: null } });
    const t = tile('Visitors');
    expect(within(t).getByText(/Some months have no stored monthly figure and are not counted/)).toBeTruthy();
    expect(within(t).queryByText(/previous period|New|0\.0%/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reflects and sets the opt-out flag', async () => {
    window.localStorage.setItem(OPTOUT_KEY, '1');
    await open();
    const sw = screen.getByRole('switch', { name: "Don't count this browser" }) as HTMLInputElement;
    expect(sw.checked).toBe(true);
    await userEvent.click(sw);
    expect(window.localStorage.getItem(OPTOUT_KEY)).toBeNull();
    await userEvent.click(sw);
    expect(window.localStorage.getItem(OPTOUT_KEY)).toBe('1');
  });

  it('shows an error with Try again', async () => {
    serve({ error: { code: 'X', message: 'It broke' } }, 500);
    renderAt('/admin/visitors');
    expect(await screen.findByText('It broke')).toBeTruthy();
    serve();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Left after one page')).toBeTruthy();
  });

  it('explains a range too large to read live, pointing to 12 months', async () => {
    serve({ error: { code: 'RANGE_TOO_LARGE', message: 'server words' } }, 400);
    renderAt('/admin/visitors?range=90d');
    expect(await screen.findByText('This range holds too many visits to read live. Choose a shorter range, or 12 months, which reads the stored daily totals.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('ignores a source filter longer than 64 characters in the address', async () => {
    await open(FIXTURE, `/admin/visitors?source=${'a'.repeat(65)}`);
    expect(calls.filter(c => c.includes('/visitors')).every(c => !c.includes('source='))).toBe(true);
  });

  it('has a Visitors link in the navigation', async () => {
    await open();
    expect(screen.getByRole('link', { name: 'Visitors' })).toBeTruthy();
  });
});
