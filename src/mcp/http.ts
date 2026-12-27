#!/usr/bin/env node

import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { Readable } from "node:stream";

import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";

import { isMainModule } from "../runtime/entrypoint.js";
import { relaunchWithEnvProxy, shouldRelaunchWithEnvProxy } from "../runtime/env-proxy.js";
import { createSparkRayMcpFactory, type SparkRayMcpFactoryOptions } from "./server.js";

const MAX_MCP_BODY_BYTES = 2 * 1_024 * 1_024;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 66_000;

export interface SparkRayMcpHttpOptions extends Omit<SparkRayMcpFactoryOptions, "client"> {
  host?: string;
  port?: number;
  token?: string;
  /**
   * Enable multi-tenant remote Streamable HTTP mode for a self-hosted deployment.
   * In remote mode, callers authenticate per request with `Authorization: Bearer <SPARKRAY_API_KEY>`,
   * request-state tokens are isolated per caller key, and local server file uploads are disabled.
   */
  remoteMode?: boolean;
}

export interface SparkRayMcpHttpHandle {
  server: Server;
  url: string;
  /** Immediately mark /healthz as draining (503) before graceful server shutdown. */
  beginDrain: () => void;
  close: () => Promise<void>;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function extractBearerToken(header: string | undefined): string | undefined {
  if (!header?.startsWith("Bearer ")) return undefined;
  const value = header.slice("Bearer ".length).trim();
  return value.length > 0 ? value : undefined;
}

function authorized(header: string | undefined, token: string): boolean {
  const raw = extractBearerToken(header);
  if (!raw) return false;
  const provided = Buffer.from(raw, "utf8");
  const expected = Buffer.from(token, "utf8");
  if (provided.byteLength !== expected.byteLength) {
    const padded = Buffer.alloc(expected.byteLength);
    provided.copy(padded, 0, 0, expected.byteLength);
    timingSafeEqual(expected, padded);
    return false;
  }
  return timingSafeEqual(expected, provided);
}

function parsePort(value: string | undefined, fallback: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new TypeError("SPARKRAY_MCP_PORT must be an integer between 0 and 65535");
  }
  return parsed;
}

