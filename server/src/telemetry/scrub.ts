/**
 * Server-side privacy backstop for telemetry props. The client is built never to send
 * form values, but this runs on every incoming event regardless, so a client bug cannot
 * put an SSN, EIN, name or wage figure into the database.
 */
export type Primitive = string | number | boolean | null;
export type Props = Record<string, Primitive>;

/** A key whose lowercase form contains any of these is dropped unless allow-listed. */
export const DENY_SUBSTRINGS: readonly string[] = [
  'ssn', 'ein', 'name', 'email', 'phone', 'address', 'street', 'city', 'zip',
  'salary', 'wage', 'rate', 'pay', 'gross', 'net', 'bonus', 'overtime', 'hours', 'tax',
];

/** Keys the registry is allowed to emit even though they match a deny substring. */
export const ALLOW_KEYS: ReadonlySet<string> = new Set([
  'templateId', 'templateKey', 'amountCents', 'stubCount', 'step', 'path', 'ms', 'orderId', 'code',
  'message', 'pages', 'attested', 'draftRestored', 'from', 'to', 'lastStep', 'component',
  'count', 'keys', 'reason', 'totalCents', 'captureId', 'capturedCents', 'currency', 'placement',
  'referrerHost', 'utmSource', 'utmMedium', 'utmCampaign', 'landingPath', 'automated',
]);

export const REDACTED = '[redacted]';

/**
 * `name` is the likeliest accidental PII key, so it is allowed only when the value is one of
 * the wizard's step labels (the 11xx events). Any other value is dropped.
 */
export const STEP_LABELS: ReadonlySet<string> = new Set(['Company', 'Employee', 'Pay period', 'Earnings', 'Template', 'Review']);

const SSN_RE = /\b\d{3}-?\d{2}-?\d{4}\b/g;
const EIN_RE = /\b\d{2}-?\d{7}\b/g;
const DIGIT_RUN_RE = /\d{9,}/g;
const EMAIL_RE = /[^\s@\/]+@[^\s@\/]+/g;

function isDenied(key: string, value: Primitive): boolean {
  if (key === 'name') return !(typeof value === 'string' && STEP_LABELS.has(value));
  if (ALLOW_KEYS.has(key)) return false;
  const k = key.toLowerCase();
  return DENY_SUBSTRINGS.some(s => k.includes(s));
}

/**
 * The campaign tags of the visit-started event [1006]. Ad platforms put long numeric ids in them (a campaign id is often
 * 10 or 11 digits), which the digit patterns would take for an SSN, EIN or account number; a tag in the strict tag
 * alphabet (letters, digits, `_ . -`, at most 64) is checked for an email address only.
 */
const VISIT_STARTED = 1006;
const UTM_KEYS: ReadonlySet<string> = new Set(['utmSource', 'utmMedium', 'utmCampaign']);
const UTM_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const redactEmail = (value: string) => (value.includes('@') ? value.replace(EMAIL_RE, REDACTED) : value);

function redact(value: string): string {
  return redactEmail(value).replace(SSN_RE, REDACTED).replace(EIN_RE, REDACTED).replace(DIGIT_RUN_RE, REDACTED);
}

/**
 * Returns a copy of `props` with denied keys removed and identifier-shaped digit runs
 * replaced. `removed` lists what changed: `key` for a dropped key, `key:value` for a
 * redacted string, so the caller can log a `[2003]` warning naming the leak. `code` is the event's site code: the
 * campaign tags of [1006] keep their digits (see UTM_KEYS).
 */
export function scrubProps(props: Props | undefined, code?: number): { props: Props | undefined; removed: string[] } {
  if (!props) return { props: undefined, removed: [] };
  const out: Props = {};
  const removed: string[] = [];
  for (const [key, value] of Object.entries(props)) {
    if (isDenied(key, value)) {
      removed.push(key);
      continue;
    }
    if (typeof value === 'string') {
      const clean = code === VISIT_STARTED && UTM_KEYS.has(key) && UTM_RE.test(value) ? redactEmail(value) : redact(value);
      if (clean !== value) removed.push(`${key}:value`);
      out[key] = clean;
    } else {
      out[key] = value;
    }
  }
  return { props: out, removed };
}
