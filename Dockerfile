# syntax=docker/dockerfile:1
#
# Production image for the hosted SparkRay MCP server (`sparkray-mcp-hosted`, https://mcp.sparkray.ai/mcp).
# Listening port: SPARKRAY_MCP_HOSTED_PORT (falls back to PORT, default 8080).

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN --mount=type=bind,target=/ctx \
    if [ -f /ctx/vendor/sparkray-sdk.tgz ]; then \
      mkdir -p vendor && cp /ctx/vendor/sparkray-sdk.tgz vendor/sparkray-sdk.tgz && \
      node -e 'const fs=require("fs"),p=JSON.parse(fs.readFileSync("package.json","utf8"));p.dependencies["@sparkray/sdk"]="file:./vendor/sparkray-sdk.tgz";fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")'; \
    fi \
  && npm install --no-audit --no-fund \
  && npm run build \
  && test -f dist/src/mcp/hosted.js \
  && chmod 0755 dist/src/mcp/hosted.js \
  && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app

LABEL org.opencontainers.image.title="SparkRay MCP" \
      org.opencontainers.image.description="Official MCP server for SparkRay: model catalog, free USD quotes, and guarded paid tasks over stdio or Streamable HTTP." \
      org.opencontainers.image.url="https://sparkray.ai" \
      org.opencontainers.image.documentation="https://sparkray.ai/docs" \
      org.opencontainers.image.source="https://github.com/sparkray-ai/sparkray-mcp" \
      org.opencontainers.image.vendor="SparkRay" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    PORT=8080 \
    SPARKRAY_MCP_HOSTED_HOST=0.0.0.0

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN ln -s /app/dist/src/mcp/hosted.js /usr/local/bin/sparkray-mcp-hosted

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["/bin/sh", "-c", "export SPARKRAY_MCP_HOSTED_PORT=\"${SPARKRAY_MCP_HOSTED_PORT:-${PORT:-8080}}\"; exec sparkray-mcp-hosted"]