/**
 * Resolve upstream API and service probe URLs cleanly.
 * Supports passing an origin without `/api/v1` (such as `http://sparkray-api.internal:8080`
 * on Fly.io private networking) as well as a full `.../api/v1` URL.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function resolveUpstreamUrls(
  rawApiBaseUrl: string | undefined,
  rawServiceBaseUrl: string | undefined,
): { apiBaseUrl?: string; serviceBaseUrl?: string } {
  const result: { apiBaseUrl?: string; serviceBaseUrl?: string } = {};
  if (rawApiBaseUrl && rawApiBaseUrl.trim() !== "") {
    const trimmed = stripTrailingSlashes(rawApiBaseUrl.trim());
    const parsed = new URL(trimmed);
    const hasPath = parsed.pathname !== "" && parsed.pathname !== "/";
    result.apiBaseUrl = hasPath ? trimmed : `${trimmed}/api/v1`;
    if (!rawServiceBaseUrl || rawServiceBaseUrl.trim() === "") {
      result.serviceBaseUrl = parsed.origin;
    }
  }
  if (rawServiceBaseUrl && rawServiceBaseUrl.trim() !== "") {
    result.serviceBaseUrl = stripTrailingSlashes(rawServiceBaseUrl.trim());
  }
  return result;
}

class RequestBodyTooLargeError extends Error {}

async function readBoundedBody(request: IncomingMessage): Promise<Buffer> {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
    total += chunk.byteLength;
    if (total > MAX_MCP_BODY_BYTES) throw new RequestBodyTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function callerPrincipal(apiKey: string): string {
  const derived = Buffer.from(
    hkdfSync("sha256", apiKey, Buffer.alloc(0), "sparkray.mcp.principal", 16),
  ).toString("hex");
  return `remote:${derived}`;
}

export async function startHttpServer(
  options: SparkRayMcpHttpOptions = {},
): Promise<SparkRayMcpHttpHandle> {
  const remoteMode =
    options.remoteMode ??
    (process.env.SPARKRAY_MCP_REMOTE_MODE === "1" ||
      process.env.SPARKRAY_MCP_REMOTE_MODE === "true");

  const host = options.host ?? process.env.SPARKRAY_MCP_HOST ?? (remoteMode ? "0.0.0.0" : "127.0.0.1");
  if (!remoteMode && !isLoopbackHost(host)) {
    throw new Error(
      "remote MCP HTTP is disabled: set SPARKRAY_MCP_REMOTE_MODE=1 (or remoteMode: true) for multi-tenant remote Streamable HTTP",
    );
  }

  const port =
    options.port ??
    parsePort(
      remoteMode ? (process.env.PORT ?? process.env.SPARKRAY_MCP_PORT) : process.env.SPARKRAY_MCP_PORT,
      remoteMode ? "8080" : "8765",
    );

  const upstreamUrls = resolveUpstreamUrls(
    options.clientOptions?.apiBaseUrl ?? process.env.SPARKRAY_API_BASE_URL,
    options.clientOptions?.serviceBaseUrl ?? process.env.SPARKRAY_SERVICE_BASE_URL,
  );

  // Local mode: single shared loopback token and single server factory.
  let localToken: string | undefined;
  let localHandler: ReturnType<typeof createMcpHandler> | undefined;
  let localNodeHandler: ReturnType<typeof toNodeHandler> | undefined;
  let validateHost: ReturnType<typeof localhostHostValidation> | undefined;
  let validateOrigin: ReturnType<typeof localhostOriginValidation> | undefined;

  // Remote mode: per-request caller API key authentication with isolated state binding.
  const remoteStateSecret =
    options.stateSecret ?? process.env.SPARKRAY_MCP_STATE_SECRET ?? randomBytes(32);

  if (!remoteMode) {
    localToken = options.token ?? process.env.SPARKRAY_MCP_HTTP_TOKEN;
    if (!localToken || Buffer.byteLength(localToken, "utf8") < 32) {
      throw new Error(
        "SPARKRAY_MCP_HTTP_TOKEN must contain at least 32 bytes of random secret material",
      );
    }
    const apiKey = options.clientOptions?.apiKey ?? process.env.SPARKRAY_API_KEY;
    if (apiKey && localToken === apiKey) {
      throw new Error("SPARKRAY_MCP_HTTP_TOKEN must be separate from SPARKRAY_API_KEY");
    }

    const factory = createSparkRayMcpFactory({
      ...options,
      clientOptions: {
        ...options.clientOptions,
        ...upstreamUrls,
      },
      stateSecret: options.stateSecret ?? localToken,
      principalBinding: options.principalBinding ?? "local-http-token",
    });
    localHandler = createMcpHandler(factory, {
      legacy: "stateless",
      responseMode: "auto",
      maxSubscriptions: 128,
      onerror: options.onError ?? ((error) => console.error(error.message)),
    });
    localNodeHandler = toNodeHandler(localHandler);
    validateHost = localhostHostValidation();
    validateOrigin = localhostOriginValidation();
  }

  let draining = false;

  const server = createServer({
    requestTimeout: 120_000,
    headersTimeout: DEFAULT_HEADERS_TIMEOUT_MS,
    keepAliveTimeout: DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  });

  server.on("request", (request, response) => {
    void (async () => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (pathname === "/healthz" && request.method === "GET") {
        if (draining) {
          response.writeHead(503, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          response.end(
            JSON.stringify({
              ok: false,
              draining: true,
              service: "sparkray-mcp",
              mode: remoteMode ? "remote" : "local",
            }),
          );
          return;
        }
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        response.end(
          JSON.stringify({
            ok: true,
            service: "sparkray-mcp",
            mode: remoteMode ? "remote" : "local",
          }),
        );
        return;
      }
      if (remoteMode && pathname === "/" && request.method === "GET") {
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=60",
        });
        response.end(
          JSON.stringify({
            service: "sparkray-mcp",
            transport: "streamable-http",
            endpoint: "/mcp",
            docs: "https://sparkray.ai/docs/mcp",
            status: "https://status.sparkray.ai",
          }),
        );
        return;
      }
      if (pathname !== "/mcp") {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end('{"error":"not found"}');
        return;
      }

      if (!remoteMode) {
        if (!validateHost!(request, response) || !validateOrigin!(request, response)) return;
        if (!authorized(request.headers.authorization, localToken!)) {
          response.writeHead(401, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "WWW-Authenticate": 'Bearer realm="sparkray-mcp"',
          });
          response.end('{"error":"unauthorized"}');
          return;
        }
      }

      let remoteApiKey: string | undefined;
      if (remoteMode) {
        remoteApiKey = extractBearerToken(request.headers.authorization);
        if (!remoteApiKey) {
          response.writeHead(401, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "WWW-Authenticate": 'Bearer realm="sparkray-mcp"',
          });
          response.end(
            '{"error":"unauthorized","message":"Provide your SparkRay API key as Authorization: Bearer sk-sr-..."}',
          );
          return;
        }
      }

      const declaredLength = Number(request.headers["content-length"] ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_BODY_BYTES) {
        response.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
        response.end('{"error":"request body too large"}');
        return;
      }

      try {
        const body = await readBoundedBody(request);
        const bufferedRequest = {
          headers: request.headers,
          ...(request.method === undefined ? {} : { method: request.method }),
          ...(request.url === undefined ? {} : { url: request.url }),
          [Symbol.asyncIterator]: () =>
            Readable.from(body.byteLength > 0 ? [body] : [])[Symbol.asyncIterator](),
        };

        if (!remoteMode) {
          await localNodeHandler!(bufferedRequest, response);
          return;
        }

        const perRequestFactory = createSparkRayMcpFactory({
          ...options,
          clientOptions: {
            ...options.clientOptions,
            ...upstreamUrls,
            apiKey: remoteApiKey,
          },
          stateSecret: remoteStateSecret,
          principalBinding: callerPrincipal(remoteApiKey!),
          allowLocalFiles: false,
        });
        const perRequestHandler = createMcpHandler(perRequestFactory, {
          legacy: "stateless",
          responseMode: "auto",
          maxSubscriptions: 32,
          onerror: options.onError ?? ((error) => console.error(error.message)),
        });
        try {
          await toNodeHandler(perRequestHandler)(bufferedRequest, response);
        } finally {
          await perRequestHandler.close();
        }
      } catch (error) {
        if (!(error instanceof RequestBodyTooLargeError)) throw error;
        request.resume();
        if (!response.headersSent) {
          response.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
        }
        if (!response.writableEnded) response.end('{"error":"request body too large"}');
      }
    })().catch((error: unknown) => {
      (options.onError ?? console.error)(
        error instanceof Error ? error : new Error("MCP HTTP request failed"),
      );
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" });
      if (!response.writableEnded) response.end('{"error":"internal error"}');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("MCP HTTP server did not bind a TCP port");
  const displayHost = host === "::1" ? "[::1]" : host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    server,
    url: `http://${displayHost}:${address.port}/mcp`,
    beginDrain: () => {
      draining = true;
    },
    close: async () => {
      draining = true;
      if (localHandler) await localHandler.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections?.();
      });
    },
  };
}

if (isMainModule(import.meta.url)) {
  // Honor HTTPS_PROXY the way curl in the same shell does; Node.js fetch alone would not.
  if (shouldRelaunchWithEnvProxy()) await relaunchWithEnvProxy();
  const handle = await startHttpServer();
  console.error(`SparkRay MCP HTTP listening at ${handle.url}`);
  const close = (): void => {
    handle.beginDrain();
    void handle.close().catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : "failed to close MCP HTTP server");
    });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
