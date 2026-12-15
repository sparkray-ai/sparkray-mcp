# syntax=docker/dockerfile:1
#
# Production image for the hosted SparkRay MCP server (`sparkray-mcp-hosted`, https://mcp.sparkray.ai/mcp).
# Listening port: SPARKRAY_MCP_HOSTED_PORT (falls back to PORT, default 8080).

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY vendor* ./vendor/

RUN if [ -f vendor/sparkray-sdk.tgz ]; then \
      node -e 'const fs=require("fs"),p=JSON.parse(fs.readFileSync("package.json","utf8"));p.dependencies["@sparkray/sdk"]="file:./vendor/sparkray-sdk.tgz";fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")'; \
    fi \
  && npm install --no-audit --no-fund \
  && npm run build \
  && test -f dist/src/mcp/hosted.js \
  && chmod 0755 dist/src/mcp/hosted.js \
  && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app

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
