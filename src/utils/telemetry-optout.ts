/**
 * The one admin-related thing the browser remembers: this browser belongs to the site's
 * operator, so the site's own analytics stay silent in it. (The admin session itself lives
 * only in an HttpOnly cookie.)
 */
export const OPTOUT_KEY = 'paystubissa.telemetry.optout';

export function isOptedOut(): boolean {
  try {
    return window.localStorage.getItem(OPTOUT_KEY) === '1';
  } catch {
    return false;
  }
}

export function setOptedOut(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(OPTOUT_KEY, '1');
    else window.localStorage.removeItem(OPTOUT_KEY);
  } catch {
    /* storage unavailable: nothing to remember */
  }
}
