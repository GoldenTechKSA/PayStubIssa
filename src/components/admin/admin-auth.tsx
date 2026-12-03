import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { adminApi, setUnauthorizedHandler } from './admin-api';
import { setOptedOut } from '../../utils/telemetry-optout';

type Status = 'loading' | 'signedOut' | 'signedIn' | 'unavailable';

interface AdminAuth {
  status: Status;
  env?: string;
  tz?: string;
  login(password: string, code: string): Promise<void>;
  logout(): Promise<void>;
  /** Set when the last sign-out request failed (the session is still live). */
  logoutError: string;
  onUnauthorized(): void;
}

const Ctx = createContext<AdminAuth | null>(null);

export function AdminAuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [info, setInfo] = useState<{ env?: string; tz?: string }>({});

  const apply = useCallback((s: Awaited<ReturnType<typeof adminApi.session>>) => {
    if (s) {
      setInfo({ env: s.env, tz: s.tz });
      setStatus('signedIn');
    } else {
      setStatus('signedOut');
    }
  }, []);

  useEffect(() => {
    let alive = true;
    adminApi.session().then(
      s => { if (alive) apply(s); },
      () => { if (alive) setStatus('unavailable'); },
    );
    return () => { alive = false; };
  }, [apply]);

  const onUnauthorized = useCallback(() => setStatus('signedOut'), []);
  useEffect(() => {
    setUnauthorizedHandler(onUnauthorized);
    return () => setUnauthorizedHandler(null);
  }, [onUnauthorized]);

  const login = useCallback(async (password: string, code: string) => {
    await adminApi.login(password, code);
    setOptedOut(true); // the operator's browser stays out of the site's analytics from now on
    apply(await adminApi.session());
  }, [apply]);

  const [logoutError, setLogoutError] = useState('');
  const logout = useCallback(async () => {
    setLogoutError('');
    try {
      await adminApi.logout();
      setStatus('signedOut');
    } catch {
      setLogoutError('Sign-out failed. Try again.');
    }
  }, []);

  const value = useMemo(
    () => ({ status, ...info, login, logout, logoutError, onUnauthorized }),
    [status, info, login, logout, logoutError, onUnauthorized],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAdminAuth(): AdminAuth {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAdminAuth must be used inside <AdminAuthProvider>');
  return v;
}
