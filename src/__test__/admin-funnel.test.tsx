import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatCents, formatDuration, formatRate } from '../components/admin/format';
import type { FunnelResponse, FunnelStage } from '../components/admin/api-types';

type Reply = { status: number; type?: string; body?: unknown };
let routes: Record<string, Reply | ((url: string) => Reply | Promise<Reply>)>;
let calls: string[];

const JSON_T = 'application/json';
const SESSION = { signedIn: true, env: 'sandbox', tz: 'America/Los_Angeles', idleMinutes: 30 };

function mockFetch() {
  (global as any).fetch = jest.fn(async (url: string) => {
    calls.push(String(url));
    const path = String(url).split('?')[0];
    const entry = routes[path];
    const r: Reply = entry
      ? (typeof entry === 'function' ? await entry(String(url)) : entry)
      : { status: 404, type: JSON_T, body: { error: { code: 'NOT_FOUND', message: 'x' } } };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? r.type ?? null : null) },
      text: async () => JSON.stringify(r.body ?? {}),
      json: async () => r.body ?? {},
    };
  });
}

const COUNTS: Record<FunnelStage, number> = {
  visited: 1000, started: 400, step1: 300, step2: 250, step3: 200, step4: 180, step5: 150, agreed: 100, paypal: 80, paid: 30, downloaded: 25,
};
const stagesOf = (counts: Record<FunnelStage, number>, previous: number | null = null) =>
  (Object.keys(counts) as FunnelStage[]).map(stage => ({ stage, sessions: counts[stage], previous }));

const FIXTURE: FunnelResponse = {
  range: '30d',
  stages: stagesOf(COUNTS),
  biggestLoss: { from: 'step5', to: 'agreed', lost: 50, of: 150 },
  medianSecondsToPay: 605,
  slowestStep: { step: 3, medianSeconds: 140 },
  draftResumedBuyers: { count: 6, of: 30 },
  checkout: { cancelled: 12, failed: 3, couponApplied: 7, couponRejected: 2, paidNotDownloaded: 5, opened: 80 },
  exits: [0, 1, 2, 3, 4, 5].map(step => ({ step, left: 10 + step, wentBack: step })),
  offers: [
    { key: 'bundle:hero', label: 'Bundle and Save (home page)', clicks: 100, buyers: 10, averageOrderCents: 2400 },
    { key: 'tier:1', label: 'Single Stub card', clicks: 12, buyers: 1, averageOrderCents: 899 },
  ],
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
  routes['/api/admin/funnel'] = { status, type: JSON_T, body };
}
async function open(body: unknown = FIXTURE, path = '/admin/funnel') {
  serve(body);
  renderAt(path);
  await screen.findByRole('list', { name: 'Funnel stages' });
}
const rows = () => within(screen.getByRole('list', { name: 'Funnel stages' })).getAllByRole('listitem');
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

