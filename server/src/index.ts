import { loadConfig, ConfigError } from './config';
import { openDatabase } from './db';
import { createPayPalClient } from './services/paypal';
import { OrderService } from './services/orders';
import { TelemetryService } from './services/telemetry';
import { RollupService, startHourlyRollup } from './admin/rollup';
import { recordProcessStart, withRollupMarker } from './admin/job-runs';
import { RequestStats } from './admin/request-stats';
import { WebhookService } from './services/webhooks';
import { wireAdmin } from './admin/wire';
import { createApp } from './app';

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

  const rollup = new RollupService({
    db,
    tz: config.ADMIN_TIMEZONE,
    paypalEnv: config.PAYPAL_ENV,
    retentionDays: config.TELEMETRY_RETENTION_DAYS,
  });
  const markedRollup = withRollupMarker(rollup, db);
  const telemetry = new TelemetryService({
    db,
    beforePrune: () => markedRollup.run(),
    enabled: config.TELEMETRY_ENABLED,
    retentionDays: config.TELEMETRY_RETENTION_DAYS,
    maxRows: config.TELEMETRY_MAX_ROWS,
    timeZone: config.ADMIN_TIMEZONE,
  });

  const webhooks = new WebhookService({ db, paypal, webhookId: config.PAYPAL_WEBHOOK_ID });
  if (!webhooks.configured) {
    console.warn('[config] PAYPAL_WEBHOOK_ID is not set — PayPal webhooks are refused (refunds and disputes will not reach the ledger).');
  }

  const adminWiring = wireAdmin(config, db, telemetry);
  const admin = adminWiring?.deps ?? null;

  recordProcessStart(db);
  const requestStats = new RequestStats({
    db,
    tz: config.ADMIN_TIMEZONE,
    takeIntake: () => telemetry.takeIntakeCounts(),
    returnIntake: c => telemetry.returnIntakeCounts(c),
  });

  const app = createApp({ config, orders, telemetry, webhooks, admin, requestStats });
  let stopRollup: (() => void) | null = null;
  const server = app.listen(config.PORT, config.HOST, () => {
    telemetry.startPruneTimer();
    stopRollup = startHourlyRollup(markedRollup);
    requestStats.start();
    orders.startPruneTimer();
    console.log(
      `[api] listening on http://${config.HOST}:${config.PORT} ` +
        `(env=${config.NODE_ENV}, paypal=${config.PAYPAL_ENV}, webhook=${webhooks.configured ? 'on' : 'off'}, admin=${admin ? 'on' : 'off'}, db=${config.databasePath})`,
    );
  });

  const shutdown = (signal: string) => {
    console.log(`[api] ${signal} received, shutting down`);
    telemetry.stopPruneTimer();
    stopRollup?.();
    orders.stopPruneTimer();
    requestStats.stop(); // saves the last minute now (a stuck connection can hold the close for seconds) ...
    server.close(() => {
      requestStats.stop(); // ... and again for the requests that finished while the server drained
      adminWiring?.stop();
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
