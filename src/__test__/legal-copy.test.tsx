import { describe, it, expect } from '@jest/globals';
import React from 'react';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import theme from '../theme/theme';
import { PriceProvider } from '../contexts/price-context';
import TermsOfUse from '../components/common/terms-of-use';
import FAQPage from '../components/common/faq-page';
import PrivacyPolicy from '../components/common/privacy-policy';
import { FINAL_ONCE_PAID, POLICIES_LAST_UPDATED, POLICIES_VERSION } from '../constants/business-info';

const textOf = (ui: React.ReactElement) => {
  const { container } = render(
    <ThemeProvider theme={theme}>
      <MemoryRouter>
        <PriceProvider stampedTiers={null} loadLive={() => new Promise(() => {})}>{ui}</PriceProvider>
      </MemoryRouter>
    </ThemeProvider>,
  );
  return (container.textContent ?? '').replace(/\s+/g, ' ');
};

describe('legal copy: a paid document is final, corrections come by code', () => {
  it('the Terms say a document is final once paid', () => {
    const t = textOf(<TermsOfUse />);
    expect(t).toMatch(/A document is final once paid/i);
    expect(t).toMatch(/the changed document is a new purchase/);
  });

  it('the Terms still promise a free corrected document and say how', () => {
    const t = textOf(<TermsOfUse />);
    expect(t).toMatch(/we will always give you a free corrected document/);
    expect(t).toMatch(/one-time correction code/);
    expect(t).not.toMatch(/Just tell us what was wrong/);
  });

  it('the FAQ no longer says to correct it and print again', () => {
    const t = textOf(<FAQPage />);
    expect(t).not.toMatch(/correct it and print again/);
    expect(t).toMatch(/we will send you a correction code so you can fix it and download it again free of charge/);
    expect(t).toMatch(/we will send you a one-time correction code/);
  });

  it('the FAQ repeats the final-once-paid sentence in the unlock answer', () => {
    expect(textOf(<FAQPage />)).toContain(FINAL_ONCE_PAID);
  });

  it('the FAQ says edits are free until you pay', () => {
    const t = textOf(<FAQPage />);
    expect(t).toMatch(/Edits are unlimited and free right up until you pay/);
    expect(t).toMatch(/Once you pay, the document is final\./);
    expect(t).not.toMatch(/right up until you download or print/);
  });

  it('the Privacy Policy describes the fingerprint and the paid copy in session storage', () => {
    const t = textOf(<PrivacyPolicy />);
    expect(t).toMatch(/one-way fingerprint of your document/);
    expect(t).toMatch(/cannot be turned back into its contents/);
    expect(t).toMatch(/which earlier order it corrects/);
    expect(t).toMatch(/and a copy of the paid document/);
    expect(t).toMatch(/cleared when the tab closes/);
  });

  it('the FAQ no longer contradicts a final stub', () => {
    const t = textOf(<FAQPage />);
    expect(t).not.toMatch(/nothing is "locked"/);
    expect(t).not.toMatch(/nothing for us to reopen/);
    expect(t).not.toMatch(/do our best to help/);
  });

  it('the Privacy Policy only offers self-correction before you pay', () => {
    const t = textOf(<PrivacyPolicy />);
    expect(t).not.toMatch(/at any time\./);
    expect(t).toMatch(/at any time before you pay\. After payment, a correction is made with a correction code/);
  });

  it('the Privacy Policy describes the traffic source and the permanent daily totals', () => {
    const t = textOf(<PrivacyPolicy />);
    expect(t).toMatch(/the website that referred you \(its domain name only\), any campaign tags in the link you followed, the first page you opened/);
    // The [1006] event's automated flag (navigator.webdriver) is named in both lists of what is collected.
    expect(t).toMatch(/first page you opened, whether you are on a phone, tablet or computer, whether your browser identifies itself as automated, and timestamps/);
    expect(t).toMatch(/the first page you opened, whether you are on a phone, tablet or computer, and whether your browser identifies itself as automated\./);
    expect(t).toMatch(/Before deletion they are reduced to daily totals for each referring website, campaign tag, page and device type \(for example, how many visits came from a search engine, or how many orders followed\) that contain no email address, visitor identifier or order identifier; we keep those totals\./);
    expect(t).not.toMatch(/cannot be traced/i);
    expect(t).not.toMatch(/contain no name/i);
    expect(t).not.toMatch(/daily totals[^.]*anonymous/i);
  });

  it('the Privacy Policy says the server measures its answer times as totals without an address or identifier', () => {
    const t = textOf(<PrivacyPolicy />);
    expect(t).toMatch(/your pay stub data is never sent to the server\. We also measure how long the server takes to answer each kind of request, as totals per minute and per hour that contain no address and no identifier\./);
  });

  it('the policy date and version moved together', () => {
    expect(POLICIES_LAST_UPDATED).toBe('December 3, 2026');
    expect(POLICIES_VERSION).toBe('2026-12-03.2');
  });
});
