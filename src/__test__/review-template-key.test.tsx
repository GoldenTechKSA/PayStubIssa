import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import React from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithApp } from './test-utils';
import ReviewStep from '../components/wizard/steps/ReviewStep';
import { paymentsApi, PaymentsApiError, type Cart, type Quote } from '../services/payments-api';
import { initialState } from '../assets/data/initial-state';
import { telemetry } from '../services/telemetry-service';

const seen: any[] = [];
jest.mock('../components/common/paypal-payment', () => ({
  __esModule: true,
  default: (props: any) => { seen.push(props.meta); return null; },
}));

function fakeQuote(cart: Cart): Quote {
  const qty = cart.items.reduce((n, i) => n + i.qty, 0);
  return { currency: 'USD', lines: [], discounts: [], subtotalCents: 100 * qty, discountCents: 0, totalCents: 100 * qty };
}

describe('Review step order meta', () => {
  let quote: ReturnType<typeof jest.spyOn>;
  let getConfig: ReturnType<typeof jest.spyOn>;
  let emit: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    seen.length = 0;
    quote = jest.spyOn(paymentsApi, 'quote').mockImplementation(async (cart: Cart) => fakeQuote(cart));
    getConfig = jest.spyOn(paymentsApi, 'getConfig').mockImplementation(async () => { throw new PaymentsApiError('offline', 'NETWORK', 0); });
    emit = jest.spyOn(telemetry, 'emit').mockImplementation(() => {});
    window.scrollTo = jest.fn() as any;
    (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    sessionStorage.clear();
  });
  afterEach(() => { quote.mockRestore(); getConfig.mockRestore(); emit.mockRestore(); });

  it('sends the template name with the order', async () => {
    renderWithApp(<ReviewStep onBack={() => {}} onEdit={() => {}} />, {
      preloaded: { appSettings: { ...initialState.appSettings, configPath: '/configs/template-simple/paystub-config.xml', templateId: 0 } },
    });
    await userEvent.click(await screen.findByRole('checkbox', { name: /terms of use/i }));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1].templateKey).toBe('template-simple');
  });
});
