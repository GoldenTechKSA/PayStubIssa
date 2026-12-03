import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const N = 32768;
const R = 8;
const P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Buffer {
  return scryptSync(password, salt, KEY_LEN, { N: n, r, p, maxmem: 256 * n * r });
}

/** Stored form: scrypt$<N>$<r>$<p>$<saltBase64>$<hashBase64>. */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_LEN);
  const hash = derive(password, salt, N, R, P);
  return ['scrypt', N, R, P, salt.toString('base64'), hash.toString('base64')].join('$');
}

/** Constant-time check; false (never a throw) on any malformed stored value. */
export function verifyPassword(password: string, stored: string): boolean {
  try {
    if (typeof password !== 'string' || typeof stored !== 'string') return false;
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [n, r, p] = [parts[1], parts[2], parts[3]].map((v) => (/^\d{1,7}$/.test(v) ? Number(v) : NaN));
    // Only the parameters hashPassword writes; a stored value cannot pick a costlier setting.
    if (n !== N || r !== R || p !== P) return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (salt.length === 0 || expected.length !== KEY_LEN) return false;
    const actual = derive(password, salt, n, r, p);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
