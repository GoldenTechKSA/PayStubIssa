import '@testing-library/jest-dom';

// jest 27's jsdom environment predates TextEncoder/TextDecoder on the global object;
// react-router 7 needs them at import time.
import { TextDecoder, TextEncoder } from 'util';

if (typeof (globalThis as any).TextEncoder === 'undefined') (globalThis as any).TextEncoder = TextEncoder;
if (typeof (globalThis as any).TextDecoder === 'undefined') (globalThis as any).TextDecoder = TextDecoder;

// The same jsdom environment has no structuredClone, which @mui/x-charts' gesture layer uses.
// Defined only when missing; keeps undefined, Dates, Maps, Sets and nested plain data intact.
if (typeof (globalThis as any).structuredClone === 'undefined') {
  const clone = (v: any, seen = new Map()): any => {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    if (v instanceof Date) return new Date(v.getTime());
    if (v instanceof Map) { const m = new Map(); seen.set(v, m); v.forEach((x, k) => m.set(clone(k, seen), clone(x, seen))); return m; }
    if (v instanceof Set) { const st = new Set(); seen.set(v, st); v.forEach(x => st.add(clone(x, seen))); return st; }
    const out: any = Array.isArray(v) ? [] : {};
    seen.set(v, out);
    Object.keys(v).forEach(k => { out[k] = clone(v[k], seen); });
    return out;
  };
  (globalThis as any).structuredClone = (v: unknown) => clone(v);
}

// A lazy route's first import (the admin pages pull in @mui/x-charts) can take longer than the
// default one second on a cold Jest transform cache.
import { configure } from '@testing-library/react';

configure({ asyncUtilTimeout: 5000 });
