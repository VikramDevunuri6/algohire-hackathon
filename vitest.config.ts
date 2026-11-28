import { defineConfig } from 'vitest/config';

// unit: pure logic, no infrastructure.
// integration: real PostgreSQL + NATS (+ Redis / S3) from `pnpm infra:up`; each test file gets
//              its own fresh databases and NATS namespace, so files run in parallel safely.
// e2e: drives the full docker compose stack over HTTP (and stops/starts containers).
export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: 'unit', include: ['services/*/test/unit/**/*.test.ts', 'packages/*/test/unit/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['services/*/test/integration/**/*.test.ts', 'packages/*/test/integration/**/*.test.ts', 'tests/integration/**/*.test.ts'],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      { extends: true, test: { name: 'e2e', include: ['tests/e2e/**/*.test.ts'], testTimeout: 180_000, hookTimeout: 180_000, fileParallelism: false } },
    ],
  },
});
