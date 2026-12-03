import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ADMIN_PASSWORD_MAX, type AdminAuthService } from '../admin/auth-service';
import { BadCursorError, listOrders, orderDetail, ordersCsv } from '../admin/metrics/orders';
import { funnelSummary } from '../admin/metrics/funnel';
import { RangeTooLargeError } from '../admin/rollup';
import { overview } from '../admin/metrics/overview';
import { operationsSummary } from '../admin/metrics/operations';
import { salesSummary } from '../admin/metrics/sales';
import { DEVICE_FILTERS, ROLLUP_RANGES, SOURCE_FILTER_RE, visitorsSummary, type VisitFilter } from '../admin/metrics/visitors';
import type { Device } from '../admin/visit-classify';
import { OPS_RANGES, ORDER_FILTERS, type OpsRange, type OrderFilter } from '../admin/types';
import { RANGE_KEYS, type RangeKey } from '../admin/time';
import { HttpError } from '../lib/errors';
import { orderIdParam } from './schemas';
import type { PriceTier } from '../services/pricing';

export const ADMIN_COOKIE = 'psi_admin';
const COOKIE_PATH = '/api/admin';

export interface AdminCtx {
  tz: string;
  paypalEnv: 'sandbox' | 'live';
  tiers: PriceTier[];
  now: () => Date;
  /** Most events a raw (90 days or less) view reads; defaults to RAW_EVENT_LIMIT. Tests set a small one. */
  rawEventLimit?: number;
}

export interface AdminDeps {
  auth: AdminAuthService;
  readDb: Database.Database;
  ctx: AdminCtx;
  siteOrigins: string[];
  secureCookie: boolean;
  idleMinutes: number;
  /** Whether PAYPAL_WEBHOOK_ID is set (the same source as /api/health). */
  webhookConfigured: boolean;
  /** Absolute session lifetime, which is also the cookie's Max-Age. */
  maxHours: number;
  /** The configured database file, for the Operations page's size and disk figures; none = unknown (in memory). */
  databasePath?: string;
  /** Test-only hook: routes mounted behind the sign-in guard. Real routes live in this file. */
  extraRoutes?: (router: express.Router) => void;
}

const loginSchema = z.object({
  password: z.string().min(1).max(ADMIN_PASSWORD_MAX),
  code: z.string().regex(/^\d{6}$/),
});

