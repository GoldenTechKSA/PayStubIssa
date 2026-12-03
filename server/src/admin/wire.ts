import Database from 'better-sqlite3';
import type { Config } from '../config';
import type { AdminDeps } from '../routes/admin';
import type { TelemetryService } from '../services/telemetry';
import { AdminAuthService } from './auth-service';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AdminWiring {
  deps: AdminDeps;
  /** Clears the daily housekeeping timer and closes the read-only handle. */
  stop(): void;
}

/**
 * Builds the admin area, or null when it is not configured or cannot start. A failure here
 * (say, the read-only database handle) switches only the admin area off; checkout still boots.
 */
export function wireAdmin(
  config: Config,
  db: Database.Database,
  telemetry: TelemetryService,
  openReadDb: (path: string) => Database.Database = path => new Database(path, { readonly: true }),
): AdminWiring | null {
  if (!config.adminConfigured) return null;
  let readDb: Database.Database | null = null;
  try {
    // An in-memory database cannot be reopened, so it is shared.
    readDb = config.databasePath === ':memory:' ? null : openReadDb(config.databasePath);
    const auth = new AdminAuthService({
      db,
      passwordHash: config.ADMIN_PASSWORD_HASH!,
      totpSecret: config.ADMIN_TOTP_SECRET!,
      idleMinutes: config.ADMIN_SESSION_IDLE_MINUTES,
      maxHours: config.ADMIN_SESSION_MAX_HOURS,
      log: (site, props) => telemetry.log(site, props),
    });
    const production = config.NODE_ENV === 'production';
    const deps: AdminDeps = {
      auth,
      readDb: readDb ?? db,
      ctx: { tz: config.ADMIN_TIMEZONE, paypalEnv: config.PAYPAL_ENV, tiers: config.priceTiers, now: () => new Date() },
      siteOrigins: ['https://paystubissa.com', 'https://staging.paystubissa.com', ...(production ? [] : ['http://localhost:3000'])],
      secureCookie: production,
      idleMinutes: config.ADMIN_SESSION_IDLE_MINUTES,
      webhookConfigured: config.PAYPAL_WEBHOOK_ID !== undefined,
      maxHours: config.ADMIN_SESSION_MAX_HOURS,
      databasePath: config.databasePath,
    };
    const prune = () => {
      try {
        auth.prune();
      } catch (err) {
        console.error('[admin] housekeeping failed', err);
      }
    };
    prune();
    const timer = setInterval(prune, DAY_MS);
    timer.unref();
    const opened = readDb;
    return {
      deps,
      stop: () => {
        clearInterval(timer);
        opened?.close();
      },
    };
  } catch (err) {
    console.error('[admin] could not start; the admin area is off, checkout is unaffected', err);
    try {
      readDb?.close();
    } catch {
      /* already unusable */
    }
    return null;
  }
}
