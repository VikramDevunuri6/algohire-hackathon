# Builds the web app and serves it with the routing gateway.
FROM node:22-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
COPY stubs ./stubs
COPY scripts ./scripts
COPY tests/package.json ./tests/package.json
COPY web ./web
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --filter "{./web}..."
RUN pnpm --filter ./web build

FROM nginx:1.27-alpine
COPY infra/gateway/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 8080
