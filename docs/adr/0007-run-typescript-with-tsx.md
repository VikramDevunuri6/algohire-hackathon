# ADR-0007: Run TypeScript with tsx in containers; typecheck separately

**Status:** accepted

**Context.** Hackathon time, a pnpm monorepo with a shared TypeScript package, and OpenTelemetry
auto-instrumentation that must load before application modules.

**Decision.** Containers run `node --import @opentelemetry/auto-instrumentations-node/register
--import tsx src/main.ts`. `tsc --noEmit` and ESLint run in CI/locally. There is one parameterized
Dockerfile, and each service image installs only its own dependency closure
(`pnpm install --filter "{./services/x}..."`).

**Consequences.** Simple builds and identical code paths in tests and containers. Cost: slightly
slower cold start and on-the-fly transpilation. Production would bundle each service with
esbuild (listed in next steps).
