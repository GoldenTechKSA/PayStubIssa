import { describe, expect, it } from 'vitest';
import { scrubProps, REDACTED } from '../src/telemetry/scrub';

describe('scrubProps', () => {
  it('drops keys that look like PII or wages', () => {
    const { props, removed } = scrubProps({ employeeName: 'Jane', hourlyRate: 20, ssn: '1', step: 2 });
    expect(props).toEqual({ step: 2 });
    expect(removed.sort()).toEqual(['employeeName', 'hourlyRate', 'ssn']);
  });

  it('keeps allow-listed keys even when they match a deny substring', () => {
    const { props, removed } = scrubProps({ templateId: 3, amountCents: 899, stubCount: 1, name: 'Pay period' });
    expect(props).toEqual({ templateId: 3, amountCents: 899, stubCount: 1, name: 'Pay period' });
    expect(removed).toEqual([]);
  });

  it('keeps the template key', () => {
    const { props, removed } = scrubProps({ templateKey: 'template-simple' });
    expect(props).toEqual({ templateKey: 'template-simple' });
    expect(removed).toEqual([]);
  });

  it('redacts SSN, EIN and long digit runs inside strings', () => {
    const { props, removed } = scrubProps({ message: 'ssn 123-45-6789 ein 12-3456789 card 4111111111111111' });
    expect(props?.message).toBe(`ssn ${REDACTED} ein ${REDACTED} card ${REDACTED}`);
    expect(removed).toEqual(['message:value']);
  });

  it('passes undefined through', () => {
    expect(scrubProps(undefined)).toEqual({ props: undefined, removed: [] });
  });

  it('keeps the placement of a "Bundle and Save" click (offers.bundle_clicked, [1005])', () => {
    for (const placement of ['hero', 'pricing_card']) {
      expect(scrubProps({ placement })).toEqual({ props: { placement }, removed: [] });
    }
  });

  it('keeps the six visit.started keys and ordinary values (www.google.com, /offers)', () => {
    const visit = {
      referrerHost: 'www.google.com', utmSource: 'reddit', utmMedium: 'social', utmCampaign: 'dec-2026',
      landingPath: '/offers', automated: true,
    };
    expect(scrubProps(visit)).toEqual({ props: visit, removed: [] });
  });

  it('still scrubs a visit value that carries an email address', () => {
    const { props, removed } = scrubProps({ landingPath: '/x/jane@example.com' });
    expect(props?.landingPath).not.toContain('@');
    expect(removed).toEqual(['landingPath:value']);
  });

  it('keeps a numeric campaign tag of [1006], and only there; still redacts an email-shaped tag', () => {
    expect(scrubProps({ utmCampaign: '21034567890', utmSource: '123456789', utmMedium: 'cpc' }, 1006)).toEqual({
      props: { utmCampaign: '21034567890', utmSource: '123456789', utmMedium: 'cpc' },
      removed: [],
    });
    expect(scrubProps({ utmCampaign: '21034567890' }, 1002).props).toEqual({ utmCampaign: REDACTED });
    expect(scrubProps({ utmCampaign: '21034567890' }).props).toEqual({ utmCampaign: REDACTED });
    expect(scrubProps({ utmSource: 'jane@example.com' }, 1006)).toEqual({ props: { utmSource: REDACTED }, removed: ['utmSource:value'] });
    // Outside the tag alphabet the full scrub applies.
    expect(scrubProps({ utmCampaign: 'id 123-45-6789' }, 1006).props).toEqual({ utmCampaign: `id ${REDACTED}` });
  });
});
