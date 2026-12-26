# syntax=docker/dockerfile:1
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base

WORKDIR /app

# The runtime copy depends on this stage, so every image build runs the tests.
FROM base AS test
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src/ ./src/
COPY test/ ./test/
RUN npm test

FROM base AS production

COPY --from=test /app/package.json ./
COPY --from=test /app/node_modules/ ./node_modules/
COPY --from=test /app/src/ ./src/

RUN mkdir -p /app/data && chown node:node /app/data

USER node:node

STOPSIGNAL SIGTERM

EXPOSE 3005

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3005/health', { signal: AbortSignal.timeout(4000) }).then(async r => { const body = await r.json(); process.exit(r.ok && body.profiles?.length > 0 && body.profiles.every(p => p.initialized) ? 0 : 1); }).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
