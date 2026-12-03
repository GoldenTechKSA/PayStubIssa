import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Route tests hash with scrypt on every boot and run in parallel workers; the 5 s default was too tight under load.
    testTimeout: 20000,
  },
});
