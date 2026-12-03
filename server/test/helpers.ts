import { openDatabase } from '../src/db';
import { OrderService } from '../src/services/orders';
import type { CaptureResult, CreatedOrder, CreateOrderInput, PayPalClient, VerifyWebhookInput } from '../src/services/paypal';
import { PayPalError } from '../src/services/paypal';
import type { PricingRules } from '../src/services/pricing';
import type { Config } from '../src/config';
import type Database from 'better-sqlite3';
import { TelemetryService } from '../src/services/telemetry';
import { WebhookService } from '../src/services/webhooks';
import { AdminAuthService } from '../src/admin/auth-service';
import { hashPassword } from '../src/admin/password';
import { generateTotpSecret, totpAt } from '../src/admin/totp';
import type { AdminDeps } from '../src/routes/admin';

export const JWT_SECRET = 'test-secret-that-is-definitely-longer-than-32-chars';

export const rules: PricingRules = {
  currency: 'USD',
  tiers: {
    paystub: [
      { minQty: 1, unitCents: 899 },
      { minQty: 2, unitCents: 799 },
      { minQty: 5, unitCents: 699 },
      { minQty: 9, unitCents: 599 },
    ],
  },
  maxQty: 12,
  coupons: {},
};

export const testConfig: Config = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: 0,
  TRUST_PROXY: 0,
  PAYPAL_ENV: 'sandbox',
  PAYPAL_CLIENT_ID: 'test-client-id',
  PAYPAL_CLIENT_SECRET: 'test-secret',
  PAYPAL_WEBHOOK_ID: undefined,
  JWT_SECRET,
  UNLOCK_TOKEN_TTL_MINUTES: 60,
  CORRECTION_CODE_TTL_DAYS: 14,
  CURRENCY: 'USD',
  priceTiers: rules.tiers.paystub,
  MAX_STUBS_PER_ORDER: 12,
  coupons: {},
  DATABASE_PATH: ':memory:',
  databasePath: ':memory:',
  ADMIN_PASSWORD_HASH: undefined,
  ADMIN_TOTP_SECRET: undefined,
  ADMIN_SESSION_IDLE_MINUTES: 30,
  ADMIN_SESSION_MAX_HOURS: 12,
  ADMIN_TIMEZONE: 'America/Los_Angeles',
  adminConfigured: false,
  TELEMETRY_ENABLED: true,
  TELEMETRY_RETENTION_DAYS: 90,
  ORDER_RETENTION_DAYS: 1095,
  TELEMETRY_MAX_ROWS: 2_000_000,
};

/**
 * In-memory stand-in for PayPal. Records every order it creates so a capture can
 * echo the right amount back, and lets a test override the next capture outcome.
 */
export class FakePayPal implements PayPalClient {
  readonly env = 'sandbox' as const;
  readonly created = new Map<string, CreateOrderInput>();
  captureCalls = 0;
  createCalls = 0;
  private seq = 0;
  /** If set, the next capture resolves/rejects with this instead of the happy path. */
  nextCapture: Partial<CaptureResult> | Error | null = null;
  /** If set, createOrder rejects with this. */
  failCreate: Error | null = null;

  async createOrder(input: CreateOrderInput): Promise<CreatedOrder> {
    this.createCalls += 1;
    if (this.failCreate) throw this.failCreate;
    const id = `ORDER${++this.seq}`;
    this.created.set(id, input);
    return { id, status: 'CREATED' };
  }

  async captureOrder(orderId: string): Promise<CaptureResult> {
    this.captureCalls += 1;
    const override = this.nextCapture;
    this.nextCapture = null;
    if (override instanceof Error) throw override;
    const input = this.created.get(orderId);
    if (!input) throw new PayPalError('not found', 404, 'RESOURCE_NOT_FOUND');
    const happy: CaptureResult = {
      orderId,
      status: 'COMPLETED',
      captureId: `CAP-${orderId}`,
      captureStatus: 'COMPLETED',
      capturedCents: input.quote.totalCents,
      currency: input.quote.currency,
      raw: { id: orderId, status: 'COMPLETED' },
    };
    return { ...happy, ...(override ?? {}) };
  }

  async getOrder(orderId: string): Promise<CaptureResult> {
    return this.captureOrder(orderId);
  }

  /** What the next webhook verifications answer: true/false, or an Error to throw. */
  verifyResult: boolean | Error = true;
  readonly verifyCalls: VerifyWebhookInput[] = [];

  async verifyWebhookSignature(input: VerifyWebhookInput): Promise<boolean> {
    this.verifyCalls.push(input);
    if (this.verifyResult instanceof Error) throw this.verifyResult;
    return this.verifyResult;
  }
}

/** A WebhookService on the same DB and fake PayPal as the order service; `webhookId: undefined` means "not configured". */
export function makeWebhooks(
  db: Database.Database,
  paypal: PayPalClient,
  overrides: { webhookId?: string; now?: () => Date } = { webhookId: 'WH-TEST' },
) {
  return new WebhookService({ db, paypal, webhookId: overrides.webhookId, now: overrides.now });
}

export function makeService(overrides: Partial<{ paypal: PayPalClient; now: () => Date; retentionDays: number }> = {}) {
  const db = openDatabase(':memory:');
  const paypal = overrides.paypal ?? new FakePayPal();
  const service = new OrderService({
    db,
    paypal,
    pricing: rules,
    jwtSecret: JWT_SECRET,
    tokenTtlMinutes: 60,
    correctionCodeTtlDays: 14,
    retentionDays: overrides.retentionDays,
    now: overrides.now,
  });
  return { db, paypal: paypal as FakePayPal, service };
}

/** A TelemetryService on the given DB whose console lines are captured instead of printed. */
export function makeTelemetry(db: Database.Database, overrides: Partial<{ enabled: boolean }> = {}) {
  const lines: string[] = [];
  const telemetry = new TelemetryService({ db, enabled: overrides.enabled ?? true, retentionDays: 90, out: l => lines.push(l) });
  return { telemetry, lines };
}

export const ADMIN_TEST_PASSWORD = 'correct horse battery staple';

/** A configured admin area on the given DB: the deps for `createApp({ admin })`, plus the credentials to sign in with. */
export function makeAdmin(db: Database.Database, overrides: Partial<AdminDeps> = {}) {
  const secret = generateTotpSecret();
  const auth = new AdminAuthService({
    db,
    passwordHash: hashPassword(ADMIN_TEST_PASSWORD),
    totpSecret: secret,
    idleMinutes: 30,
    maxHours: 12,
  });
  const deps: AdminDeps = {
    auth,
    readDb: db,
    ctx: { tz: 'America/Los_Angeles', paypalEnv: 'sandbox', tiers: rules.tiers.paystub, now: () => new Date() },
    siteOrigins: ['https://paystubissa.com'],
    secureCookie: false,
    idleMinutes: 30,
    webhookConfigured: true,
    maxHours: 12,
    ...overrides,
  };
  return { deps, auth, password: ADMIN_TEST_PASSWORD, secret, codeNow: () => totpAt(secret, Date.now()) };
}
