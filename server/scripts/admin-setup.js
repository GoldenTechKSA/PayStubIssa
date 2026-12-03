#!/usr/bin/env node
/*
 * One-time (and rotation) setup of the admin dashboard's sign-in secrets.
 *
 *   node scripts/admin-setup.js
 *
 * Asks for a password twice (nothing is echoed, and it never goes into argv, the environment or
 * shell history), then prints two lines for server/.env and the otpauth:// address for an
 * authenticator app. It writes no file. Run it in a real terminal: with piped input it refuses.
 *
 * Plain CommonJS with only Node built-ins, like query.js, so it runs on a dist-only deploy. The
 * formats are those of src/admin/password.ts and src/admin/totp.ts; admin-setup-script.test.ts
 * keeps them in step.
 */
const crypto = require('node:crypto');

const N = 32768;
const R = 8;
const P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MIN_PASSWORD = 12;
const ISSUER = 'PayStubIssa';
const ACCOUNT = 'admin';

/** Stored form: scrypt$<N>$<r>$<p>$<saltBase64>$<hashBase64>. */
function makeHash(password) {
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = crypto.scryptSync(password, salt, KEY_LEN, { N, r: R, p: P, maxmem: 256 * N * R });
  return ['scrypt', N, R, P, salt.toString('base64'), hash.toString('base64')].join('$');
}

/** 20 random bytes as 32 base32 characters. */
function makeSecret() {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of crypto.randomBytes(20)) {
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

function otpauth(secret) {
  const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(ACCOUNT)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(ISSUER)}&algorithm=SHA1&digits=6&period=30`;
}

/** An error message, or null when the password is acceptable. */
function checkPassword(password) {
  return password.length < MIN_PASSWORD ? `The password must be at least ${MIN_PASSWORD} characters.` : null;
}

/** Reads one line from the terminal without echoing it. */
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const finish = (fn, arg) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      fn(arg);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish(resolve, buf);
        if (ch === '\u0003') return finish(reject, new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    console.error('This script asks for the password at a terminal and will not read it from a pipe. Run it directly: node scripts/admin-setup.js');
    return 1;
  }
  const password = await readHidden('New admin password (min 12 characters): ');
  const problem = checkPassword(password);
  if (problem) {
    console.error(problem);
    return 1;
  }
  const again = await readHidden('Type it again: ');
  if (again !== password) {
    console.error('The two entries differ. Nothing was generated.');
    return 1;
  }
  const secret = makeSecret();
  console.log(`ADMIN_PASSWORD_HASH=${makeHash(password)}`);
  console.log(`ADMIN_TOTP_SECRET=${secret}`);
  console.log('');
  console.log(`Authenticator address: ${otpauth(secret)}`);
  console.log('');
  console.log('1. Paste the two ADMIN_ lines into server/.env on the VPS (replace any old ones).');
  console.log('2. Add the secret to an authenticator app (type it in, or turn the address above into a QR code on your own computer).');
  console.log('3. Reload the API: pm2 reload ecosystem.config.cjs --only <app> --update-env');
  return 0;
}

module.exports = { makeHash, makeSecret, otpauth, checkPassword, main, ISSUER, ACCOUNT };

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
