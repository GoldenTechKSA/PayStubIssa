import { describe, it, expect } from '@jest/globals';
import { visitOrigin } from '../utils/visit-origin';

const base = { referrer: '', href: 'https://paystubissa.com/', ownHost: 'paystubissa.com' };

describe('visitOrigin', () => {
  it('keeps the host of an outside referrer, lower-cased', () => {
    expect(visitOrigin({ ...base, referrer: 'https://www.Google.com/search?q=x' }).referrerHost).toBe('www.google.com');
  });

  it('omits an empty, own-site, unparseable or overlong referrer', () => {
    expect(visitOrigin(base).referrerHost).toBeUndefined();
    expect(visitOrigin({ ...base, referrer: 'https://paystubissa.com/offers' }).referrerHost).toBeUndefined();
    expect(visitOrigin({ ...base, referrer: 'https://www.paystubissa.com/' }).referrerHost).toBeUndefined();
    expect(visitOrigin({ ...base, referrer: 'not a url' }).referrerHost).toBeUndefined();
    expect(visitOrigin({ ...base, referrer: `https://${'a'.repeat(101)}.com/` }).referrerHost).toBeUndefined();
  });

  it('keeps well-formed utm values and drops the others one by one', () => {
    const ok = visitOrigin({ ...base, href: 'https://paystubissa.com/?utm_source=reddit&utm_medium=social&utm_campaign=dec-2026' });
    expect(ok).toMatchObject({ utmSource: 'reddit', utmMedium: 'social', utmCampaign: 'dec-2026' });
    const bad = visitOrigin({
      ...base,
      href: `https://paystubissa.com/?utm_source=${encodeURIComponent('<script>')}&utm_medium=social&utm_campaign=${'x'.repeat(65)}`,
    });
    expect(bad.utmSource).toBeUndefined();
    expect(bad.utmCampaign).toBeUndefined();
    expect(bad.utmMedium).toBe('social');
  });

  it('reads utm names case-sensitively and takes the first of a repeated one', () => {
    const o = visitOrigin({ ...base, href: 'https://paystubissa.com/?UTM_SOURCE=no&utm_source=first&utm_source=second' });
    expect(o.utmSource).toBe('first');
    expect(visitOrigin({ ...base, href: 'https://paystubissa.com/?UTM_SOURCE=no' }).utmSource).toBeUndefined();
  });

  it('landingPath is the pathname only, cut at 200 characters', () => {
    expect(visitOrigin({ ...base, href: 'https://paystubissa.com/offers?stubs=5#x' }).landingPath).toBe('/offers');
    expect(visitOrigin({ ...base, href: `https://paystubissa.com/${'a'.repeat(300)}` }).landingPath).toHaveLength(200);
  });

  it('flags automation only when webdriver is true', () => {
    expect(visitOrigin({ ...base, webdriver: true }).automated).toBe(true);
    expect('automated' in visitOrigin({ ...base, webdriver: false })).toBe(false);
    expect('automated' in visitOrigin(base)).toBe(false);
  });

  it('never throws: bad input gives just a landing path of /', () => {
    expect(visitOrigin({ referrer: '', href: 'nonsense', ownHost: 'x' })).toEqual({ landingPath: '/' });
    expect(visitOrigin(undefined as any)).toEqual({ landingPath: '/' });
  });
});
