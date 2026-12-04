import React from 'react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import App from '../components/app';
import { formatCents, formatWhen } from '../components/admin/format';
import type { OrderDetailResponse, OrdersListResponse } from '../components/admin/api-types';

// Each test renders the whole app and clicks through MUI controls with userEvent.
// Alone that takes about a second, but on a loaded CI runner one test passed Jest's
// default 5 s limit and stopped a production deploy (2026-12-03).
jest.setTimeout(20000);

type Reply = { status: number; type?: string; body?: unknown };
let routes: Record<string, Reply>;
let calls: string[];
let inits: any[];
let pending: Array<(r: unknown) => void>;

const hold = { next: false };
const JSON_T = 'application/json';
const SESSION = { signedIn: true, env: 'sandbox', tz: 'America/Los_Angeles', idleMinutes: 30 };

function mockFetch() {
  (global as any).fetch = jest.fn(async (url: string, init?: any) => {
    calls.push(String(url));
    inits.push(init);
    if (hold.next) {
      hold.next = false;
      await new Promise(res => pending.push(res as any));
    }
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

const LIST: OrdersListResponse = {
  items: [
    { id: 'ORD12345-abcdef', at: '2026-11-03T18:00:00Z', stubs: 2, cents: 1598, state: 'paid', downloaded: true },
    { id: 'ORD22222-abcdef', at: '2026-11-02T18:00:00Z', stubs: null, cents: 899, state: 'refunded', downloaded: false },
    { id: 'ORD33333-abcdef', at: '2026-11-01T18:00:00Z', stubs: 1, cents: 899, state: 'created', downloaded: null },
  ],
  nextCursor: 'CUR2',
};

const DETAIL: OrderDetailResponse = {
  id: 'ord_1',
  state: 'paid',
  env: 'live',
  createdAt: '2026-11-03T17:50:00Z',
  capturedAt: '2026-11-03T18:00:00Z',
  cents: 1598,
  stubs: 2,
  unitCents: 799,
  couponCode: 'SAVE10',
  discountCents: 100,
  buyer: { name: 'Pat Buyer', email: 'pat@example.com' },
  captureId: 'CAP-123',
  templateKey: 'template-simple',
  termsVersion: '2026-11-01',
  attestedAt: '2026-11-03T17:55:00Z',
  refundedCents: null,
  refundedAt: null,
  reversedAt: null,
  disputedAt: null,
  correctsOrderId: null,
  correctedByOrderIds: [],
  correctionCodes: [],
  timeline: [
    { at: '2026-11-03T17:40:00Z', code: 1001, text: 'Opened the site' },
    { at: '2026-11-03T17:45:00Z', code: 1002, text: 'Reached review' },
  ],
  cameFrom: null,
  webhookEvents: [],
  correctionCommand: 'node scripts/correction-code.js ord_1',
};

function serveList(body: unknown = LIST) {
  routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
  routes['/api/admin/orders'] = { status: 200, type: JSON_T, body };
}
function serveOrder(body: unknown = DETAIL, status = 200, id = 'ord_1') {
  routes['/api/admin/auth/session'] = { status: 200, type: JSON_T, body: SESSION };
  routes[`/api/admin/orders/${id}`] = { status, type: JSON_T, body };
}

function Where() {
  return <span data-testid="where">{useLocation().pathname + useLocation().search}</span>;
}
function renderAt(path: string) {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><Where /><App /></MemoryRouter>
    </ThemeProvider>,
  );
}
const lastOrdersCall = () => calls.filter(c => c.includes('/orders?')).pop() as string;
const lastSearchHeader = () => {
  const i = calls.map((c, k) => (c.includes('/orders?') ? k : -1)).filter(k => k >= 0).pop() as number;
  return inits[i]?.headers?.['X-Admin-Search'];
};

beforeEach(() => {
  window.localStorage.clear();
  routes = {};
  calls = [];
  inits = [];
  pending = [];
  hold.next = false;
  mockFetch();
});

describe('Orders list', () => {
  it('shows date, short id, stubs, amount and status word, with no buyer data', async () => {
    serveList();
    renderAt('/admin/orders');
    const link = await screen.findByRole('link', { name: 'ORD12345' });
    expect(link.getAttribute('href')).toBe('/admin/orders/ORD12345-abcdef');
    expect(link.getAttribute('title')).toBe('ORD12345-abcdef');
    const row = link.closest('tr') as HTMLElement;
    expect(within(row).getByText(formatWhen(LIST.items[0].at, 'America/Los_Angeles'))).toBeTruthy();
    expect(within(row).getByText('2')).toBeTruthy();
    expect(within(row).getByText(formatCents(1598))).toBeTruthy();
    expect(within(row).getByText('Paid')).toBeTruthy();
    expect(within(row).getByText('Yes')).toBeTruthy();
    const second = screen.getByRole('link', { name: 'ORD22222' }).closest('tr') as HTMLElement;
    expect(within(second).getByText('No')).toBeTruthy();
    expect(within(second).getAllByText('—').length).toBeGreaterThan(0);
    const third = screen.getByRole('link', { name: 'ORD33333' }).closest('tr') as HTMLElement;
    expect(within(third).getAllByText('—').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('@');
  });

  it('keeps an email search out of the address and the URL, sending it in a header', async () => {
    serveList();
    renderAt('/admin/orders');
    await screen.findByRole('link', { name: 'ORD12345' });
    serveList({ items: [LIST.items[0]], nextCursor: null });
    await userEvent.type(screen.getByRole('textbox'), 'pat@example.com{enter}');
    await waitFor(() => expect(lastSearchHeader()).toBe(encodeURIComponent('pat@example.com')));
    expect(lastOrdersCall()).not.toContain('@');
    expect(lastOrdersCall()).not.toContain('%40');
    expect(lastOrdersCall()).not.toContain('q=');
    expect(screen.getByTestId('where').textContent).not.toContain('q=');
    expect(screen.getByTestId('where').textContent).not.toContain('@');
    const row = (await screen.findByRole('link', { name: 'ORD12345' })).closest('table') as HTMLElement;
    expect(row.textContent).not.toContain('@');
    // changing the filter keeps the email search, still out of the address
    await userEvent.click(screen.getByRole('button', { name: 'Paid' }));
    await waitFor(() => expect(lastOrdersCall()).toContain('filter=paid'));
    expect(lastSearchHeader()).toBe(encodeURIComponent('pat@example.com'));
    expect(screen.getByTestId('where').textContent).not.toContain('q=');
  });

  it('removes an email q found in the address and does not search for it', async () => {
    serveList();
    renderAt('/admin/orders?filter=paid&q=pat%40example.com');
    await screen.findByRole('link', { name: 'ORD12345' });
    await waitFor(() => expect(screen.getByTestId('where').textContent).not.toContain('q='));
    expect(calls.filter(c => c.includes('/orders?')).every(c => !c.includes('@') && !c.includes('q='))).toBe(true);
    expect(lastSearchHeader()).toBeUndefined();
  });

  it('puts an order id search in the address and still sends it in the header', async () => {
    serveList();
    renderAt('/admin/orders');
    await screen.findByRole('link', { name: 'ORD12345' });
    await userEvent.type(screen.getByRole('textbox'), 'ORD12345-abcdef{enter}');
    await waitFor(() => expect(lastSearchHeader()).toBe('ORD12345-abcdef'));
    expect(lastOrdersCall()).not.toContain('q=');
    expect(screen.getByTestId('where').textContent).toContain('q=ORD12345-abcdef');
  });

  it('ignores a late Load more reply after the filter changed, and the new list can load more', async () => {
    serveList();
    renderAt('/admin/orders?filter=paid');
    await screen.findByRole('link', { name: 'ORD12345' });
    hold.next = true;
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(pending).toHaveLength(1));
    serveList({ items: [{ id: 'FAIL1111-x', at: '2026-11-01T18:00:00Z', stubs: 1, cents: 899, state: 'failed', downloaded: null }], nextCursor: 'CURF' });
    await userEvent.click(screen.getByRole('button', { name: 'Failed' }));
    await screen.findByRole('link', { name: 'FAIL1111' });
    // the old request settles late with paid rows and another cursor
    routes['/api/admin/orders'].body = { items: [{ id: 'STALE999-x', at: '2026-10-01T18:00:00Z', stubs: 1, cents: 899, state: 'paid', downloaded: true }], nextCursor: 'CURSTALE' };
    pending[0](undefined);
    await new Promise(r => setTimeout(r, 50));
    expect(screen.queryByRole('link', { name: 'STALE999' })).toBeNull();
    // Load more on the new list is enabled and uses the new cursor
    const btn = screen.getByRole('button', { name: 'Load more' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    routes['/api/admin/orders'].body = { items: [], nextCursor: null };
    await userEvent.click(btn);
    await waitFor(() => expect(lastOrdersCall()).toContain('cursor=CURF'));
  });

  it('retries the load when Try again follows a failed Load more', async () => {
    serveList();
    renderAt('/admin/orders');
    await screen.findByRole('link', { name: 'ORD12345' });
    routes['/api/admin/orders'] = { status: 500, type: JSON_T, body: { error: { code: 'ADMIN_ERROR', message: 'Boom' } } };
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Boom')).toBeTruthy();
    serveList({ items: [{ id: 'ORD55555-x', at: '2026-10-01T18:00:00Z', stubs: 1, cents: 899, state: 'paid', downloaded: true }], nextCursor: null });
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: 'ORD55555' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'ORD12345' })).toBeTruthy();
    expect(lastOrdersCall()).toContain('cursor=CUR2');
  });

  it('asks for the all filter first and each chip asks for its own filter, kept in the address', async () => {
    serveList();
    renderAt('/admin/orders');
    await screen.findByRole('link', { name: 'ORD12345' });
    expect(lastOrdersCall()).toContain('filter=all');
    const chips: Record<string, string> = {
      Paid: 'paid', Created: 'created', Failed: 'failed', Refunded: 'refunded', Disputed: 'disputed',
      Corrections: 'corrections', 'Not downloaded': 'not_downloaded', All: 'all',
    };
    for (const [label, filter] of Object.entries(chips)) {
      await userEvent.click(screen.getByRole('button', { name: label }));
      await waitFor(() => expect(lastOrdersCall()).toContain(`filter=${filter}`));
    }
    await userEvent.click(screen.getByRole('button', { name: 'Paid' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toContain('filter=paid'));
  });

  it('searches on Enter with the trimmed text, and clears q when emptied', async () => {
    serveList();
    renderAt('/admin/orders?filter=paid');
    await screen.findByRole('link', { name: 'ORD12345' });
    expect(screen.getByText('Exact order id, PayPal capture id or buyer email')).toBeTruthy();
    const box = screen.getByRole('textbox');
    await userEvent.type(box, '  CAP-123  {enter}');
    await waitFor(() => expect(lastSearchHeader()).toBe('CAP-123'));
    expect(lastOrdersCall()).toContain('filter=paid');
    expect(lastOrdersCall()).not.toContain('q=');
    expect(screen.getByTestId('where').textContent).toContain('q=CAP-123');
    await userEvent.clear(box);
    await userEvent.type(box, '   {enter}');
    await waitFor(() => expect(lastSearchHeader()).toBeUndefined());
    expect(screen.getByTestId('where').textContent).not.toContain('q=');
  });

  it('reads the filter and search from the address', async () => {
    serveList();
    renderAt('/admin/orders?filter=failed&q=abc');
    await screen.findByRole('link', { name: 'ORD12345' });
    expect(lastOrdersCall()).toContain('filter=failed');
    expect(lastSearchHeader()).toBe('abc');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('abc');
  });

  it('loads more with the cursor, appends without duplicates, and hides the button at the end', async () => {
    serveList();
    renderAt('/admin/orders');
    await screen.findByRole('link', { name: 'ORD12345' });
    serveList({
      items: [LIST.items[2], { id: 'ORD44444-abcdef', at: '2026-10-30T18:00:00Z', stubs: 3, cents: 2000, state: 'failed', downloaded: null }],
      nextCursor: null,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'ORD44444' });
    expect(lastOrdersCall()).toContain('cursor=CUR2');
    expect(screen.getAllByRole('link', { name: 'ORD33333' })).toHaveLength(1);
    expect(screen.getAllByRole('link', { name: /^ORD/ })).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('says "No orders match." for an empty result', async () => {
    serveList({ items: [], nextCursor: null });
    renderAt('/admin/orders');
    expect(await screen.findByText('No orders match.')).toBeTruthy();
  });

  it('shows an inline error with Try again and recovers', async () => {
    serveList({ error: { code: 'ADMIN_ERROR', message: 'Boom' } });
    routes['/api/admin/orders'].status = 500;
    renderAt('/admin/orders');
    expect(await screen.findByText('Boom')).toBeTruthy();
    serveList();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: 'ORD12345' })).toBeTruthy();
  });

  it('returns to the sign-in form on 401', async () => {
    serveList({ error: { code: 'ADMIN_SIGNED_OUT', message: 'Sign in to continue.' } });
    routes['/api/admin/orders'].status = 401;
    renderAt('/admin/orders');
    expect(await screen.findByLabelText(/6-digit code/i)).toBeTruthy();
  });
});

describe('Order page', () => {
  it('shows the buyer, the amount line, and the local-time timeline in order', async () => {
    serveOrder();
    renderAt('/admin/orders/ord_1');
    expect(await screen.findByText(/Pat Buyer/)).toBeTruthy();
    expect(screen.getByText(/pat@example\.com/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /pat@example/ })).toBeNull();
    expect(screen.getByText(`2 stubs × ${formatCents(799)} = ${formatCents(1598)}`)).toBeTruthy();
    expect(screen.getByText('CAP-123')).toBeTruthy();
    expect(screen.getByText('live')).toBeTruthy();
    expect(screen.getByText('SAVE10')).toBeTruthy();
    expect(screen.getByText('template-simple')).toBeTruthy();
    const items = screen.getAllByRole('listitem').map(i => i.textContent || '');
    const a = items.findIndex(t => t.includes('Opened the site'));
    const b = items.findIndex(t => t.includes('Reached review'));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(items[a]).toContain(formatWhen('2026-11-03T17:40:00Z', 'America/Los_Angeles'));
    expect(document.title).not.toContain('Pat');
  });

  it('shows where the visit came from when known, and nothing when not', async () => {
    serveOrder({ ...DETAIL, cameFrom: { sourceLabel: 'Google', device: 'phone' } });
    renderAt('/admin/orders/ord_1');
    expect(await screen.findByText('Came from')).toBeTruthy();
    expect(screen.getByText('Google, phone')).toBeTruthy();
  });

  it('leaves out "Came from" without a visit row', async () => {
    serveOrder();
    renderAt('/admin/orders/ord_1');
    await screen.findByText(/Pat Buyer/);
    expect(screen.queryByText('Came from')).toBeNull();
  });

  it('says so when the buyer is not recorded', async () => {
    serveOrder({ ...DETAIL, buyer: null });
    renderAt('/admin/orders/ord_1');
    expect(await screen.findByText(/Buyer not recorded; see PayPal/)).toBeTruthy();
    expect(screen.getAllByText(/CAP-123/).length).toBeGreaterThan(0);
  });

  it('explains a missing timeline', async () => {
    serveOrder({ ...DETAIL, timeline: null, templateKey: null });
    renderAt('/admin/orders/ord_1');
    expect(await screen.findByText('Activity details are kept for 90 days.')).toBeTruthy();
    expect(screen.getByText('Before tracking by name')).toBeTruthy();
  });

  it('links a correction to the order it corrects', async () => {
    serveOrder({ ...DETAIL, state: 'correction', correctsOrderId: 'ord_0' });
    renderAt('/admin/orders/ord_1');
    const link = await screen.findByRole('link', { name: /ord_0/ });
    expect(link.getAttribute('href')).toBe('/admin/orders/ord_0');
  });

  it('lists the corrections of a corrected order and its codes', async () => {
    serveOrder({
      ...DETAIL,
      correctedByOrderIds: ['ord_7'],
      correctionCodes: [
        { code: 'FIX-AAAA', createdAt: '2026-11-04T10:00:00Z', expiresAt: '2026-11-18T10:00:00Z', usedAt: '2026-11-05T10:00:00Z' },
        { code: 'FIX-BBBB', createdAt: '2026-11-04T11:00:00Z', expiresAt: '2026-11-18T11:00:00Z', usedAt: null },
      ],
    });
    renderAt('/admin/orders/ord_1');
    const link = await screen.findByRole('link', { name: /ord_7/ });
    expect(link.getAttribute('href')).toBe('/admin/orders/ord_7');
    const row = screen.getByText('FIX-AAAA').closest('tr') as HTMLElement;
    expect(within(row).getByText(formatWhen('2026-11-05T10:00:00Z', 'America/Los_Angeles'))).toBeTruthy();
    expect(within(screen.getByText('FIX-BBBB').closest('tr') as HTMLElement).getByText('Unused')).toBeTruthy();
  });

  it('shows the dispute line whatever the state', async () => {
    serveOrder({ ...DETAIL, state: 'refunded', disputedAt: '2026-11-10T09:00:00Z' });
    renderAt('/admin/orders/ord_1');
    const when = formatWhen('2026-11-10T09:00:00Z', 'America/Los_Angeles');
    expect(await screen.findByText(`Dispute opened on ${when}, check PayPal's Resolution Center`)).toBeTruthy();
  });

  it('shows the dispute line, refund details and webhook events', async () => {
    serveOrder({
      ...DETAIL,
      state: 'disputed',
      disputedAt: '2026-11-10T09:00:00Z',
      refundedCents: 500,
      refundedAt: '2026-11-09T09:00:00Z',
      webhookEvents: [{ at: '2026-11-10T09:00:00Z', eventType: 'CUSTOMER.DISPUTE.CREATED', outcome: 'recorded', cents: 1598 }],
    });
    renderAt('/admin/orders/ord_1');
    const when = formatWhen('2026-11-10T09:00:00Z', 'America/Los_Angeles');
    expect(await screen.findByText(`Dispute opened on ${when}, check PayPal's Resolution Center`)).toBeTruthy();
    expect(screen.getByText('CUSTOMER.DISPUTE.CREATED')).toBeTruthy();
    expect(screen.getAllByText(formatCents(500)).length).toBeGreaterThan(0);
  });

  it('shows the correction command in monospace and copies it', async () => {
    serveOrder();
    const writeText = jest.fn(async (_: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAt('/admin/orders/ord_1');
    expect(await screen.findByText(DETAIL.correctionCommand)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(DETAIL.correctionCommand);
    expect(await screen.findByText('Copied')).toBeTruthy();
  });

  it('says the copy failed without throwing when the clipboard rejects', async () => {
    serveOrder();
    const writeText = jest.fn(async (_: string) => { throw new Error('denied'); });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAt('/admin/orders/ord_1');
    await screen.findByText(DETAIL.correctionCommand);
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText('Copy failed. Select the text and copy it.')).toBeTruthy();
  });

  it('shows "Order not found" with a link back to the list on 404', async () => {
    serveOrder({ error: { code: 'NOT_FOUND', message: 'No such order' } }, 404, 'nope');
    renderAt('/admin/orders/nope');
    expect(await screen.findByText('Order not found')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Back to orders/ }).getAttribute('href')).toBe('/admin/orders');
  });

  it('encodes the id from the address once when asking the server', async () => {
    serveOrder(DETAIL, 200, 'a%2Fb');
    renderAt('/admin/orders/' + encodeURIComponent('a/b'));
    await screen.findByText(/Pat Buyer/);
    expect(calls.some(c => c.endsWith('/orders/a%2Fb'))).toBe(true);
  });
});
