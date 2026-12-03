import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 20 random bytes as 32 base32 characters. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function codeForStep(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(bin % 1_000_000).padStart(6, '0');
}

export function totpAt(secretBase32: string, timeMs: number): string {
  return codeForStep(base32Decode(secretBase32), Math.floor(timeMs / STEP_MS));
}

/**
 * Returns the matched time step (current, previous or next) when `code` is valid
 * and the step is greater than lastUsedStep; otherwise null. Never throws.
 */
export function verifyTotp(secretBase32: string, code: string, nowMs: number, lastUsedStep: number): number | null {
  try {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
    const key = base32Decode(secretBase32);
    const current = Math.floor(nowMs / STEP_MS);
    const given = Buffer.from(code);
    let matched: number | null = null;
    // Check all three steps without early exit so timing does not reveal which one matched.
    for (const step of [current - 1, current, current + 1]) {
      const ok = timingSafeEqual(Buffer.from(codeForStep(key, step)), given);
      if (ok && step > lastUsedStep) matched = matched === null ? step : Math.max(matched, step);
    }
    return matched;
  } catch {
    return null;
  }
}

export function otpauthUri(secretBase32: string, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