const rateLimited = (limit: number) =>
  rateLimit({
    windowMs: 60 * 1000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests, please slow down.' } },
  });

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** `null` (admin not configured) leaves every path to the app's own 404. */
export function adminRouter(deps: AdminDeps | null): express.Router {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  if (!deps) {
    // Answered here, not left to the app: its JSON parser would otherwise judge the body first.
    router.use((_req, res) => {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } });
    });
    return router;
  }

  const { auth } = deps;
  const who = (req: Request) => ({ ip: req.ip, userAgent: req.get('user-agent') });
  const cookieOptions = { httpOnly: true, sameSite: 'strict' as const, path: COOKIE_PATH, secure: deps.secureCookie };

  router.use(rateLimited(60));

  // A cross-site POST carries the other site's Origin; refuse it before it can do anything.
  router.use((req, _res, next) => {
    const origin = req.get('origin');
    if (req.method === 'POST' && origin !== undefined && !deps.siteOrigins.includes(origin)) {
      next(new HttpError(403, 'BAD_ORIGIN', 'Request origin is not allowed.'));
      return;
    }
    next();
  });

  router.use(express.json({ limit: '2kb' }));

  // The password check blocks the event loop for ~100 ms, so the per-IP limit and the body
  // check both come before the service.
  router.post('/auth/login', rateLimited(10), (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, 'BAD_REQUEST', 'Enter your password and the 6-digit code.');
    const { token } = auth.login({ ...parsed.data, ...who(req) });
    res.cookie(ADMIN_COOKIE, token, { ...cookieOptions, maxAge: deps.maxHours * 3600 * 1000 });
    res.status(204).end();
  });

  router.post('/auth/logout', (req, res) => {
    auth.logout(readCookie(req, ADMIN_COOKIE), who(req));
    res.clearCookie(ADMIN_COOKIE, cookieOptions);
    res.status(204).end();
  });

  const signedOut = () => new HttpError(401, 'ADMIN_SIGNED_OUT', 'Sign in to continue.');

  router.get('/auth/session', (req, res) => {
    if (!auth.check(readCookie(req, ADMIN_COOKIE))) throw signedOut();
    res.json({ signedIn: true, env: deps.ctx.paypalEnv, tz: deps.ctx.tz, idleMinutes: deps.idleMinutes });
  });

  // Everything below needs a live session.
  router.use((req, _res, next) => {
    if (!auth.check(readCookie(req, ADMIN_COOKIE))) {
      next(signedOut());
      return;
    }
    next();
  });

  router.get('/sales', (req, res) => {
    const raw = req.query.range ?? '30d';
    if (typeof raw !== 'string' || !RANGE_KEYS.includes(raw as RangeKey)) throw new HttpError(400, 'BAD_RANGE', 'Unknown range.');
    res.json(salesSummary(deps.readDb, deps.ctx, raw as RangeKey));
  });

  const rangeOf = (raw: unknown): RangeKey => {
    if (typeof raw !== 'string' || !RANGE_KEYS.includes(raw as RangeKey)) throw new HttpError(400, 'BAD_RANGE', 'Unknown range.');
    return raw as RangeKey;
  };

  /** The device and source filters of the Visitors and Funnel pages: fixed vocabulary or a fixed alphabet, else 400. */
  const visitFilterOf = (query: Request['query']): VisitFilter => {
    const { device, source } = query;
    const filter: VisitFilter = {};
    if (device !== undefined) {
      if (typeof device !== 'string' || !DEVICE_FILTERS.includes(device as Device)) throw new HttpError(400, 'BAD_FILTER', 'Unknown device.');
      filter.device = device as Device;
    }
    if (source !== undefined) {
      if (typeof source !== 'string' || !SOURCE_FILTER_RE.test(source)) throw new HttpError(400, 'BAD_FILTER', 'Unknown source.');
      filter.source = source;
    }
    return filter;
  };
  /** A raw window over the raw-event limit is the asker's range, not a fault: 400, in the shape of the other admin 400s. */
  const tooLargeAs400 = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof RangeTooLargeError) throw new HttpError(400, 'RANGE_TOO_LARGE', 'This range holds too many visits to read live. Choose a shorter range.');
      throw err;
    }
  };
  const filtered = (f: VisitFilter) => f.device !== undefined || f.source !== undefined;

  router.get('/visitors', (req, res) => {
    const range = rangeOf(req.query.range ?? '30d');
    const filter = visitFilterOf(req.query);
    if (ROLLUP_RANGES.includes(range) && filtered(filter)) throw new HttpError(400, 'FILTER_NEEDS_RAW', 'Filters need a range of 90 days or less.');
    res.json(tooLargeAs400(() => visitorsSummary(deps.readDb, deps.ctx, range, filter)));
  });

  router.get('/funnel', (req, res) => {
    const range = rangeOf(req.query.range ?? '30d');
    if (range !== '7d' && range !== '30d' && range !== '90d') throw new HttpError(400, 'BAD_RANGE', 'The funnel needs a range of 7d, 30d or 90d.');
    const filter = visitFilterOf(req.query);
    res.json(tooLargeAs400(() => funnelSummary(deps.readDb, deps.ctx, range, filter, req.query.compare === '1')));
  });

  router.get('/overview', (req, res) => {
    res.json(overview(deps.readDb, deps.ctx, rangeOf(req.query.range ?? '30d'), { webhookConfigured: deps.webhookConfigured, audit: auth.recentAudit(200), databasePath: deps.databasePath }));
  });

  router.get('/operations', (req, res) => {
    const raw = req.query.range ?? '24h';
    if (typeof raw !== 'string' || !OPS_RANGES.includes(raw as OpsRange)) throw new HttpError(400, 'BAD_RANGE', 'Unknown range.');
    res.json(operationsSummary(deps.readDb, deps.ctx, raw as OpsRange, { webhookConfigured: deps.webhookConfigured, audit: auth.recentAudit(20), databasePath: deps.databasePath }));
  });

  router.get('/orders', (req, res) => {
    const filter = req.query.filter ?? 'all';
    if (typeof filter !== 'string' || !ORDER_FILTERS.includes(filter as OrderFilter)) throw new HttpError(400, 'BAD_FILTER', 'Unknown filter.');
    const { cursor } = req.query;
    // The search (an order id, a capture id or a buyer's email) never rides in the URL, which access logs keep.
    if (req.query.q !== undefined) throw new HttpError(400, 'BAD_SEARCH', 'Send the search in the X-Admin-Search header.');
    if (cursor !== undefined && typeof cursor !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'Bad query.');
    let q: string | undefined;
    const header = req.get('x-admin-search');
    if (header !== undefined) {
      try {
        q = decodeURIComponent(header);
      } catch {
        throw new HttpError(400, 'BAD_SEARCH', 'Bad search.');
      }
    }
    try {
      res.json(listOrders(deps.readDb, deps.ctx, { filter: filter as OrderFilter, search: q, cursor }));
    } catch (err) {
      if (err instanceof BadCursorError) throw new HttpError(400, 'BAD_CURSOR', 'Bad cursor.');
      throw err;
    }
  });

  router.get('/orders.csv', (req, res) => {
    const range = rangeOf(req.query.range ?? '30d');
    const csv = ordersCsv(deps.readDb, deps.ctx, range);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="orders-${range}.csv"`);
    res.send(csv);
  });

  router.get('/orders/:id', (req, res) => {
    const parsed = orderIdParam.safeParse(req.params);
    if (!parsed.success) throw new HttpError(404, 'ORDER_NOT_FOUND', 'No such order.');
    const order = orderDetail(deps.readDb, deps.ctx, parsed.data.id);
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'No such order.');
    // The record of who looked must never stop the answer.
    try {
      auth.audit('order_viewed', { orderId: order.id, ...who(req) });
    } catch {
      console.error('[admin] could not write the audit row for an order view');
    }
    res.json(order);
  });

  deps.extraRoutes?.(router);

  router.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'No such endpoint')));

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    // body-parser errors carry their own 4xx status (bad JSON, too large).
    const status = (err as any)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const code = status === 400 ? 'BAD_JSON' : status === 413 ? 'BODY_TOO_LARGE' : 'BAD_REQUEST';
      const message =
        status === 400 ? 'Request body is not valid JSON' : status === 413 ? 'Request body is too large' : 'Bad request';
      res.status(status).json({ error: { code, message } });
      return;
    }
    console.error('[admin] unhandled error', err);
    res.status(500).json({ error: { code: 'ADMIN_ERROR', message: 'Something went wrong on our side' } });
  });

  return router;
}
