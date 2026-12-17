# Multi-arch production runtime (linux/amd64, linux/arm64).
# Build stage executes on the host platform; runtime stage runs as non-root UID 1000.
ARG NODE_BASE=docker.io/library/node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM --platform=$BUILDPLATFORM ${NODE_BASE} AS build
WORKDIR /workspace
RUN npm install --global pnpm@12.28.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY packages/rtc-core/package.json packages/rtc-core/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY prototype/package.json prototype/package.json
RUN pnpm install --frozen-lockfile

COPY packages/shared/ packages/shared/
COPY packages/rtc-core/ packages/rtc-core/
COPY apps/server/ apps/server/
COPY apps/web/ apps/web/
RUN pnpm --filter @pocketfamily/shared build \
 && pnpm --filter @pocketfamily/rtc-core build \
 && pnpm --filter @pocketfamily/server build \
 && pnpm --filter @pocketfamily/web build \
 && pnpm --filter @pocketfamily/server deploy --legacy --prod /prod/deployed \
 && mkdir -p /prod/app/data \
 && cp /prod/deployed/package.json /prod/app/ \
 && mv /prod/deployed/node_modules /prod/app/ \
 && cp -r /workspace/apps/server/dist /prod/app/dist \
 && cp -r /workspace/apps/web/dist /prod/app/public

FROM ${NODE_BASE} AS runtime
LABEL org.opencontainers.image.title="PocketFamily" \
      org.opencontainers.image.description="Self-hosted family audio/video call and live camera streaming server" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=build --chown=1000:1000 /prod/app/ /app/
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DB_PATH=/app/data/pocketfamily.sqlite \
    STATIC_WEB_DIR=/app/public
USER 1000:1000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (Number(process.env.PORT) || 3000) + '/api/health', {signal: AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/index.js"]
