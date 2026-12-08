// Parent-only standalone invocation: no global setup, PostgreSQL, server or network required.
// The ordinary backend config may also discover the pure test alongside the integration suites.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/db-tls-options.test.ts'],
    globalSetup: [],
    fileParallelism: false,
    testTimeout: 10_000,
  },
});
