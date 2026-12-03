import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'node:path';
import { loadConfig, ConfigError } from '../src/config';

const minimalEnv = {
  PAYSTUB_ENV_FILE: path.join('test', 'does-not-exist.env'),
  PAYPAL_CLIENT_ID: 'id',
  PAYPAL_CLIENT_SECRET: 'secret',
  JWT_SECRET: 'test-secret-that-is-definitely-longer-than-32-chars',
};
const HASH = 'scrypt$16384$8$1$c2FsdA$aGFzaA';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

afterEach(() => vi.restoreAllMocks());

describe('admin configuration', () => {
  it('is off, without complaint, when neither variable is set', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = loadConfig({ ...minimalEnv });
    expect(cfg.adminConfigured).toBe(false);
    expect(cfg.ADMIN_PASSWORD_HASH).toBeUndefined();
    expect(cfg.ADMIN_TOTP_SECRET).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats empty strings as unset', () => {
    const cfg = loadConfig({ ...minimalEnv, ADMIN_PASSWORD_HASH: '', ADMIN_TOTP_SECRET: '' });
    expect(cfg.adminConfigured).toBe(false);
  });

  it('is on when both are set and well-formed, with defaults for the rest', () => {
    const cfg = loadConfig({ ...minimalEnv, ADMIN_PASSWORD_HASH: HASH, ADMIN_TOTP_SECRET: SECRET });
    expect(cfg.adminConfigured).toBe(true);
    expect(cfg.ADMIN_SESSION_IDLE_MINUTES).toBe(30);
    expect(cfg.ADMIN_SESSION_MAX_HOURS).toBe(12);
    expect(cfg.ADMIN_TIMEZONE).toBe('America/Los_Angeles');
  });

  it('stays off and warns naming the missing one when only one is set', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(loadConfig({ ...minimalEnv, ADMIN_PASSWORD_HASH: HASH }).adminConfigured).toBe(false);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('ADMIN_TOTP_SECRET'));
    expect(loadConfig({ ...minimalEnv, ADMIN_TOTP_SECRET: SECRET }).adminConfigured).toBe(false);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('ADMIN_PASSWORD_HASH'));
  });

  it('rejects a password hash that is not scrypt$', () => {
    expect(() => loadConfig({ ...minimalEnv, ADMIN_PASSWORD_HASH: 'plaintext', ADMIN_TOTP_SECRET: SECRET }))
      .toThrow(ConfigError);
    expect(() => loadConfig({ ...minimalEnv, ADMIN_PASSWORD_HASH: 'plaintext' })).toThrow(/ADMIN_PASSWORD_HASH/);
  });

  it('rejects a TOTP secret that is not base32 of at least 32 characters', () => {
    expect(() => loadConfig({ ...minimalEnv, ADMIN_TOTP_SECRET: 'short' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...minimalEnv, ADMIN_TOTP_SECRET: 'jbswy3dpehpk3pxpjbswy3dpehpk3pxp' })).toThrow(/ADMIN_TOTP_SECRET/);
  });

  it('rejects an unknown time zone', () => {
    expect(() => loadConfig({ ...minimalEnv, ADMIN_TIMEZONE: 'Not/AZone' })).toThrow(/ADMIN_TIMEZONE/);
    expect(loadConfig({ ...minimalEnv, ADMIN_TIMEZONE: 'Europe/Paris' }).ADMIN_TIMEZONE).toBe('Europe/Paris');
  });
});
