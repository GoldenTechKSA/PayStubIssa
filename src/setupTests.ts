import '@testing-library/jest-dom';

// jest 27's jsdom environment predates TextEncoder/TextDecoder on the global object;
// react-router 7 needs them at import time.
import { TextDecoder, TextEncoder } from 'util';

if (typeof (globalThis as any).TextEncoder === 'undefined') (globalThis as any).TextEncoder = TextEncoder;
if (typeof (globalThis as any).TextDecoder === 'undefined') (globalThis as any).TextDecoder = TextDecoder;

// The same jsdom environment has no structuredClone, which @mui/x-charts' gesture layer uses.
// A JSON round trip is enough for the plain option objects it clones.
if (typeof (globalThis as any).structuredClone === 'undefined') {
  (globalThis as any).structuredClone = (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
}

// A lazy route's first import (the admin pages pull in @mui/x-charts) can take longer than the
// default one second on a cold Jest transform cache.
import { configure } from '@testing-library/react';

configure({ asyncUtilTimeout: 5000 });
