import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { HttpError } from '../lib/errors';
import { S, type SiteCode } from '../telemetry/codes';
import type { Props } from '../telemetry/scrub';
import { verifyPassword } from './password';
import { verifyTotp } from './totp';

/** The longest password sign-in accepts; the sign-in route and scripts/admin-setup.js use the same number. */
export const ADMIN_PASSWORD_MAX = 200;

export type AuditEvent = 'login_ok' | 'login_failed' | 'locked_out' | 'logout' | 'order_viewed';

export interface AuditRow {
  at: string;
  event: AuditEvent;
  ip: string | null;
  userAgent: string | null;
  orderId: string | null;
}

export interface AdminAuthDeps {
  db: Database.Database;
  passwordHash: string;
  totpSecret: string;
  idleMinutes: number;
  maxHours: number;
  now?: () => Date;
  log?: (site: SiteCode, props?: Props) => void;
}

interface Who {
  ip?: string;
  userAgent?: string;
  orderId?: string;
}

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;
const IP_MAX_FAILURES = 5;
const IP_WINDOW_MS = 15 * MIN_MS;
const GLOBAL_MAX_FAILURES = 30;
const GLOBAL_WINDOW_MS = 60 * MIN_MS;
const LOCK_MS = 15 * MIN_MS;
/** An address with a sign-in this recent is exempt from the global rule (never from its own per-address rule). */
const KNOWN_ADDRESS_DAYS = 30;
/** Must stay at or under the audit retention, so the sign-in row that grants the exemption is never pruned early. */
const AUDIT_RETENTION_DAYS = 90;
const USER_AGENT_MAX = 256;
const LAST_STEP_KEY = 'totp_last_step';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export class AdminAuthService {
  private readonly now: () => Date;
  private readonly log: (site: SiteCode, props?: Props) => void;

  constructor(private readonly deps: AdminAuthDeps) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => undefined);
  }

  /** Throws HttpError(401,'ADMIN_SIGN_IN_FAILED') or HttpError(429,'ADMIN_LOCKED'). */
  login(input: { password: string; code: string; ip?: string; userAgent?: string }): { token: string } {
    const who = { ip: input.ip, userAgent: input.userAgent };
    const nowMs = this.now().getTime();

    if (this.isLockedOut(input.ip ?? null, nowMs)) {
      this.audit('locked_out', who);
      this.log(S.ADMIN_LOCKED_OUT);
      throw new HttpError(429, 'ADMIN_LOCKED', 'Too many failed sign-in attempts. Try again later.');
    }

    // Evaluate both factors every time so timing does not reveal which one was wrong.
    // An over-long password is an ordinary failure, refused without hashing (scrypt time grows with length).
    const password = String(input.password ?? '');
    const passwordOk = password.length <= ADMIN_PASSWORD_MAX && verifyPassword(password, this.deps.passwordHash);
    const step = verifyTotp(this.deps.totpSecret, String(input.code ?? ''), nowMs, this.lastStep());
    if (!passwordOk || step === null) {
      this.audit('login_failed', who);
      this.log(S.ADMIN_LOGIN_FAILED);
      throw new HttpError(401, 'ADMIN_SIGN_IN_FAILED', 'Sign-in failed.');
    }

    const token = randomBytes(32).toString('base64url');
    const at = new Date(nowMs).toISOString();
    this.deps.db.transaction(() => {
      this.deps.db
        .prepare('INSERT INTO admin_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(LAST_STEP_KEY, String(step));
      this.deps.db.prepare('DELETE FROM admin_sessions').run();
      this.deps.db
        .prepare('INSERT INTO admin_sessions (token_hash, created_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?)')
        .run(sha256(token), at, at, input.ip ?? null, clip(input.userAgent));
    })();
    this.audit('login_ok', who);
    this.log(S.ADMIN_LOGIN_OK);
    return { token };
  }

  /** True and refreshes last_seen when the token names a live session. */
  check(token: string | undefined): boolean {
    if (!token) return false;
    const hash = sha256(token);
    const row = this.deps.db
      .prepare('SELECT created_at, last_seen_at FROM admin_sessions WHERE token_hash = ?')
      .get(hash) as { created_at: string; last_seen_at: string } | undefined;
    if (!row) return false;
    const nowMs = this.now().getTime();
    const idleOk = nowMs - Date.parse(row.last_seen_at) <= this.deps.idleMinutes * MIN_MS;
    const absoluteOk = nowMs - Date.parse(row.created_at) <= this.deps.maxHours * 60 * MIN_MS;
    if (!idleOk || !absoluteOk) {
      this.deps.db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hash);
      return false;
    }
    this.deps.db
      .prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?')
      .run(new Date(nowMs).toISOString(), hash);
    return true;
  }

  logout(token: string | undefined, who: { ip?: string; userAgent?: string } = {}): void {
    if (!token) return;
    const { changes } = this.deps.db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(sha256(token));
    if (changes === 0) return;
    this.audit('logout', who);
    this.log(S.ADMIN_LOGOUT);
  }

  audit(event: AuditEvent, who: Who = {}): void {
    this.deps.db
      .prepare('INSERT INTO admin_audit (at, event, ip, user_agent, order_id) VALUES (?, ?, ?, ?, ?)')
      .run(this.now().toISOString(), event, who.ip ?? null, clip(who.userAgent), who.orderId ?? null);
    // The one emit site for the order-viewed code; the printed line carries no order id.
    if (event === 'order_viewed') this.log(S.ADMIN_ORDER_VIEWED);
  }

  recentAudit(limit: number): AuditRow[] {
    const rows = this.deps.db
      .prepare('SELECT at, event, ip, user_agent, order_id FROM admin_audit ORDER BY at DESC, id DESC LIMIT ?')
      .all(limit) as Array<{ at: string; event: AuditEvent; ip: string | null; user_agent: string | null; order_id: string | null }>;
    return rows.map(r => ({ at: r.at, event: r.event, ip: r.ip, userAgent: r.user_agent, orderId: r.order_id }));
  }

  /** Audit rows older than 90 days and expired sessions. */
  prune(): void {
    const nowMs = this.now().getTime();
    this.deps.db
      .prepare('DELETE FROM admin_audit WHERE at < ?')
      .run(new Date(nowMs - AUDIT_RETENTION_DAYS * DAY_MS).toISOString());
    this.deps.db
      .prepare('DELETE FROM admin_sessions WHERE last_seen_at < ? OR created_at < ?')
      .run(
        new Date(nowMs - this.deps.idleMinutes * MIN_MS).toISOString(),
        new Date(nowMs - this.deps.maxHours * 60 * MIN_MS).toISOString(),
      );
  }

  private lastStep(): number {
    const row = this.deps.db.prepare('SELECT value FROM admin_state WHERE key = ?').get(LAST_STEP_KEY) as
      | { value: string }
      | undefined;
    const n = row ? Number(row.value) : -1;
    return Number.isFinite(n) ? n : -1;
  }

  /**
   * Derived from `login_failed` rows so a restart does not reset it. Refused attempts are
   * recorded as `locked_out`, which is not counted: a lockout cannot extend itself.
   * A rule trips when its Nth most recent failure is within the window of the latest one;
   * the lock then runs LOCK_MS from that latest failure.
   */
  private isLockedOut(ip: string | null, nowMs: number): boolean {
    const tripped = (max: number, windowMs: number, ipFilter: boolean): boolean => {
      const rows = (ipFilter
        ? this.deps.db
            .prepare("SELECT at FROM admin_audit WHERE event = 'login_failed' AND ip IS ? ORDER BY at DESC, id DESC LIMIT ?")
            .all(ip, max)
        : this.deps.db
            .prepare("SELECT at FROM admin_audit WHERE event = 'login_failed' ORDER BY at DESC, id DESC LIMIT ?")
            .all(max)) as Array<{ at: string }>;
      if (rows.length < max) return false;
      const last = Date.parse(rows[0].at);
      const nth = Date.parse(rows[max - 1].at);
      return last - nth <= windowMs && nowMs < last + LOCK_MS;
    };
    if (tripped(IP_MAX_FAILURES, IP_WINDOW_MS, true)) return true;
    // An address that signed in within the last 30 days is not held by the global rule, so a
    // stranger cannot keep the owner out by failing from other addresses.
    return tripped(GLOBAL_MAX_FAILURES, GLOBAL_WINDOW_MS, false) && !this.isKnownAddress(ip, nowMs);
  }

  private isKnownAddress(ip: string | null, nowMs: number): boolean {
    if (ip === null) return false;
    const since = new Date(nowMs - KNOWN_ADDRESS_DAYS * DAY_MS).toISOString();
    return this.deps.db.prepare("SELECT 1 FROM admin_audit WHERE event = 'login_ok' AND ip = ? AND at >= ? LIMIT 1").get(ip, since) !== undefined;
  }
}

function clip(userAgent: string | undefined): string | null {
  return userAgent ? userAgent.slice(0, USER_AGENT_MAX) : null;
}
