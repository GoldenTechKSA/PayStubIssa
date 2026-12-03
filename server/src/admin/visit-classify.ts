// Classification of a visit: device, robot, and where it came from. Pure functions; no I/O.

export type Device = 'phone' | 'tablet' | 'desktop' | 'unknown';

/** Lower-case substrings; a user agent holding one is a robot's. */
export const BOT_UA_PATTERNS: readonly string[] = ['bot', 'crawl', 'spider', 'headless', 'lighthouse', 'pingdom', 'uptime', 'monitor'];

/** Lower-case substrings removed from the lower-cased user agent before the patterns are tested (the phone maker Cubot holds "bot"). */
export const BOT_UA_EXCEPTIONS: readonly string[] = ['cubot'];

export function isBotUa(userAgent: string | null | undefined): boolean {
  if (!userAgent) return false;
  let ua = userAgent.toLowerCase();
  for (const x of BOT_UA_EXCEPTIONS) ua = ua.split(x).join('');
  return BOT_UA_PATTERNS.some(p => ua.includes(p));
}

export function deviceOf(userAgent: string | null | undefined): Device {
  if (!userAgent) return 'unknown';
  const ua = userAgent.toLowerCase();
  if (ua.includes('ipad') || ua.includes('tablet')) return 'tablet';
  if (ua.includes('android')) return ua.includes('mobile') ? 'phone' : 'tablet';
  if (ua.includes('iphone') || ua.includes('ipod') || ua.includes('mobile')) return 'phone';
  return 'desktop';
}

const SOURCE_RE = /^[a-z0-9:._-]{1,80}$/;
const HOST_RE = /^[a-z0-9.-]{1,100}$/;
const is = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

function familyOf(host: string): string | null {
  if (/(^|\.)google\.(co\.)?[a-z]{2,3}$/.test(host) || /(^|\.)google\.com(\.[a-z]{2})?$/.test(host)) return 'google';
  if (is(host, 'bing.com')) return 'bing';
  if (is(host, 'duckduckgo.com')) return 'duckduckgo';
  if (/(^|\.)yahoo\.(com|co\.[a-z]{2}|[a-z]{2,3})$/.test(host)) return 'yahoo';
  if (is(host, 'facebook.com') || is(host, 'fb.com')) return 'facebook';
  if (is(host, 'instagram.com')) return 'instagram';
  if (is(host, 'reddit.com')) return 'reddit';
  if (host === 't.co' || is(host, 'x.com') || is(host, 'twitter.com')) return 'x';
  if (is(host, 'tiktok.com')) return 'tiktok';
  return null;
}

/** 'campaign:<utm_source>' | a family name | 'direct' | the referrer host without www. | 'other'. Always lower-case. */
export function sourceOf(v: { referrerHost?: string | null; utmSource?: string | null }): string {
  if (v.utmSource) {
    const s = `campaign:${v.utmSource.toLowerCase()}`;
    return SOURCE_RE.test(s) ? s : 'other';
  }
  if (!v.referrerHost) return 'direct';
  const host = v.referrerHost.toLowerCase().replace(/^www\./, '');
  if (!HOST_RE.test(host)) return 'other';
  const family = familyOf(host);
  if (family) return family;
  return SOURCE_RE.test(host) ? host : 'other';
}

const LABELS: Record<string, string> = {
  google: 'Google search',
  bing: 'Bing search',
  duckduckgo: 'DuckDuckGo search',
  yahoo: 'Yahoo search',
  facebook: 'Facebook',
  instagram: 'Instagram',
  reddit: 'Reddit',
  x: 'X (Twitter)',
  tiktok: 'TikTok',
  direct: 'Direct / typed in',
  unknown: 'Unknown',
  other: 'Other',
};

export function sourceLabel(source: string): string {
  if (source.startsWith('campaign:')) return `Campaign: ${source.slice('campaign:'.length)}`;
  return LABELS[source] ?? source;
}
