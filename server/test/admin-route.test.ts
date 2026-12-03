import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { HttpError } from '../src/lib/errors';
import type { AdminDeps } from '../src/routes/admin';
import { makeAdmin, makeService, makeTelemetry, makeWebhooks, testConfig } from './helpers';

function boot(opts: { admin: boolean; overrides?: Partial<AdminDeps> }) {
  const { service, paypal, db } = makeService();
  const adm = makeAdmin(db, opts.overrides);
  const app = createApp({
    config: testConfig,
    orders: service,
    telemetry: makeTelemetry(db).telemetry,
    webhooks: makeWebhooks(db, paypal),
    admin: opts.admin ? adm.deps : null,
  });
  return { app, adm };
}

const signIn = (b: ReturnType<typeof boot>, headers: Record<string, string> = {}) =>
  request(b.app)
    .post('/api/admin/auth/login')
    .set(headers)
    .send({ password: b.adm.password, code: b.adm.codeNow() });

const cookieOf = (res: request.Response): string => (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];

describe('admin router', () => {
  it('is a 404 in the normal shape when admin is not configured', async () => {
    const b = boot({ admin: false });
    for (const res of [await request(b.app).get('/api/admin/auth/session'), await request(b.app).post('/api/admin/auth/login').send({})]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } });
    }
  });

  it('signs in with a cookie that is HttpOnly, Strict, scoped, and Secure only when asked', async () => {
    const plain = await signIn(boot({ admin: true }));
    expect(plain.status).toBe(204);
    const c = (plain.headers['set-cookie'] as unknown as string[])[0];
    expect(c).toMatch(/^psi_admin=/);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Strict');
    expect(c).toContain('Path=/api/admin');
    expect(c).toContain('Max-Age=43200');
    expect(c).not.toContain('Secure');

    const secure = await signIn(boot({ admin: true, overrides: { secureCookie: true } }));
    expect((secure.headers['set-cookie'] as unknown as string[])[0]).toContain('Secure');
  });

  it('reports the session with the cookie and 401 without', async () => {
    const b = boot({ admin: true });
    const login = await signIn(b);
    const ok = await request(b.app).get('/api/admin/auth/session').set('Cookie', cookieOf(login));
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ signedIn: true, env: 'sandbox', tz: 'America/Los_Angeles', idleMinutes: 30 });
    const no = await request(b.app).get('/api/admin/auth/session');
    expect(no.status).toBe(401);
    expect(no.body.error.code).toBe('ADMIN_SIGNED_OUT');
  });

  it('refuses a wrong password or code with 401 and rejects malformed bodies without calling the service', async () => {
    const b = boot({ admin: true });
    const spy = vi.spyOn(b.adm.deps.auth, 'login');
    const bad = await request(b.app).post('/api/admin/auth/login').send({ password: 'nope', code: '123456' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('ADMIN_SIGN_IN_FAILED');
    expect(spy).toHaveBeenCalledTimes(1);
    for (const body of [{}, { password: '', code: '123456' }, { password: 'x', code: '12345' }, { password: 'x', code: 'abcdef' }, { password: 'x'.repeat(201), code: '123456' }]) {
      const res = await request(b.app).post('/api/admin/auth/login').send(body);
      expect(res.status).toBe(400);
    }
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('rate-limits login to 10 a minute per IP, ahead of the service', async () => {
    const b = boot({ admin: true });
    const spy = vi.spyOn(b.adm.deps.auth, 'login').mockImplementation(() => {
      throw new HttpError(401, 'ADMIN_SIGN_IN_FAILED', 'Sign-in failed.');
    });
    for (let i = 0; i < 10; i++) {
      expect((await request(b.app).post('/api/admin/auth/login').send({ password: 'x', code: '123456' })).status).toBe(401);
    }
    const eleventh = await request(b.app).post('/api/admin/auth/login').send({ password: 'x', code: '123456' });
    expect(eleventh.status).toBe(429);
    expect(spy).toHaveBeenCalledTimes(10);
  });

  it('checks Origin on POST', async () => {
    const b = boot({ admin: true });
    const evil = await signIn(b, { Origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe('BAD_ORIGIN');
    expect((await signIn(b, { Origin: 'https://paystubissa.com' })).status).toBe(204);
  });

  it('signs out: the cookie is cleared and the session stops working', async () => {
    const b = boot({ admin: true });
    const cookie = cookieOf(await signIn(b));
    const out = await request(b.app).post('/api/admin/auth/logout').set('Cookie', cookie);
    expect(out.status).toBe(204);
    expect((out.headers['set-cookie'] as unknown as string[])[0]).toMatch(/psi_admin=;.*Path=\/api\/admin/);
    expect((await request(b.app).get('/api/admin/auth/session').set('Cookie', cookie)).status).toBe(401);
  });

  it('guards data paths: 401 signed out, 404 NOT_FOUND for unknown paths when signed in', async () => {
    const b = boot({ admin: true });
    expect((await request(b.app).get('/api/admin/anything')).status).toBe(401);
    const cookie = cookieOf(await signIn(b));
    const res = await request(b.app).get('/api/admin/anything').set('Cookie', cookie);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('turns a throwing data route into 500 ADMIN_ERROR and leaves the rest of the API alone', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const b = boot({
      admin: true,
      overrides: {
        extraRoutes: r => {
          r.get('/boom', () => {
            throw new Error('database is on fire');
          });
        },
      },
    });
    const cookie = cookieOf(await signIn(b));
    const res = await request(b.app).get('/api/admin/boom').set('Cookie', cookie);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('ADMIN_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('fire');
    expect((await request(b.app).get('/api/health')).status).toBe(200);
    expect((await request(b.app).get('/api/payments/config')).status).toBe(200);
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();
  });

  it('judges malformed and oversized bodies itself, with no-store, before the service', async () => {
    const b = boot({ admin: true });
    const spy = vi.spyOn(b.adm.deps.auth, 'login');
    const bad = await request(b.app).post('/api/admin/auth/login').set('Content-Type', 'application/json').send('{"password":');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('BAD_JSON');
    expect(bad.headers['cache-control']).toBe('no-store');
    const big = await request(b.app).post('/api/admin/auth/login').send({ password: 'x'.repeat(3000), code: '123456' });
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('BODY_TOO_LARGE');
    expect(big.headers['cache-control']).toBe('no-store');
    expect(spy).not.toHaveBeenCalled();

    const off = boot({ admin: false });
    const res = await request(off.app).post('/api/admin/auth/login').set('Content-Type', 'application/json').send('{"password":');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('reports on /api/health whether the admin area is really on', async () => {
    expect((await request(boot({ admin: true }).app).get('/api/health')).body.admin).toBe(true);
    const { service, paypal, db } = makeService();
    const app = createApp({
      config: { ...testConfig, adminConfigured: true },
      orders: service,
      telemetry: makeTelemetry(db).telemetry,
      webhooks: makeWebhooks(db, paypal),
      admin: null,
    });
    expect((await request(app).get('/api/health')).body.admin).toBe(false);
  });

  it('sends Cache-Control: no-store on every admin response', async () => {
    const b = boot({ admin: true });
    const cookie = cookieOf(await signIn(b));
    const responses = [
      await request(b.app).get('/api/admin/auth/session'),
      await request(b.app).get('/api/admin/auth/session').set('Cookie', cookie),
      await request(b.app).get('/api/admin/nope'),
      await request(b.app).get('/api/admin/nope').set('Cookie', cookie),
      await request(b.app).post('/api/admin/auth/login').send({}),
      await request(b.app).post('/api/admin/auth/logout').set('Cookie', cookie),
      await request(boot({ admin: false }).app).get('/api/admin/auth/session'),
    ];
    const forbidden = await signIn(b, { Origin: 'https://evil.example' });
    expect(forbidden.status).toBe(403);
    responses.push(forbidden);
    for (let i = 0; i < 60; i++) await request(b.app).get('/api/admin/auth/session');
    const limited = await request(b.app).get('/api/admin/auth/session');
    expect(limited.status).toBe(429);
    responses.push(limited);
    for (const r of responses) expect(r.headers['cache-control']).toBe('no-store');
  });
});
