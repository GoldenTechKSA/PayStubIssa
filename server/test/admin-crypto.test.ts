import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword } from '../src/admin/password';
import { generateTotpSecret, totpAt, verifyTotp, otpauthUri } from '../src/admin/totp';

const S = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('password hashing', () => {
  it('verifies the right password and rejects the wrong one', () => {
    const h = hashPassword('correct horse');
    expect(h.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(verifyPassword('correct horse', h)).toBe(true);
    expect(verifyPassword('wrong horse', h)).toBe(false);
  });
  it('returns false for malformed stored values', () => {
    expect(verifyPassword('x', 'garbage')).toBe(false);
    expect(verifyPassword('x', '')).toBe(false);
    expect(verifyPassword('x', 'scrypt$a$b$c$d$e')).toBe(false);
    expect(verifyPassword('x', 'scrypt$32768$8$1$AAAA$')).toBe(false);
    expect(verifyPassword('x', 'scrypt$999999999999$8$1$AAAA$AAAA')).toBe(false);
  });
  it('salts: two hashes of one password differ', () => {
    expect(hashPassword('pw')).not.toBe(hashPassword('pw'));
  });
});

describe('totp', () => {
  it('matches the RFC 6238 vectors (last six digits)', () => {
    expect(totpAt(S, 59_000)).toBe('287082');
    expect(totpAt(S, 1111111109_000)).toBe('081804');
    expect(totpAt(S, 1234567890_000)).toBe('005924');
  });
  it('generates a 32-character base32 secret', () => {
    expect(generateTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });
  const now = 1234567890_000;
  const step = Math.floor(now / 30_000);
  it('accepts the current, previous and next step', () => {
    expect(verifyTotp(S, totpAt(S, now), now, 0)).toBe(step);
    expect(verifyTotp(S, totpAt(S, now - 30_000), now, 0)).toBe(step - 1);
    expect(verifyTotp(S, totpAt(S, now + 30_000), now, 0)).toBe(step + 1);
  });
  it('rejects two steps away and malformed codes', () => {
    expect(verifyTotp(S, totpAt(S, now - 60_000), now, 0)).toBeNull();
    expect(verifyTotp(S, totpAt(S, now + 60_000), now, 0)).toBeNull();
    expect(verifyTotp(S, '12345', now, 0)).toBeNull();
    expect(verifyTotp(S, '1234567', now, 0)).toBeNull();
    expect(verifyTotp(S, 'abcdef', now, 0)).toBeNull();
  });
  it('rejects a replay of a step already used', () => {
    expect(verifyTotp(S, totpAt(S, now), now, step)).toBeNull();
    expect(verifyTotp(S, totpAt(S, now - 30_000), now, step)).toBeNull();
    expect(verifyTotp(S, totpAt(S, now + 30_000), now, step)).toBe(step + 1);
  });
  it('builds an otpauth uri', () => {
    const u = otpauthUri(S, 'owner', 'PayStubIssa Admin');
    expect(u.startsWith('otpauth://totp/')).toBe(true);
    expect(u).toContain('secret=' + S);
    expect(u).toContain('issuer=PayStubIssa%20Admin');
  });
});
