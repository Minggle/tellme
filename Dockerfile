FROM node:22-alpine

ENV NODE_ENV=production \
    TELLME_DATA_DIR=/data \
    TELLME_HOST=0.0.0.0 \
    TELLME_PORT=3789 \
    TELLME_DISABLE_WATCHERS=true \
    TELLME_NATIVE_NOTIFY=false \
    TELLME_ALLOW_LOOPBACK_NO_TOKEN=false

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /data && chown -R node:node /app /data

USER node

EXPOSE 3789

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.TELLME_PORT || 3789) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.mjs"]
