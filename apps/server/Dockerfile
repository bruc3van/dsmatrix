# DSMatrix management server. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t dsmatrix-server .
#
# Stage 1 compiles the TypeScript management console into flat static assets
# under apps/console/dist. Stage 2 runs the server directly on Node 24 with
# production dependencies only.
FROM node:24-alpine AS builder
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/security-policy/package.json packages/security-policy/package.json
COPY packages/runtime-reconciler/package.json packages/runtime-reconciler/package.json
COPY packages/knowledge-plugin/package.json packages/knowledge-plugin/package.json
COPY packages/enterprise-host-plugin/package.json packages/enterprise-host-plugin/package.json
COPY packages/orchestrator/package.json packages/orchestrator/package.json
COPY packages/runner/package.json packages/runner/package.json
COPY packages/browser-pool/package.json packages/browser-pool/package.json
COPY packages/im-adapters/package.json packages/im-adapters/package.json
COPY packages/im-gateway/package.json packages/im-gateway/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/console/package.json apps/console/package.json
RUN pnpm install --frozen-lockfile --filter "@dsmatrix/console..."
COPY packages/protocol packages/protocol
COPY packages/security-policy packages/security-policy
COPY apps/console apps/console
COPY scripts/build-console.mjs scripts/build-console.mjs
RUN node scripts/build-console.mjs

FROM node:24-alpine
LABEL org.opencontainers.image.title="DSMatrix Management Server" \
  org.opencontainers.image.description="Open-source self-hosted management server and console for DeepSeek Harness (dsh): SSO, LLM & MCP proxies, unified quotas, scene-pack distribution, hosted updates, and tamper-evident audit." \
  org.opencontainers.image.source="https://github.com/bruc3van/dsmatrix" \
  org.opencontainers.image.licenses="LicenseRef-DSMatrix-Open-Source-License"
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/security-policy/package.json packages/security-policy/package.json
COPY packages/runtime-reconciler/package.json packages/runtime-reconciler/package.json
COPY packages/knowledge-plugin/package.json packages/knowledge-plugin/package.json
COPY packages/enterprise-host-plugin/package.json packages/enterprise-host-plugin/package.json
COPY packages/orchestrator/package.json packages/orchestrator/package.json
COPY packages/runner/package.json packages/runner/package.json
COPY packages/browser-pool/package.json packages/browser-pool/package.json
COPY packages/im-adapters/package.json packages/im-adapters/package.json
COPY packages/im-gateway/package.json packages/im-gateway/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/console/package.json apps/console/package.json
RUN pnpm install --frozen-lockfile --prod --no-optional --filter "@dsmatrix/server..." \
  && addgroup -S -g 10001 dsmatrix && adduser -S -u 10001 -G dsmatrix dsmatrix && mkdir -p /data && chown 10001:10001 /data
COPY LICENSE NOTICE LICENSE.zh.md ./
COPY packages/protocol packages/protocol
COPY packages/security-policy packages/security-policy
COPY packages/orchestrator packages/orchestrator
COPY packages/browser-pool packages/browser-pool
COPY packages/im-adapters packages/im-adapters
COPY packages/im-gateway packages/im-gateway
COPY apps/server apps/server
COPY --from=builder /repo/apps/console/dist /repo/apps/console/dist
ENV NODE_ENV=production PORT=8080 DATABASE_URL=sqlite:/data/dsmatrix-server.sqlite \
  DSMATRIX_RUNTIME_PACKS_DIR=/data/runtime-packs \
  DSMATRIX_CLIENT_RELEASES_DIR=/data/client-releases \
  DSMATRIX_KNOWLEDGE_DIR=/data/knowledge-blobs \
  DSMATRIX_ARTIFACTS_DIR=/data/artifact-blobs
USER 10001:10001
WORKDIR /repo/apps/server
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/healthz" >/dev/null || exit 1
CMD ["node", "src/main.ts"]
