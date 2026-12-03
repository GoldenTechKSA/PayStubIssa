import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../src/db';
import { AdminAuthService } from '../src/admin/auth-service';
import { hashPassword, verifyPassword } from '../src/admin/password';
import { generateTotpSecret, totpAt } from '../src/admin/totp';
import { TelemetryService } from '../src/services/telemetry';
import { S } from '../src/telemetry/codes';
import { HttpError } from '../src/lib/errors';

vi.mock('../src/admin/password', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/admin/password')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});

const PASSWORD = 'correct horse battery staple';
const MIN = 60_000;
const T0 = Date.parse('2026-12-02T10:00:00Z');

describe('AdminAuthService', () => {
  let db: Database.Database;
  let secret: string;
  let nowMs: number;
  let svc: AdminAuthService;
  const lines: number[] = [];

  const make = (idleMinutes = 30, maxHours = 12) =>
    new AdminAuthService({
      db,
      passwordHash: hashPassword(PASSWORD),
      totpSecret: secret,
      idleMinutes,
      maxHours,
      now: () => new Date(nowMs),
      log: site => void lines.push(site.code),
    });
  const code = () => totpAt(secret, nowMs);
  const tryLogin = (o: { password?: string; code?: string; ip?: string } = {}) =>
    svc.login({ password: o.password ?? PASSWORD, code: o.code ?? code(), ip: o.ip ?? '1.1.1.1', userAgent: 'UA' });
  const fail = (fn: () => unknown, status = 401): HttpError => {
    let err: unknown;
    try {
      fn();
    } catch (e) {
      err = e;
    }
    if (!(err instanceof HttpError)) throw new Error('expected an HttpError');
    expect(err.status).toBe(status);
    return err;
  };
  const wrong = (ip: string) => fail(() => tryLogin({ password: 'nope', ip }));

  beforeEach(() => {
    db = openDatabase(':memory:');
    secret = generateTotpSecret();
    nowMs = T0;
    lines.length = 0;
    svc = make();
  });

  it('signs in with the right password and code, and audits it', () => {
    const { token } = tryLogin({ ip: '9.9.9.9' });
    expect(svc.check(token)).toBe(true);
    const row = db.prepare("SELECT * FROM admin_audit WHERE event = 'login_ok'").get() as { ip: string };
    expect(row.ip).toBe('9.9.9.9');
    expect(lines).toContain(S.ADMIN_LOGIN_OK.code);
  });

  it('stores only a hash of the token', () => {
    const { token } = tryLogin();
    const rows = db.prepare('SELECT token_hash FROM admin_sessions').all() as { token_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toContain(token);
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers a wrong password and a wrong code identically', () => {
    const a = fail(() => tryLogin({ password: 'nope' }));
    const b = fail(() => tryLogin({ code: code() === '000000' ? '111111' : '000000' }));
    for (const e of [a, b]) {
      expect(e.code).toBe('ADMIN_SIGN_IN_FAILED');
    }
    expect(a.message).toBe(b.message);
  });

  it('refuses a code used twice, and a failed sign-in does not burn the step', () => {
    fail(() => tryLogin({ password: 'nope' }));
    tryLogin();
    nowMs += 1000;
    fail(() => tryLogin());
  });

  it('locks one IP after 5 failures, spares others, and frees it after 15 minutes', () => {
    for (let i = 0; i < 5; i++) wrong('A');
    const locked = fail(() => tryLogin({ ip: 'A' }), 429);
    expect(locked.code).toBe('ADMIN_LOCKED');
    expect(() => tryLogin({ ip: 'B' })).not.toThrow();
    nowMs += 15 * MIN;
    expect(() => tryLogin({ ip: 'A' })).not.toThrow();
  });

  it('decides lockout before computing any hash', () => {
    for (let i = 0; i < 5; i++) wrong('A');
    vi.mocked(verifyPassword).mockClear();
    fail(() => tryLogin({ ip: 'A' }), 429);
    expect(verifyPassword).not.toHaveBeenCalled();
    tryLogin({ ip: 'B' });
    expect(verifyPassword).toHaveBeenCalledTimes(1);
  });

  it('decides the global lockout before computing any hash', () => {
    for (let i = 0; i < 30; i++) wrong(`ip${i}`);
    vi.mocked(verifyPassword).mockClear();
    fail(() => tryLogin({ ip: 'fresh' }), 429);
    expect(verifyPassword).not.toHaveBeenCalled();
  });

  it('times the per-IP lock from the last failure, not the first', () => {
    for (const m of [0, 3, 6, 9, 14]) {
      nowMs = T0 + m * MIN;
      wrong('A');
    }
    nowMs = T0 + 29 * MIN - 1000;
    fail(() => tryLogin({ ip: 'A' }), 429);
    nowMs = T0 + 29 * MIN + 1000;
    expect(() => tryLogin({ ip: 'A' })).not.toThrow();
  });

  it('times the global lock from the last failure, not the first', () => {
    for (let i = 0; i < 30; i++) {
      nowMs = T0 + Math.round((i * 59 * MIN) / 29);
      wrong(`ip${i}`);
    }
    nowMs = T0 + 59 * MIN + 14 * MIN;
    fail(() => tryLogin({ ip: 'fresh' }), 429);
    nowMs = T0 + 59 * MIN + 15 * MIN + 1000;
    expect(() => tryLogin({ ip: 'fresh' })).not.toThrow();
  });

  it('refuses an over-long password as an ordinary failure without hashing it', () => {
    vi.mocked(verifyPassword).mockClear();
    const e = fail(() => tryLogin({ password: 'x'.repeat(1025) }));
    expect(e.code).toBe('ADMIN_SIGN_IN_FAILED');
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE event = 'login_failed'").get()).toEqual({ n: 1 });
  });

  it('audits a logout only when a session was actually ended', () => {
    svc.logout('not-a-session', { ip: '1.1.1.1' });
    svc.logout(undefined);
    expect(svc.recentAudit(10)).toHaveLength(0);
    expect(lines).not.toContain(S.ADMIN_LOGOUT.code);
  });

  it('records refused attempts as locked_out so a lockout cannot extend itself', () => {
    for (let i = 0; i < 5; i++) wrong('A');
    nowMs += 10 * MIN;
    fail(() => tryLogin({ ip: 'A' }), 429);
    const n = (e: string) => (db.prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE event = ?').get(e) as { n: number }).n;
    expect(n('login_failed')).toBe(5);
    expect(n('locked_out')).toBe(1);
    nowMs += 5 * MIN;
    expect(() => tryLogin({ ip: 'A' })).not.toThrow();
  });

  it('locks everyone after 30 failures from many IPs within an hour', () => {
    for (let i = 0; i < 30; i++) {
      wrong(`ip${i}`);
      nowMs += MIN;
    }
    fail(() => tryLogin({ ip: 'fresh' }), 429);
  });

  it('expires a session after the idle time', () => {
    const { token } = tryLogin();
    nowMs += 31 * MIN;
    expect(svc.check(token)).toBe(false);
  });

  it('keeps a used session alive until the absolute limit', () => {
    const { token } = tryLogin();
    for (let i = 0; i < 12 * 6; i++) {
      nowMs += 10 * MIN;
      expect(svc.check(token)).toBe(true);
    }
    nowMs += 10 * MIN;
    expect(svc.check(token)).toBe(false);
  });

  it('allows one session at a time and logout ends it and is audited', () => {
    const first = tryLogin().token;
    nowMs += 31_000;
    const second = tryLogin().token;
    expect(svc.check(first)).toBe(false);
    expect(svc.check(second)).toBe(true);
    svc.logout(second, { ip: '1.1.1.1' });
    expect(svc.check(second)).toBe(false);
    expect(svc.check(undefined)).toBe(false);
    expect(svc.recentAudit(10).map(r => r.event)).toContain('logout');
  });

  it('prunes audit rows older than 90 days only', () => {
    svc.audit('order_viewed', { orderId: 'old' });
    nowMs += 91 * 24 * 60 * MIN;
    svc.audit('order_viewed', { orderId: 'new' });
    svc.prune();
    expect(svc.recentAudit(10).map(r => r.orderId)).toEqual(['new']);
  });

  describe('global lockout and known addresses', () => {
    const DAY = 24 * 60 * MIN;
    const signedInDaysAgo = (ip: string, days: number) => {
      const keep = nowMs;
      nowMs = keep - days * DAY;
      tryLogin({ ip });
      nowMs = keep;
    };
    const trip = () => {
      for (let i = 0; i < 30; i++) wrong(`other${i}`);
    };

    it('refuses a never-seen address while the global rule is tripped', () => {
      trip();
      fail(() => tryLogin({ ip: 'stranger' }), 429);
    });

    it('lets an address with a sign-in 29 days ago through the global rule', () => {
      signedInDaysAgo('home', 29);
      trip();
      expect(() => tryLogin({ ip: 'home' })).not.toThrow();
    });

    it('refuses an address whose last sign-in was 31 days ago', () => {
      signedInDaysAgo('home', 31);
      trip();
      fail(() => tryLogin({ ip: 'home' }), 429);
    });

    it('still locks the exempt address after its own 5 failures, and audits it', () => {
      signedInDaysAgo('home', 1);
      for (let i = 0; i < 5; i++) wrong('home');
      fail(() => tryLogin({ ip: 'home' }), 429);
      expect(db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE event = 'locked_out'").get()).toEqual({ n: 1 });
    });

    it('keeps a sign-in row younger than the exemption window through the audit prune', () => {
      signedInDaysAgo('home', 29);
      svc.prune();
      expect(db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE event = 'login_ok'").get()).toEqual({ n: 1 });
    });
  });

  it('prints the order-viewed code from the audit path only', () => {
    svc.audit('order_viewed', { orderId: 'o1' });
    expect(lines).toEqual([S.ADMIN_ORDER_VIEWED.code]);
  });

  it('leaves no secret in audit rows', () => {
    const { token } = tryLogin();
    const dump = JSON.stringify(db.prepare('SELECT * FROM admin_audit').all());
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain(secret);
  });
});

describe('admin site codes', () => {
  it('are printed but never stored', () => {
    const db = openDatabase(':memory:');
    const out: string[] = [];
    const t = new TelemetryService({ db, enabled: true, retentionDays: 90, out: l => void out.push(l) });
    t.log(S.ADMIN_LOGIN_OK);
    expect(out).toHaveLength(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get() as { n: number }).n).toBe(0);
    t.log(S.PAYMENTS_ORDER_CREATED);
    expect((db.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get() as { n: number }).n).toBe(1);
  });
});
