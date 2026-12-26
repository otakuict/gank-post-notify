# syntax=docker/dockerfile:1
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base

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