describe('Funnel page', () => {
  it('lists eleven stages with plain labels, counts and the share lost', async () => {
    await open();
    const list = rows();
    expect(list).toHaveLength(11);
    expect(within(list[0]).getByText('Visited the site')).toBeTruthy();
    expect(within(list[0]).getByText('1,000')).toBeTruthy();
    expect(within(list[1]).getByText('Started the wizard')).toBeTruthy();
    expect(within(list[1]).getByText(`▼ ${formatRate(600, 1000)} lost`)).toBeTruthy();
    expect(within(list[2]).getByText('1 Company done')).toBeTruthy();
    expect(within(list[10]).getByText('Downloaded or printed')).toBeTruthy();
    expect(within(list[10]).getByText(`▼ ${formatRate(5, 30)} lost`)).toBeTruthy();
  });

  it('marks the biggest loss with words and states it in a card', async () => {
    await open();
    const list = rows();
    expect(within(list[7]).getByText('Biggest leak')).toBeTruthy();
    expect(within(list[6]).queryByText('Biggest leak')).toBeNull();
    const c = card('Biggest leak');
    expect(within(c).getByText(/5 Template done/)).toBeTruthy();
    expect(within(c).getByText(/Agreed to the terms/)).toBeTruthy();
    expect(within(c).getByText(new RegExp(`${formatRate(50, 150).replace('.', '\\.')} lost`))).toBeTruthy();
    expect(within(c).getByText(/50 of 150/)).toBeTruthy();
  });

  it('hides the biggest leak card when there is none', async () => {
    await open({ ...FIXTURE, biggestLoss: null });
    expect(screen.queryByRole('heading', { name: 'Biggest leak' })).toBeNull();
    expect(screen.queryByText('Biggest leak')).toBeNull();
  });

  it('shows speed, checkout detail, exits and offers', async () => {
    await open();
    const speed = card('Speed');
    expect(within(speed).getByText(formatDuration(605))).toBeTruthy();
    expect(within(speed).getByText(/Earnings/)).toBeTruthy();
    expect(within(speed).getByText(formatDuration(140), { exact: false })).toBeTruthy();
    expect(within(speed).getByText(formatRate(6, 30))).toBeTruthy();
    const checkout = card('Checkout');
    expect(within(checkout).getByText('PayPal cancelled').nextSibling?.textContent).toBe('12');
    expect(within(checkout).getByText('Paid but not downloaded').nextSibling?.textContent).toBe('5');
    expect(within(checkout).getByText('Coupons rejected').nextSibling?.textContent).toBe('2');
    const exits = within(card('Where people leave the wizard')).getAllByRole('row');
    expect(exits).toHaveLength(7); // header + steps 0-5
    expect(within(exits[1]).getByText('Company')).toBeTruthy();
    expect(within(exits[6]).getByText('Review')).toBeTruthy();
    const hero = within(card('Offers')).getByText('Bundle and Save (home page)').closest('tr') as HTMLElement;
    expect(within(hero).getByText(formatRate(10, 100))).toBeTruthy();
    expect(within(hero).getByText(formatCents(2400))).toBeTruthy();
  });

  it('shows a dash for "Then bought" under 20 clicks', async () => {
    await open();
    const single = within(card('Offers')).getByText('Single Stub card').closest('tr') as HTMLElement;
    expect(formatRate(1, 12)).toBe('—');
    expect(within(single).getAllByText('—').length).toBeGreaterThanOrEqual(1);
    expect(within(single).queryByText(/%/)).toBeNull();
  });

  it('offers only 7, 30 and 90 days', async () => {
    await open();
    const group = screen.getByRole('group', { name: 'Date range' });
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['7 days', '30 days', '90 days']);
  });

  it('refetches with compare and shows the previous counts, a dash where one is missing', async () => {
    await open();
    expect(last()).not.toContain('compare');
    expect(screen.queryByText(/Previous period/)).toBeNull();
    const withPrev = { ...FIXTURE, stages: stagesOf(COUNTS, 500).map((s, i) => (i === 3 ? { ...s, previous: null } : s)) };
    serve(withPrev);
    await userEvent.click(screen.getByRole('switch', { name: 'Compare to previous period' }));
    await waitFor(() => expect(last()).toContain('compare=1'));
    await waitFor(() => expect(within(rows()[0]).getByText('Previous period: 500')).toBeTruthy());
    expect(within(rows()[3]).getByText('Previous period: —')).toBeTruthy();
  });

  it('shows a dash, not a negative loss, when a later stage exceeds an earlier one', async () => {
    await open({ ...FIXTURE, stages: stagesOf({ ...COUNTS, step1: 450 }), biggestLoss: null });
    const list = rows();
    expect(within(list[2]).getByText('—')).toBeTruthy();
    expect(within(list[2]).queryByText(/lost/)).toBeNull();
    for (const li of list) expect(li.textContent).not.toMatch(/-\d/);
    const bar = within(list[2]).getByTestId('funnel-bar') as HTMLElement;
    expect(bar.style.width).toBe('45%');
    const bars = list.map(li => within(li).getByTestId('funnel-bar') as HTMLElement);
    for (const b of bars) {
      const w = parseFloat(b.style.width);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(100);
    }
  });

  it('shows a dash for the loss on a small base', async () => {
    const small = { ...COUNTS, visited: 10, started: 4 };
    await open({ ...FIXTURE, stages: stagesOf(small), biggestLoss: null });
    expect(within(rows()[1]).queryByText(/lost/)).toBeNull();
    expect(within(rows()[1]).getByText('—')).toBeTruthy();
  });

  it('shows an error with Try again', async () => {
    serve({ error: { code: 'X', message: 'It broke' } }, 500);
    renderAt('/admin/funnel');
    expect(await screen.findByText('It broke')).toBeTruthy();
    serve();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Funnel stages' })).toBeTruthy();
  });

  it('explains a range too large to read live', async () => {
    serve({ error: { code: 'RANGE_TOO_LARGE', message: 'server words' } }, 400);
    renderAt('/admin/funnel?range=90d');
    expect(await screen.findByText('This range holds too many visits to read live. Choose a shorter range.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('keeps a newer answer when an older one resolves later', async () => {
    let releaseOld: (r: Reply) => void = () => {};
    let n = 0;
    routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
    const newer = { ...FIXTURE, range: '7d', stages: stagesOf({ ...COUNTS, visited: 777 }) };
    routes['/api/admin/funnel'] = () => {
      n += 1;
      if (n === 1) return new Promise<Reply>(res => { releaseOld = res; });
      return { status: 200, type: JSON_T, body: newer };
    };
    renderAt('/admin/funnel');
    await waitFor(() => expect(calls.filter(c => c.includes('/funnel'))).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    expect(await screen.findByText('777')).toBeTruthy();
    releaseOld({ status: 200, type: JSON_T, body: { ...FIXTURE, stages: stagesOf({ ...COUNTS, visited: 999 }) } });
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByText('777')).toBeTruthy();
    expect(screen.queryByText('999')).toBeNull();
  });

  it('falls back to 30 days for a range the funnel refuses, without sending it', async () => {
    await open(FIXTURE, '/admin/funnel?range=12m');
    const sent = calls.filter(c => c.includes('/funnel'));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(c => c.includes('range=30d'))).toBe(true);
    expect(sent.some(c => c.includes('12m'))).toBe(false);
    expect(screen.getByRole('button', { name: '30 days' }).getAttribute('aria-pressed')).toBe('true');
  });
});
