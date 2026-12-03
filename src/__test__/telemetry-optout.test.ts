import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { OPTOUT_KEY, isOptedOut, setOptedOut } from '../utils/telemetry-optout';
import { TelemetryService } from '../services/telemetry-service';
import { T } from '../telemetry/codes';
import { paymentsApi } from '../services/payments-api';

function service() {
  const svc = new TelemetryService({ fetch: jest.fn() as any, setInterval: (() => 1) as any, clearInterval: (() => {}) as any, echo: () => {} });
  svc.start({ enabled: true });
  return svc;
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.pushState({}, '', '/');
});

describe('telemetry opt-out', () => {
  it('is remembered in localStorage under one key', () => {
    expect(isOptedOut()).toBe(false);
    setOptedOut(true);
    expect(window.localStorage.getItem(OPTOUT_KEY)).toBe('1');
    expect(isOptedOut()).toBe(true);
    setOptedOut(false);
    expect(isOptedOut()).toBe(false);
  });

  it('emit queues one event normally, none on an admin path, none when opted out', () => {
    const svc = service();
    svc.emit(T.APP_LOADED);
    expect(svc.queueLength()).toBe(1);

    window.history.pushState({}, '', '/admin/sales');
    svc.emit(T.APP_LOADED);
    expect(svc.queueLength()).toBe(1);

    window.history.pushState({}, '', '/');
    setOptedOut(true);
    svc.emit(T.APP_LOADED);
    expect(svc.queueLength()).toBe(1);
  });

  it('payments requests carry no telemetry ids when opted out', async () => {
    const calls: RequestInit[] = [];
    (global as any).fetch = jest.fn(async (_u: string, init: RequestInit) => {
      calls.push(init);
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{}' };
    });
    await paymentsApi.getConfig();
    expect((calls[0].headers as any)['X-Telemetry-Session']).toBeDefined();
    setOptedOut(true);
    await paymentsApi.getConfig();
    expect((calls[1].headers as any)['X-Telemetry-Session']).toBeUndefined();
    expect((calls[1].headers as any)['X-Telemetry-Visitor']).toBeUndefined();
  });
});
