# One parameterized build; each service gets its own image with only its own dependencies:
#   docker build --build-arg SERVICE=services/intake -t skillpass-intake .
FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /app

FROM base AS deps
ARG SERVICE
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
COPY stubs ./stubs
COPY scripts ./scripts
COPY tests/package.json ./tests/package.json
COPY web/package.json ./web/package.json
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "{./${SERVICE}}..."

FROM base AS runtime
ARG SERVICE
ENV NODE_ENV=production SERVICE_DIR=${SERVICE}
COPY --from=deps /app /app
WORKDIR /app/${SERVICE}
USER node
EXPOSE 3000
# OpenTelemetry auto-instrumentation (http, express, pg, ioredis) is loaded before the app.
CMD ["node", "--enable-source-maps", "--import", "@opentelemetry/auto-instrumentations-node/register", "--import", "tsx", "src/main.ts"]
