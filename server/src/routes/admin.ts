import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { AdminAuthService } from '../admin/auth-service';
import { salesSummary } from '../admin/metrics/sales';
import { RANGE_KEYS, type RangeKey } from '../admin/time';
import { HttpError } from '../lib/errors';
import type { PriceTier } from '../services/pricing';

export const ADMIN_COOKIE = 'psi_admin';
const COOKIE_PATH = '/api/admin';

export interface AdminCtx {
  tz: string;
  paypalEnv: 'sandbox' | 'live';
  tiers: PriceTier[];
  now: () => Date;
}

export interface AdminDeps {
  auth: AdminAuthService;
  readDb: Database.Database;
  ctx: AdminCtx;
  siteOrigins: string[];
  secureCookie: boolean;
  idleMinutes: number;
  /** Absolute session lifetime, which is also the cookie's Max-Age. */
  maxHours: number;
  /** Test-only hook: routes mounted behind the sign-in guard. Real routes live in this file. */
  extraRoutes?: (router: express.Router) => void;
}

const loginSchema = z.object({
  password: z.string().min(1).max(200),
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
