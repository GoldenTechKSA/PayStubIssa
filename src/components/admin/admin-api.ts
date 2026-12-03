import type {
  Device, FunnelResponse, OperationsResponse, OpsRange, OrderDetailResponse, OrdersListResponse, OverviewResponse, RangeKey, SalesResponse, VisitorsResponse,
} from './api-types';

export class AdminApiError extends Error {
  constructor(message: string, public code: string, public status: number) {
    super(message);
    this.name = 'AdminApiError';
  }
}

const BASE = '/api/admin';

let unauthorizedHandler: (() => void) | null = null;
/** The auth provider registers itself here so any data call can send the screen back to sign-in. */
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

async function request<T>(path: string, init: RequestInit = {}, opts: { signIn?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      credentials: 'same-origin',
      ...init,
      headers: { Accept: 'application/json', ...(init.headers as Record<string, string> | undefined), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    });
  } catch {
    throw new AdminApiError('Could not reach the admin service.', 'NETWORK', 0);
  }
  if (res.status === 204) return undefined as T;
  // The SPA fallback answers an unproxied /api path with index.html and a 200: not an answer.
  if (!(res.headers.get('content-type') || '').includes('application/json')) {
    throw new AdminApiError('The admin service is unavailable.', 'UNAVAILABLE', res.status);
  }
  let body: any = {};
  try { body = JSON.parse(await res.text() || '{}'); } catch { /* malformed JSON */ }
  if (!res.ok) {
    if (res.status === 401 && !opts.signIn) unauthorizedHandler?.();
    const err = body?.error || {};
    throw new AdminApiError(err.message || `Admin service error (${res.status})`, err.code || 'HTTP_ERROR', res.status);
  }
  return body as T;
}

export interface AdminSession { signedIn: true; env: 'sandbox' | 'live'; tz: string; idleMinutes: number }

export const adminApi = {
  /** null when signed out (401) or when the admin area is not configured (404). */
  async session(): Promise<AdminSession | null> {
    try {
      return await request<AdminSession>('/auth/session', {}, { signIn: true });
    } catch (e) {
      if (e instanceof AdminApiError && (e.status === 401 || e.status === 404)) return null;
      throw e;
    }
  },
  login: (password: string, code: string) =>
    request<void>('/auth/login', { method: 'POST', body: JSON.stringify({ password, code }) }, { signIn: true }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }, { signIn: true }),
  overview: (range: RangeKey) => request<OverviewResponse>(`/overview?range=${encodeURIComponent(range)}`),
  sales: (range: RangeKey) => request<SalesResponse>(`/sales?range=${encodeURIComponent(range)}`),
  visitors: (range: RangeKey, f: { device?: Device; source?: string } = {}) => {
    const p = new URLSearchParams({ range });
    if (f.device) p.set('device', f.device);
    if (f.source) p.set('source', f.source);
    return request<VisitorsResponse>(`/visitors?${p.toString()}`);
  },
  funnel: (range: RangeKey, f: { compare?: boolean } = {}) => {
    const p = new URLSearchParams({ range });
    if (f.compare) p.set('compare', '1');
    return request<FunnelResponse>(`/funnel?${p.toString()}`);
  },
  operations: (range: OpsRange) => request<OperationsResponse>(`/operations?range=${encodeURIComponent(range)}`),
  orders: (q: { filter: string; q?: string; cursor?: string }) => {
    const p = new URLSearchParams({ filter: q.filter });
    if (q.cursor) p.set('cursor', q.cursor);
    // The search text may be a buyer's email: it goes in a header, never in the URL.
    const search = (q.q ?? '').trim();
    return request<OrdersListResponse>(`/orders?${p.toString()}`, search ? { headers: { 'X-Admin-Search': encodeURIComponent(search) } } : {});
  },
  order: (id: string) => request<OrderDetailResponse>(`/orders/${encodeURIComponent(id)}`),
  ordersCsvUrl: (range: RangeKey) => `${BASE}/orders.csv?range=${encodeURIComponent(range)}`,
};
