# syntax=docker/dockerfile:1

FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/backend/package.json apps/backend/
COPY apps/extension/package.json apps/extension/
COPY apps/worker/package.json apps/worker/

RUN npm ci --workspace=@express-supports/shared --workspace=@express-supports/backend --workspace=@express-supports/extension

COPY packages/shared packages/shared
COPY apps/backend apps/backend
COPY apps/extension apps/extension

RUN npm run build

FROM node:24-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    SQLITE_PATH=/app/data/express-supports.db \
    XDG_CONFIG_HOME=/app/shopify-config

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/backend/package.json apps/backend/
COPY apps/extension/package.json apps/extension/
COPY apps/worker/package.json apps/worker/

RUN npm ci --omit=dev --workspace=@express-supports/shared --workspace=@express-supports/backend \
    && npm install -g @shopify/cli@latest \
    && npm cache clean --force \
    && mkdir -p /app/data /app/shopify-config

COPY --from=builder /app/packages/shared/dist packages/shared/dist
COPY --from=builder /app/apps/backend/dist apps/backend/dist
COPY --from=builder /app/apps/extension/dist apps/extension/dist
COPY .env /app/.env

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/backend/dist/index.js"]
