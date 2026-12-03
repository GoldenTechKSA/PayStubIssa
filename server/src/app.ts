import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Config } from './config';
import { HttpError } from './lib/errors';
import type { RequestStats } from './admin/request-stats';
import type { OrderService } from './services/orders';
import { adminRouter, type AdminDeps } from './routes/admin';
import { paymentsRouter } from './routes/payments';
import { telemetryRouter } from './routes/telemetry';
import { webhookRouter } from './routes/webhook';
import type { TelemetryService } from './services/telemetry';
import type { WebhookService } from './services/webhooks';

export interface AppDeps {
  config: Config;
  orders: OrderService;
  telemetry: TelemetryService;
  webhooks: WebhookService;
  /** The private admin area; null (or left out) means every /api/admin path is a 404. */
  admin?: AdminDeps | null;
  /** Aggregate request timing; left out means requests are not measured. */
  requestStats?: RequestStats;
}

export function createApp({ config, orders, telemetry, webhooks, admin = null, requestStats }: AppDeps): express.Express {
  const app = express();
  const startedAt = Date.now();

  app.set('trust proxy', config.TRUST_PROXY);
  app.disable('x-powered-by');
  // First of all, so every route below is measured; it reads no body (the webhook's stays untouched) and cannot fail a request.
  if (requestStats) app.use(requestStats.middleware());
  app.use(helmet());

  // Telemetry owns its parsers (bigger bodies, text/plain beacons), so it is mounted
  // ahead of the app-wide JSON parser.
  app.use('/api/telemetry', telemetryRouter(telemetry));

  // PayPal's notifications are verified against the body exactly as sent, so this router
  // reads it as text; it also has to sit ahead of the payments router and its rate limit.
  app.use('/api/payments/webhook', webhookRouter(webhooks, telemetry));

  // The admin router keeps its own parser, limiters and headers, so it sits ahead of the app-wide one too.
  app.use('/api/admin', adminRouter(admin));

  app.use(express.json({ limit: '16kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      env: config.NODE_ENV,
      paypalEnv: config.PAYPAL_ENV,
      webhook: webhooks.configured,
      admin: admin !== null,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      time: new Date().toISOString(),
    });
  });

  app.use('/api/payments', paymentsRouter(config, orders, telemetry));

  app.use((_req, res) => {
    res.locals.unmatchedRoute = true; // request timing files this under `unmatched`, whatever route matched earlier
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    // Malformed JSON from body-parser carries a status; everything else is a 500.
    const status = typeof (err as any)?.status === 'number' ? (err as any).status : 500;
    if (status >= 500) console.error('[app] unhandled error', err);
    res.status(status).json({
      error: {
        code: status === 400 ? 'BAD_JSON' : 'INTERNAL',
        message: status === 400 ? 'Request body is not valid JSON' : 'Something went wrong on our side',
      },
    });
  });

  return app;
}
