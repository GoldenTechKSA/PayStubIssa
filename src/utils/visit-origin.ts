/**
 * Where a visit came from, reduced to what is safe to record: the referrer's host, three
 * campaign tags in a strict character set, and the landing path. Pure: the caller reads
 * `document.referrer`, the URL and `navigator.webdriver`. Never throws.
 */
export interface VisitOrigin {
  referrerHost?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  landingPath: string;
  automated?: true;
}

const UTM_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_HOST = 100;
const MAX_PATH = 200;

const bare = (host: string) => host.toLowerCase().replace(/^www\./, '');

export function visitOrigin(input: { referrer: string; href: string; ownHost: string; webdriver?: boolean }): VisitOrigin {
  try {
    const url = new URL(input.href);
    const out: VisitOrigin = { landingPath: url.pathname.slice(0, MAX_PATH) || '/' };

    try {
      if (input.referrer) {
        const host = new URL(input.referrer).hostname.toLowerCase();
        if (host && host.length <= MAX_HOST && bare(host) !== bare(input.ownHost)) out.referrerHost = host;
      }
    } catch {
      /* an unparseable referrer is simply left out */
    }

    const utm = (name: string) => {
      const v = url.searchParams.get(name);
      return v !== null && UTM_RE.test(v) ? v : undefined;
    };
    const source = utm('utm_source');
    const medium = utm('utm_medium');
    const campaign = utm('utm_campaign');
    if (source) out.utmSource = source;
    if (medium) out.utmMedium = medium;
    if (campaign) out.utmCampaign = campaign;

    if (input.webdriver === true) out.automated = true;
    return out;
  } catch {
    return { landingPath: '/' };
  }
}
