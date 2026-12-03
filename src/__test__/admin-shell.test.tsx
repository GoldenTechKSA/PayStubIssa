import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { adminApi } from '../components/admin/admin-api';
import { OPTOUT_KEY } from '../utils/telemetry-optout';
import { formatCents } from '../components/admin/format';
import { isAdminPath } from '../constants/page-meta';
import { TelemetryService } from '../services/telemetry-service';
import { T } from '../telemetry/codes';
import { StatTile } from '../components/admin/stat-tile';
import { StatusLabel } from '../components/admin/status-label';
import { BarTable } from '../components/admin/bar-table';

type Reply = { status: number; type?: string; body?: unknown };
let routes: Record<string, Reply>;

function mockFetch() {
  (global as any).fetch = jest.fn(async (url: string) => {
    const path = String(url).split('?')[0];
    const r = routes[path] ?? { status: 404, type: 'application/json', body: { error: { code: 'NOT_FOUND', message: 'x' } } };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? r.type ?? null : null) },
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})),
    };
  });
}

const JSON_T = 'application/json';
const SESSION = { signedIn: true, env: 'sandbox', tz: 'America/Los_Angeles', idleMinutes: 30 };
const unauthorized = { status: 401, type: JSON_T, body: { error: { code: 'ADMIN_SIGNED_OUT', message: 'Sign in to continue.' } } };

function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </ThemeProvider>,
  );
}

async function signInAttempt() {
  await userEvent.type(await screen.findByLabelText(/password/i), 'secret');
  await userEvent.type(screen.getByLabelText(/6-digit code/i), '123456');
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

beforeEach(() => {
  window.localStorage.clear();
  routes = {};
  mockFetch();
});

describe('admin area', () => {
  it('shows the sign-in form without the public header or footer when signed out', async () => {
    routes['/api/admin/auth/session'] = unauthorized;
    renderAt('/admin');
    const code = await screen.findByLabelText(/6-digit code/i);
    expect(code.getAttribute('inputmode')).toBe('numeric');
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(screen.getByLabelText(/password/i)).toBeTruthy();
    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.queryByRole('contentinfo')).toBeNull();
  });

  it('signs in: the shell and Overview appear and the telemetry opt-out is set', async () => {
    routes['/api/admin/auth/session'] = unauthorized;
    renderAt('/admin');
    await screen.findByLabelText(/password/i);
    routes['/api/admin/auth/login'] = { status: 204 };
    routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
    await signInAttempt();
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sales' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Orders' })).toBeTruthy();
    expect(screen.getByText('Sign out')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Operations' }).getAttribute('href')).toBe('/admin/operations');
    expect(screen.queryByText(/Coming in stage 3/)).toBeNull();
    expect(window.localStorage.getItem(OPTOUT_KEY)).toBeTruthy();
  });

  it('says so when the password or code is wrong', async () => {
    routes['/api/admin/auth/session'] = unauthorized;
    routes['/api/admin/auth/login'] = unauthorized;
    renderAt('/admin');
    await signInAttempt();
    expect(await screen.findByText('Sign-in failed. Check your password and code.')).toBeTruthy();
    expect(window.localStorage.getItem(OPTOUT_KEY)).toBeNull();
  });

  it('says so when sign-in is rate limited', async () => {
    routes['/api/admin/auth/session'] = unauthorized;
    routes['/api/admin/auth/login'] = { status: 429, type: JSON_T, body: { error: { code: 'ADMIN_LOCKED', message: 'x' } } };
    renderAt('/admin');
    await signInAttempt();
    expect(await screen.findByText('Too many attempts. Try again in 15 minutes.')).toBeTruthy();
  });

  it('tells a rate-limited sign-in to wait a minute, not fifteen', async () => {
    routes['/api/admin/auth/session'] = unauthorized;
    routes['/api/admin/auth/login'] = { status: 429, type: JSON_T, body: { error: { code: 'RATE_LIMITED', message: 'x' } } };
    renderAt('/admin');
    await signInAttempt();
    expect(await screen.findByText('Too many attempts. Wait a minute and try again.')).toBeTruthy();
  });

  it('reports an unavailable service when the answer is HTML', async () => {
    routes['/api/admin/auth/session'] = { status: 200, type: 'text/html', body: '<html></html>' };
    renderAt('/admin');
    expect(await screen.findByText('The admin service is unavailable.')).toBeTruthy();
  });

  it('returns to the sign-in form when a data call is refused as signed out', async () => {
    routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
    routes['/api/admin/sales'] = unauthorized;
    renderAt('/admin/sales');
    expect(await screen.findByRole('heading', { name: 'Sales' })).toBeTruthy();
    await act(async () => { await adminApi.sales('7d').catch(() => undefined); });
    await waitFor(() => expect(screen.getByLabelText(/6-digit code/i)).toBeTruthy());
  });
});

