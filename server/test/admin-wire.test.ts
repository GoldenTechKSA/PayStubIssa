import { describe, expect, it, vi } from 'vitest';
import { wireAdmin } from '../src/admin/wire';
import { hashPassword } from '../src/admin/password';
import { generateTotpSecret } from '../src/admin/totp';
import { makeService, makeTelemetry, testConfig } from './helpers';

const config = () => ({
  ...testConfig,
  databasePath: 'C:/not-memory.db',
  ADMIN_PASSWORD_HASH: hashPassword('pw'),
  ADMIN_TOTP_SECRET: generateTotpSecret(),
  adminConfigured: true,
});

describe('wireAdmin', () => {
  it('is null when admin is not configured', () => {
    const { db } = makeService();
    expect(wireAdmin(testConfig, db, makeTelemetry(db).telemetry)).toBeNull();
  });

  it('falls back to null, logging, when the read-only database cannot be opened', () => {
    const { db } = makeService();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const opener = vi.fn(() => {
      throw new Error('unable to open');
    });
    expect(wireAdmin(config(), db, makeTelemetry(db).telemetry, opener)).toBeNull();
    expect(opener).toHaveBeenCalledWith('C:/not-memory.db');
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();
  });

  it('builds the deps and a stop that closes the read handle', () => {
    const { db } = makeService();
    const close = vi.fn();
    const w = wireAdmin(config(), db, makeTelemetry(db).telemetry, () => ({ close }) as any)!;
    expect(w.deps.secureCookie).toBe(false);
    expect(w.deps.databasePath).toBe('C:/not-memory.db');
    w.stop();
    expect(close).toHaveBeenCalled();
  });
});
