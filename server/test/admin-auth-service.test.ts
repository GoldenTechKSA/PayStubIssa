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
  const fail = (fn: () => unknown): HttpError => {
    try {
      fn();
    } catch (e) {
      return e as HttpError;
    }
    throw new Error('expected a throw');
  };
  const wrong = (ip: string) => fail(() => tryLogin({ password: 'nope', ip }));

  beforeEach(() => {
    db = openDatabase(':memory:');
    secret = generateTotpSecret();
    nowMs = Date.parse('2026-12-02T10:00:00Z');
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
      expect(e.status).toBe(401);
      expect(e.code).toBe('ADMIN_SIGN_IN_FAILED');
    }
    expect(a.message).toBe(b.message);
  });

  it('refuses a code used twice, and a failed sign-in does not burn the step', () => {
    fail(() => tryLogin({ password: 'nope' }));
    tryLogin();
    nowMs += 1000;
    expect(fail(() => tryLogin()).status).toBe(401);
  });

  it('locks one IP after 5 failures, spares others, and frees it after 15 minutes', () => {
    for (let i = 0; i < 5; i++) wrong('A');
    const locked = fail(() => tryLogin({ ip: 'A' }));
    expect(locked.status).toBe(429);
    expect(locked.code).toBe('ADMIN_LOCKED');
    expect(() => tryLogin({ ip: 'B' })).not.toThrow();
    nowMs += 15 * MIN;
    expect(() => tryLogin({ ip: 'A' })).not.toThrow();
  });

  it('decides lockout before computing any hash', () => {
    for (let i = 0; i < 5; i++) wrong('A');
    vi.mocked(verifyPassword).mockClear();
    expect(fail(() => tryLogin({ ip: 'A' })).status).toBe(429);
    expect(verifyPassword).not.toHaveBeenCalled();
    tryLogin({ ip: 'B' });
    expect(verifyPassword).toHaveBeenCalledTimes(1);
  });

  it('records refused attempts as locked_out so a lockout cannot extend itself', () => {
    for (let i = 0; i < 5; i++) wrong('A');
    nowMs += 10 * MIN;
    expect(fail(() => tryLogin({ ip: 'A' })).status).toBe(429);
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
    expect(fail(() => tryLogin({ ip: 'fresh' })).status).toBe(429);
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