describe('admin path boundary and sign-out', () => {
  it('/administrator is a public path: header, footer and telemetry stay', async () => {
    routes['/api/payments/config'] = { status: 404, type: JSON_T, body: {} };
    renderAt('/administrator');
    expect(await screen.findByText('Page not found')).toBeTruthy();
    expect(screen.queryByRole('banner')).not.toBeNull();
    expect(screen.queryByRole('contentinfo')).not.toBeNull();
    expect(isAdminPath('/administrator')).toBe(false);
    expect(isAdminPath('/Admin/sales')).toBe(true);
    window.history.pushState({}, '', '/administrator');
    const svc = new TelemetryService({ fetch: jest.fn() as any, setInterval: (() => 1) as any, clearInterval: (() => {}) as any, echo: () => {} });
    svc.start({ enabled: true });
    svc.emit(T.APP_LOADED);
    expect(svc.queueLength()).toBe(1);
    window.history.pushState({}, '', '/');
  });

  it('keeps the signed-in screen and says so when sign-out fails', async () => {
    routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
    routes['/api/admin/auth/logout'] = { status: 500, type: JSON_T, body: { error: { code: 'ADMIN_ERROR', message: 'x' } } };
    renderAt('/admin');
    await userEvent.click(await screen.findByText('Sign out'));
    expect(await screen.findByText('Sign-out failed. Try again.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Overview' })).toBeTruthy();
  });
});

describe('shared admin components', () => {
  it('StatTile shows just New when there is no earlier figure to compare', () => {
    render(<StatTile label="Orders" value="3" delta={{ value: 3, previous: 0 }} />);
    expect(screen.getByText('New')).toBeTruthy();
  });

  it('StatTile shows label, value, a worded delta and a hint', () => {
    render(<StatTile label="Revenue" value={formatCents(5000)} delta={{ value: 110, previous: 100 }} hint="since Monday" />);
    expect(screen.getByText('Revenue')).toBeTruthy();
    expect(screen.getByText(formatCents(5000))).toBeTruthy();
    expect(screen.getByText(/\+10\.0% up/)).toBeTruthy();
    expect(screen.getByText('since Monday')).toBeTruthy();
  });

  it('StatusLabel names the state in words', () => {
    render(<StatusLabel state="disputed" />);
    expect(screen.getByText('Disputed')).toBeTruthy();
  });

  it('BarTable draws a proportional bar per row, or the empty text', () => {
    const { rerender } = render(<BarTable rows={[{ name: 'A', count: 4 }, { name: 'B', count: 2, secondary: 'x' }]} emptyText="none" />);
    const bars = screen.getAllByTestId('bar');
    expect(bars[0].getAttribute('data-percent')).toBe('100');
    expect(bars[1].getAttribute('data-percent')).toBe('50');
    rerender(<BarTable rows={[]} emptyText="Nothing yet" />);
    expect(screen.getByText('Nothing yet')).toBeTruthy();
  });
});
