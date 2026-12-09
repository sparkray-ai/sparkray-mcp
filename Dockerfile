# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN npm install --no-audit --no-fund && npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    SPARKRAY_MCP_HOST=0.0.0.0 \
    SPARKRAY_MCP_PORT=8080 \
    SPARKRAY_MCP_REMOTE_MODE=1 \
    SPARKRAY_API_BASE_URL=http://sparkray-api.internal:8080 \
    SPARKRAY_SERVICE_BASE_URL=http://sparkray-api.internal:8080

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "dist/src/mcp/http.js"]
