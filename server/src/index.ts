import { loadConfig, ConfigError } from './config';
import { openDatabase } from './db';
import { createPayPalClient } from './services/paypal';
import { OrderService } from './services/orders';
import { TelemetryService } from './services/telemetry';
import { WebhookService } from './services/webhooks';
import { AdminAuthService } from './admin/auth-service';
import type { AdminDeps } from './routes/admin';
import { createApp } from './app';
import Database from 'better-sqlite3';

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const db = openDatabase(config.databasePath);
  const paypal = createPayPalClient({
    env: config.PAYPAL_ENV,
    clientId: config.PAYPAL_CLIENT_ID,
    clientSecret: config.PAYPAL_CLIENT_SECRET,
  });
  const orders = new OrderService({
    db,
    paypal,
    pricing: {
      currency: config.CURRENCY,
      tiers: { paystub: config.priceTiers },
      maxQty: config.MAX_STUBS_PER_ORDER,
      coupons: config.coupons,
    },
    jwtSecret: config.JWT_SECRET,
    tokenTtlMinutes: config.UNLOCK_TOKEN_TTL_MINUTES,
    correctionCodeTtlDays: config.CORRECTION_CODE_TTL_DAYS,
    retentionDays: config.ORDER_RETENTION_DAYS,
  });

  const telemetry = new TelemetryService({
    db,
    enabled: config.TELEMETRY_ENABLED,
    retentionDays: config.TELEMETRY_RETENTION_DAYS,
    maxRows: config.TELEMETRY_MAX_ROWS,
  });

  const webhooks = new WebhookService({ db, paypal, webhookId: config.PAYPAL_WEBHOOK_ID });
  if (!webhooks.configured) {
    console.warn('[config] PAYPAL_WEBHOOK_ID is not set — PayPal webhooks are refused (refunds and disputes will not reach the ledger).');
  }

  let admin: AdminDeps | null = null;
  let readDb: Database.Database | null = null;
  let adminPruneTimer: NodeJS.Timeout | null = null;
  if (config.adminConfigured) {
    const auth = new AdminAuthService({
      db,
      passwordHash: config.ADMIN_PASSWORD_HASH!,
      totpSecret: config.ADMIN_TOTP_SECRET!,
      idleMinutes: config.ADMIN_SESSION_IDLE_MINUTES,
      maxHours: config.ADMIN_SESSION_MAX_HOURS,
      log: (site, props) => telemetry.log(site, props),
    });
    // Reports read through their own read-only handle; an in-memory database cannot be reopened.
    readDb = config.databasePath === ':memory:' ? null : new Database(config.databasePath, { readonly: true });
    const production = config.NODE_ENV === 'production';
    admin = {
      auth,
      readDb: readDb ?? db,
      ctx: { tz: config.ADMIN_TIMEZONE, paypalEnv: config.PAYPAL_ENV, tiers: config.priceTiers, now: () => new Date() },
      siteOrigins: [
        'https://paystubissa.com',
        'https://staging.paystubissa.com',
        ...(production ? [] : ['http://localhost:3000']),
      ],
      secureCookie: production,
      idleMinutes: config.ADMIN_SESSION_IDLE_MINUTES,
      maxHours: config.ADMIN_SESSION_MAX_HOURS,
    };
    auth.prune();
    adminPruneTimer = setInterval(() => auth.prune(), 24 * 60 * 60 * 1000);
    adminPruneTimer.unref();
  }

  const app = createApp({ config, orders, telemetry, webhooks, admin });
  const server = app.listen(config.PORT, config.HOST, () => {
    telemetry.startPruneTimer();
    orders.startPruneTimer();
    console.log(
      `[api] listening on http://${config.HOST}:${config.PORT} ` +
        `(env=${config.NODE_ENV}, paypal=${config.PAYPAL_ENV}, webhook=${webhooks.configured ? 'on' : 'off'}, admin=${admin ? 'on' : 'off'}, db=${config.databasePath})`,
    );
  });

  const shutdown = (signal: string) => {
    console.log(`[api] ${signal} received, shutting down`);
    telemetry.stopPruneTimer();
    orders.stopPruneTimer();
    if (adminPruneTimer) clearInterval(adminPruneTimer);
    server.close(() => {
      readDb?.close();
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
