import { describe, expect, it } from 'vitest';
import { ADMIN_PASSWORD_MAX } from '../src/admin/auth-service';
import { hashPassword, verifyPassword } from '../src/admin/password';
import { generateTotpSecret, otpauthUri, totpAt, verifyTotp } from '../src/admin/totp';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const script = require('../scripts/admin-setup.js');

describe('scripts/admin-setup.js', () => {
  it('makeHash produces what verifyPassword accepts, and nothing else', () => {
    const stored = script.makeHash('correct horse battery');
    expect(stored.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(verifyPassword('correct horse battery', stored)).toBe(true);
    expect(verifyPassword('wrong password here', stored)).toBe(false);
  });

  it('hashes written by password.ts verify under the script format too (same shape)', () => {
    expect(hashPassword('x').split('$').length).toBe(script.makeHash('x').split('$').length);
  });

  it('makeSecret is a 32-character base32 secret that verifies against totp.ts', () => {
    const secret = script.makeSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const t = Date.UTC(2026, 11, 2, 12, 0, 0);
    expect(verifyTotp(secret, totpAt(secret, t), t, 0)).not.toBeNull();
    expect(generateTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('otpauth address matches totp.ts for the same secret', () => {
    const secret = script.makeSecret();
    expect(script.otpauth(secret)).toBe(otpauthUri(secret, script.ACCOUNT, script.ISSUER));
  });

  it('requiring the module does not start a prompt, and a password under 12 characters is refused', () => {
    expect(typeof script.main).toBe('function');
    expect(script.checkPassword('short')).toMatch(/12/);
    expect(script.checkPassword('long enough pass')).toBeNull();
  });

  it('refuses a password the sign-in route would refuse, with the same maximum', () => {
    expect(script.PASSWORD_MAX).toBe(ADMIN_PASSWORD_MAX);
    expect(script.checkPassword('x'.repeat(ADMIN_PASSWORD_MAX))).toBeNull();
    expect(script.checkPassword('x'.repeat(ADMIN_PASSWORD_MAX + 1))).toMatch(new RegExp(String(ADMIN_PASSWORD_MAX)));
  });

  it('the hidden prompt refuses control characters but keeps backspace, Enter and Ctrl-C', () => {
    const feed = (chunk: string, buf = '') => script.applyKey(buf, chunk);
    expect(feed('\u001b', 'abc')).toEqual({ buf: 'abc', warn: expect.stringMatching(/again/i) });
    expect(feed('\t', 'abc').warn).toBeTruthy();
    expect(feed('d', 'abc')).toEqual({ buf: 'abcd' });
    expect(feed('\u007f', 'abc')).toEqual({ buf: 'ab' });
    expect(feed('\b', 'abc')).toEqual({ buf: 'ab' });
    expect(feed('\r', 'abc')).toEqual({ buf: 'abc', done: true });
    expect(feed('\u0003', 'abc')).toEqual({ buf: 'abc', cancel: true });
  });
});
