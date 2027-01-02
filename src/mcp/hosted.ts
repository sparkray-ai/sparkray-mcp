#!/usr/bin/env node

import { createHash, hkdfSync, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";

import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SparkRayClient } from "@sparkray/sdk";

import { MCP_VERSION } from "../generated/package-version.js";
import { isMainModule } from "../runtime/entrypoint.js";
import { relaunchWithEnvProxy, shouldRelaunchWithEnvProxy } from "../runtime/env-proxy.js";
import {
  authCacheKey,
  BoundedSingleflightCache,
  cancelResponseBody,
  ConsumedConfirmationRegistry,
  createCatalogReadCache,
  DEFAULT_AUTH_CACHE_MAX_ENTRIES,
  DEFAULT_MAX_RATE_LIMIT_BUCKETS,
  FixedWindowLimiter,
  parseAuthCacheTtlMs,
  parseAuthNegativeCacheTtlMs,
  parseCatalogCacheTtlMs,
} from "./cache.js";
import { resolveUpstreamUrls } from "./http.js";
import {
  createSparkRayMcpFactory,
  type HostedSpendConfirmationClient,
  type SparkRayMcpFactoryOptions,
} from "./server.js";

export {
  authCacheKey,
  BoundedSingleflightCache,
  FixedWindowLimiter,
  parseAuthCacheTtlMs,
  parseAuthNegativeCacheTtlMs,
  parseCatalogCacheTtlMs,
} from "./cache.js";

const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 66_000;
const DEFAULT_DRAIN_DELAY_MS = 2_000;
const MAX_DRAIN_DELAY_MS = 30_000;

const MAX_MCP_BODY_BYTES = 2 * 1_024 * 1_024;
const DEFAULT_CONNECTION_RATE_LIMIT_PER_MINUTE = 120;
const DEFAULT_UNAUTH_IP_RATE_LIMIT_PER_MINUTE = 60;
const INTROSPECT_TIMEOUT_MS = 10_000;
const INTERNAL_AUTH_HEADER = "X-SparkRay-MCP-Internal-Auth";
const ACT_AS_KEY_HEADER = "X-SparkRay-Act-As-Key";
const CONNECTION_HEADER = "X-SparkRay-MCP-Connection";
const ORIGIN_SECRET_HEADER = "X-Origin-Secret";
const HOSTED_USER_AGENT = `SparkRay-Devkit/${MCP_VERSION} (mcp; hosted)`;
const HOSTED_API_KEY_USER_AGENT = `SparkRay-Devkit/${MCP_VERSION} (mcp; hosted-api-key)`;
const HOSTED_INTERNAL_API_PLACEHOLDER_KEY = "sk-sr-hosted-mcp-internal-act-as";
const DIRECT_API_KEY_PREFIX = "sk-sr-";
const DEFAULT_RESOURCE_DOCUMENTATION = "https://sparkray.ai/docs/mcp";
const DEFAULT_ICON_URL = "https://sparkray.ai/icon.png";
const DEFAULT_KEEPALIVE_MS = 15_000;

export interface SparkRayMcpHostedOptions {
  host?: string;
  port?: number;
  /** Canonical public HTTPS URI of this MCP resource (e.g. https://mcp.sparkray.ai/mcp). */
  resourceUri?: string;
  /** Canonical issuer URL of the SparkRay OAuth 2.1 authorization server (e.g. https://api.sparkray.ai). */
  authServerIssuer?: string;
  /** SparkRay public API base URL (e.g. https://api.sparkray.ai or https://api.sparkray.ai/api/v1). */
  apiBaseUrl?: string;
  /** SparkRay service root URL for /internal/v1/mcp/* and /v1/models (defaults to origin of apiBaseUrl). */
  serviceBaseUrl?: string;
  /** Shared secret used exclusively for /internal/v1/mcp/* and act-as API calls (>= 32 bytes). */
  internalAuthSecret?: string;
  /** Independent secret used for HMAC-signed MCP request state and confirmation tokens (>= 32 bytes). */
  stateSecret?: string;
  /** Optional origin shared secret sent outbound on internal hops to Go API (X-Origin-Secret). */
  originSharedSecret?: string;
  /**
   * Optional shared secret verified on incoming Cloudflare-proxied requests (X-Origin-Secret).
   * When trustProxyHeaders is enabled, CF-Connecting-IP is only trusted if this secret and/or
   * trustedProxyCidrs verifies that the request genuinely arrived through Cloudflare origin pull.
   */
  incomingOriginSecret?: string;
  /** Optional previous incoming Cloudflare origin secret accepted during rotation. */
  incomingOriginSecretPrevious?: string;
  /**
   * Optional list of Cloudflare origin-pull CIDRs (IPv4/IPv6). When trustProxyHeaders is enabled,
   * CF-Connecting-IP is only trusted if the socket peer matches (and incomingOriginSecret matches
   * if configured). Never falls back to X-Forwarded-For.
   */
  trustedProxyCidrs?: string[];
  /** Fallback Layer-3 web confirmation threshold if introspect does not specify one (default "2"). */
  highCostConfirmThresholdUsd?: string;
  /** Max single-call wait seconds for sparkray_task_wait (default 200, hard cap 240). */
  maxWaitSeconds?: number;
  /**
   * Interval for `: keepalive` comment lines on streamed (SSE) responses, in milliseconds
   * (default 15000). Tool calls are streamed when the client accepts SSE so long waits keep bytes
   * flowing past upstream proxy idle timeouts. <=0 disables (tests only).
   */
  sseKeepAliveMs?: number;
  /**
   * Interval for MCP progress notifications during sparkray_task_wait when the client sent a
   * progressToken, in milliseconds (default 15000), on top of per-poll updates.
   */
  progressHeartbeatMs?: number;
  /** Whether to inline small image thumbnails in tool results (default false). */
  inlineImageThumbnails?: boolean;
  /** Fallback per-authenticated-connection requests per minute limit (default 120; <=0 disables in tests). */
  rateLimitPerMinute?: number;
  /** Per-IP requests per minute limit applied ONLY to unauthenticated / invalid-token requests (default 60; <=0 disables in tests). */
  unauthRateLimitPerMinute?: number;
  /**
   * Trust CF-Connecting-IP ONLY when behind verified Cloudflare origin pull (incomingOriginSecret
   * and/or trustedProxyCidrs). Default false (always uses socket peer address).
   */
  trustProxyHeaders?: boolean;
  /** Optional fetch implementation for internal calls and API requests (for tests). */
  internalFetch?: typeof fetch;
  /** Optional fetch implementation for optional thumbnail previews (for tests). */
  thumbnailFetch?: typeof fetch;
  /** Positive auth cache TTL in ms (clamped to 15-30s when positive; 0 disables in tests; default 20s). */
  authCacheTtlMs?: number;
  /** Negative auth cache TTL in ms for 401/403/inactive responses (clamped to <= 3s; default 3s). */
  authCacheNegativeTtlMs?: number;
  /** Maximum entries retained in the bounded auth LRU cache (default 10_000). */
  authCacheMaxEntries?: number;
  /** Catalog read cache TTL in ms for models_list / model_get (default 60s; 0 disables). */
  catalogCacheTtlMs?: number;
  /** Maximum buckets retained per FixedWindowLimiter (default 10_000). */
  rateLimitMaxEntries?: number;
  /** Optional clock for deterministic cache/limiter testing (default Date.now). */
  clock?: () => number;
  /** Optional error hook; must never receive raw OAuth tokens or API keys. */
  onError?: (error: Error) => void;
}

export interface SparkRayMcpHostedHandle {
  server: Server;
  url: string;
  resourceMetadataUrl: string;
  /** Immediately mark /healthz as draining (503) before graceful server shutdown. */
  beginDrain: () => void;
  close: () => Promise<void>;
}

interface IntrospectIdentity {
  active: boolean;
  inactiveReason?: string;
  userId?: string;
  workspaceId?: string;
  connectionId?: string;
  connectorKeyId?: string;
  clientId?: string;
  clientName?: string;
  scope?: string;
  scopes?: string[];
  capabilities?: string[];
  aud?: string;
  iss?: string;
  exp?: number;
  highCostConfirmThresholdUsd?: string;
  rateLimitPerMinute?: number;
}

class RequestBodyTooLargeError extends Error {}

type IntrospectResult =
  | { kind: "ok"; identity: IntrospectIdentity }
  | { kind: "disabled" }
  | { kind: "expired" }
  | { kind: "revoked" }
  | { kind: "unauthorized" }
  | { kind: "upstream_error" };

type DirectKeyVerifyResult = "ok" | "unauthorized" | "forbidden" | "upstream_error";

type AuthCacheValue =
  | { mode: "oauth"; result: IntrospectResult }
  | { mode: "api_key"; result: DirectKeyVerifyResult };

function parseDrainDelayMs(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_DRAIN_DELAY_MS;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DRAIN_DELAY_MS;
  return Math.min(MAX_DRAIN_DELAY_MS, Math.floor(parsed));
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/**
 * True for a JSON-RPC tools/call from a client that accepts event streams. Those are answered as
 * SSE so the keep-alive comments flow while a tool runs; the body was already read and size-checked.
 */
function streamsToolCall(body: Buffer, accept: string | undefined): boolean {
  if (!(accept ?? "").toLowerCase().includes("text/event-stream")) return false;
  try {
    const message = JSON.parse(body.toString("utf8")) as { method?: unknown } | null;
    return message !== null && typeof message === "object" && message.method === "tools/call";
  } catch {
    return false;
  }
}

function parsePort(value: string | undefined): number {
  const parsed = Number(value ?? "8080");
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new TypeError("SPARKRAY_MCP_HOSTED_PORT must be an integer between 0 and 65535");
  }
  return parsed;
}

function parseCanonicalUrl(raw: string | undefined, label: string, requireHttps: boolean): URL {
  const trimmed = raw?.trim();
  if (!trimmed) throw new Error(`${label} is required`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid absolute URL`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must not contain credentials, query parameters, or fragments`);
  }
  if (requireHttps && parsed.protocol !== "https:") {
    throw new Error(`${label} must use https in non-loopback deployments`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use http or https`);
  }
  return parsed;
}

function stripTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 1 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeResourceUri(parsed: URL): string {
  const pathname = stripTrailingSlash(parsed.pathname);
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

function buildResourceMetadataUrl(resource: URL): string {
  return `${resource.origin}/.well-known/oauth-protected-resource`;
}

interface ParsedCidr {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
}

interface CloudflareOriginPolicy {
  trustProxyHeaders: boolean;
  originSecrets: string[];
  trustedCidrs: ParsedCidr[];
}

function normalizeIpLiteral(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    const v4 = trimmed.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return trimmed;
}

function parseIpv4BigInt(ip: string): bigint | undefined {
  if (isIP(ip) !== 4) return undefined;
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0n;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIpv6BigInt(ip: string): bigint | undefined {
  if (isIP(ip) !== 6) return undefined;
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const [headStr, tailStr] = clean.split("::");
  if (clean.split("::").length > 2) return undefined;

  const parseGroups = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const v4 = parseIpv4BigInt(token);
        if (v4 === undefined) return undefined;
        groups.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        const parsed = Number.parseInt(token, 16);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) return undefined;
        groups.push(parsed);
      }
    }
    return groups;
  };

  const head = parseGroups(headStr ?? "");
  const tail = tailStr === undefined ? [] : parseGroups(tailStr);
  if (!head || !tail) return undefined;

  let full: number[];
  if (tailStr === undefined) {
    if (head.length !== 8) return undefined;
    full = head;
  } else {
    const missing = 8 - (head.length + tail.length);
    if (missing < 1) return undefined;
    full = [...head, ...Array.from({ length: missing }, () => 0), ...tail];
  }
  let value = 0n;
  for (const group of full) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function parseCidr(raw: string): ParsedCidr {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`Invalid CIDR in SPARKRAY_MCP_TRUSTED_PROXY_CIDRS: ${raw}`);
  }
  const ipStr = normalizeIpLiteral(trimmed.slice(0, slash));
  const prefix = Number(trimmed.slice(slash + 1));
  const family = isIP(ipStr);
  if (family === 4) {
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
      throw new Error(`Invalid IPv4 CIDR prefix in SPARKRAY_MCP_TRUSTED_PROXY_CIDRS: ${raw}`);
    }
    const addr = parseIpv4BigInt(ipStr);
    if (addr === undefined) {
      throw new Error(`Invalid IPv4 CIDR address in SPARKRAY_MCP_TRUSTED_PROXY_CIDRS: ${raw}`);
    }
    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix);
    return { family: 4, network: addr & mask, mask };
  }
  if (family === 6) {
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
      throw new Error(`Invalid IPv6 CIDR prefix in SPARKRAY_MCP_TRUSTED_PROXY_CIDRS: ${raw}`);
    }
    const addr = parseIpv6BigInt(ipStr);
    if (addr === undefined) {
      throw new Error(`Invalid IPv6 CIDR address in SPARKRAY_MCP_TRUSTED_PROXY_CIDRS: ${raw}`);
    }
    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
    return { family: 6, network: addr & mask, mask };
  }
  throw new Error(`Invalid CIDR in SPARKRAY_MCP_TRUSTED_PROXY_CIDRS: ${raw}`);
}

function ipMatchesAnyCidr(rawIp: string | undefined, cidrs: ParsedCidr[]): boolean {
  if (!rawIp || cidrs.length === 0) return false;
  const ipStr = normalizeIpLiteral(rawIp);
  const family = isIP(ipStr);
  if (family === 4) {
    const addr = parseIpv4BigInt(ipStr);
    if (addr === undefined) return false;
    return cidrs.some((cidr) => cidr.family === 4 && (addr & cidr.mask) === cidr.network);
  }
  if (family === 6) {
    const addr = parseIpv6BigInt(ipStr);
    if (addr === undefined) return false;
    return cidrs.some((cidr) => cidr.family === 6 && (addr & cidr.mask) === cidr.network);
  }
  return false;
}

function constantTimeMatchesAny(provided: string | undefined, expected: string[]): boolean {
  if (!provided || expected.length === 0) return false;
  const gotBuf = Buffer.from(provided, "utf8");
  let matched = false;
  for (const secret of expected) {
    const wantBuf = Buffer.from(secret, "utf8");
    if (gotBuf.byteLength === wantBuf.byteLength && timingSafeEqual(gotBuf, wantBuf)) {
      matched = true;
    }
  }
  return matched;
}

function isVerifiedCloudflareOrigin(
  request: IncomingMessage,
  policy: CloudflareOriginPolicy,
): boolean {
  if (!policy.trustProxyHeaders) return false;
  if (policy.originSecrets.length === 0 && policy.trustedCidrs.length === 0) return false;
  if (policy.originSecrets.length > 0) {
    const headerVal = request.headers["x-origin-secret"];
    const provided = typeof headerVal === "string" ? headerVal.trim() : undefined;
    if (!constantTimeMatchesAny(provided, policy.originSecrets)) return false;
  }
  if (policy.trustedCidrs.length > 0) {
    if (!ipMatchesAnyCidr(request.socket.remoteAddress, policy.trustedCidrs)) return false;
  }
  return true;
}

function extractClientIp(request: IncomingMessage, policy: CloudflareOriginPolicy): string {
  if (isVerifiedCloudflareOrigin(request, policy)) {
    const cfIp = request.headers["cf-connecting-ip"];
    if (typeof cfIp === "string") {
      const candidate = normalizeIpLiteral(cfIp);
      if (candidate && isIP(candidate) !== 0) return candidate;
    }
  }
  return request.socket.remoteAddress ?? "unknown";
}

function extractBearerToken(authorizationHeader: string | undefined): string | undefined {
  if (!authorizationHeader) return undefined;
  const match = /^Bearer\s+([^\s]+)\s*$/i.exec(authorizationHeader);
  return match?.[1];
}

function hasQueryToken(searchParams: URLSearchParams): boolean {
  return (
    searchParams.has("token") ||
    searchParams.has("access_token") ||
    searchParams.has("api_key") ||
    searchParams.has("key")
  );
}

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

function setCorsHeaders(response: ServerResponse): void {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  response.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  setCorsHeaders(response);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(JSON.stringify(payload));
}

function createHostedApiFetch(params: {
  baseFetch: typeof fetch;
  allowedOrigins: ReadonlySet<string>;
  internalAuthSecret: string;
  originSharedSecret?: string;
  connectorKeyId: string;
  connectionId: string;
}): typeof fetch {
  return (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const isInternal = params.allowedOrigins.has(url.origin);
    if (isInternal) {
      // Never forward any Bearer/OAuth token to the SparkRay backend; authenticate strictly
      // via the dedicated internal act-as headers bound to this connector key + connection.
      headers.delete("authorization");
      headers.set(INTERNAL_AUTH_HEADER, params.internalAuthSecret);
      headers.set(ACT_AS_KEY_HEADER, params.connectorKeyId);
      headers.set(CONNECTION_HEADER, params.connectionId);
      headers.set("User-Agent", HOSTED_USER_AGENT);
      if (params.originSharedSecret) {
        headers.set(ORIGIN_SECRET_HEADER, params.originSharedSecret);
      }
    }
    // Never follow redirects on requests carrying internal credentials, preventing custom headers
    // from leaking across origins via a 3xx redirect.
    return params.baseFetch(input, {
      ...init,
      headers,
      ...(isInternal ? { redirect: "error" as const } : {}),
    });
  };
}

function createDirectApiKeyFetch(params: {
  baseFetch: typeof fetch;
  allowedOrigins: ReadonlySet<string>;
  originSharedSecret?: string;
}): typeof fetch {
  return (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const isInternal = params.allowedOrigins.has(url.origin);
    if (isInternal) {
      headers.set("User-Agent", HOSTED_API_KEY_USER_AGENT);
      if (params.originSharedSecret) {
        headers.set(ORIGIN_SECRET_HEADER, params.originSharedSecret);
      }
    }
    return params.baseFetch(input, {
      ...init,
      headers,
      ...(isInternal ? { redirect: "error" as const } : {}),
    });
  };
}

function unwrapInternalData<T>(payload: unknown): T | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  const record = payload as { data?: unknown };
  if (record.data !== undefined && record.data !== null && typeof record.data === "object") {
    return record.data as T;
  }
  return payload as T;
}

function createSpendConfirmationClient(params: {
  baseFetch: typeof fetch;
  serviceBaseUrl: string;
  internalAuthSecret: string;
  originSharedSecret?: string;
  connectorKeyId: string;
  connectionId: string;
}): HostedSpendConfirmationClient {
  const internalHeaders = (): Record<string, string> => ({
    "Content-Type": "application/json",
    Accept: "application/json",
    [INTERNAL_AUTH_HEADER]: params.internalAuthSecret,
    [ACT_AS_KEY_HEADER]: params.connectorKeyId,
    [CONNECTION_HEADER]: params.connectionId,
    "User-Agent": HOSTED_USER_AGENT,
    ...(params.originSharedSecret ? { [ORIGIN_SECRET_HEADER]: params.originSharedSecret } : {}),
  });

  return {
    async create(input) {
      const response = await params.baseFetch(
        `${params.serviceBaseUrl}/internal/v1/mcp/confirmations`,
        {
          method: "POST",
          headers: internalHeaders(),
          redirect: "error",
          body: JSON.stringify({
            action: input.action,
            model: input.model,
            pricingSummary: input.pricingSummary,
            ...(input.quoteId ? { quoteId: input.quoteId } : {}),
            estimatedCostUsd: input.estimatedCostUsd,
            ...(input.maxChargeUsd ? { maxChargeUsd: input.maxChargeUsd } : {}),
            idempotencyKey: input.idempotencyKey,
            requestFingerprint: input.requestFingerprint,
          }),
          signal: input.signal ?? AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
        },
      );
      let bodyConsumed = false;
      let raw: { msg?: string; error?: string };
      try {
        raw = (await response.json()) as { msg?: string; error?: string };
        bodyConsumed = true;
      } catch {
        raw = {};
      } finally {
        if (!bodyConsumed) {
          await cancelResponseBody(response);
        }
      }
      const body = unwrapInternalData<{
        confirmationId?: string;
        confirmUrl?: string;
        status?: string;
        expiresAt?: string;
      }>(raw);
      if (!response.ok || !body?.confirmationId || !body.confirmUrl || !body.expiresAt) {
        throw new Error(
          raw.msg ??
            raw.error ??
            `failed to create spending confirmation (HTTP ${response.status})`,
        );
      }
      return {
        confirmationId: body.confirmationId,
        confirmUrl: body.confirmUrl,
        status: body.status ?? "pending",
        expiresAt: body.expiresAt,
      };
    },
    async consume(input) {
      const response = await params.baseFetch(
        `${params.serviceBaseUrl}/internal/v1/mcp/confirmations/${encodeURIComponent(input.confirmationId)}/consume`,
        {
          method: "POST",
          headers: internalHeaders(),
          redirect: "error",
          body: JSON.stringify({ requestFingerprint: input.requestFingerprint }),
          signal: input.signal ?? AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
        },
      );
      let bodyConsumed = false;
      let raw: { msg?: string; error?: string };
      try {
        raw = (await response.json()) as { msg?: string; error?: string };
        bodyConsumed = true;
      } catch {
        raw = {};
      } finally {
        if (!bodyConsumed) {
          await cancelResponseBody(response);
        }
      }
      const body = unwrapInternalData<{
        consumed?: boolean;
        confirmationId?: string;
        status?: string;
      }>(raw);
      if (!response.ok || body?.consumed !== true) {
        throw new Error(
          raw.msg ??
            raw.error ??
            `spending confirmation has not been approved on sparkray.ai (HTTP ${response.status})`,
        );
      }
      return {
        consumed: true,
        confirmationId: body.confirmationId ?? input.confirmationId,
        status: body.status ?? "consumed",
      };
    },
  };
}

function hashDirectKey(apiKey: string): string {
  return Buffer.from(
    hkdfSync("sha256", apiKey, Buffer.alloc(0), "sparkray.mcp.direct-key", 16),
  ).toString("hex");
}

export async function startHostedHttpServer(
  options: SparkRayMcpHostedOptions = {},
): Promise<SparkRayMcpHostedHandle> {
  const host =
    options.host ??
    process.env.SPARKRAY_MCP_HOSTED_HOST ??
    process.env.SPARKRAY_MCP_HOST ??
    "0.0.0.0";
  const port =
    options.port ??
    parsePort(
      process.env.SPARKRAY_MCP_HOSTED_PORT ??
        process.env.SPARKRAY_MCP_PORT ??
        process.env.PORT,
    );
  const requireHttps = !isLoopbackHost(host);

  const resourceParsed = parseCanonicalUrl(
    options.resourceUri ?? process.env.SPARKRAY_MCP_RESOURCE_URI,
    "SPARKRAY_MCP_RESOURCE_URI",
    requireHttps,
  );
  const canonicalResourceUri = normalizeResourceUri(resourceParsed);
  const resourcePath =
    resourceParsed.pathname.length > 1
      ? resourceParsed.pathname.replace(/\/+$/, "")
      : resourceParsed.pathname;

  const issuerParsed = parseCanonicalUrl(
    options.authServerIssuer ?? process.env.SPARKRAY_MCP_AUTH_SERVER_ISSUER,
    "SPARKRAY_MCP_AUTH_SERVER_ISSUER",
    requireHttps,
  );
  const canonicalIssuer = stripTrailingSlash(issuerParsed.href);

  const resolvedUpstream = resolveUpstreamUrls(
    options.apiBaseUrl ?? process.env.SPARKRAY_API_BASE_URL ?? "https://api.sparkray.ai",
    options.serviceBaseUrl ?? process.env.SPARKRAY_SERVICE_BASE_URL,
  );
  const apiBaseUrl = stripTrailingSlash(
    resolvedUpstream.apiBaseUrl ?? "https://api.sparkray.ai/api/v1",
  );
  const apiBaseParsed = new URL(apiBaseUrl);
  const serviceBaseUrl = stripTrailingSlash(
    resolvedUpstream.serviceBaseUrl ?? apiBaseParsed.origin,
  );
  const serviceBaseParsed = new URL(serviceBaseUrl);
  const allowedInternalOrigins = new Set([apiBaseParsed.origin, serviceBaseParsed.origin]);

  const internalAuthSecret = (
    options.internalAuthSecret ??
    process.env.SPARKRAY_MCP_INTERNAL_AUTH_SECRET ??
    ""
  ).trim();
  if (Buffer.byteLength(internalAuthSecret, "utf8") < 32) {
    throw new Error(
      "SPARKRAY_MCP_INTERNAL_AUTH_SECRET must contain at least 32 bytes of random secret material",
    );
  }
  const stateSecret = (
    options.stateSecret ??
    process.env.SPARKRAY_MCP_STATE_SECRET ??
    ""
  ).trim();
  if (Buffer.byteLength(stateSecret, "utf8") < 32) {
    throw new Error(
      "SPARKRAY_MCP_STATE_SECRET must contain at least 32 bytes of random secret material",
    );
  }
  if (stateSecret === internalAuthSecret) {
    throw new Error(
      "SPARKRAY_MCP_STATE_SECRET must be separate from SPARKRAY_MCP_INTERNAL_AUTH_SECRET",
    );
  }
  const originSharedSecret = (
    options.originSharedSecret ??
    process.env.SPARKRAY_MCP_ORIGIN_SHARED_SECRET ??
    ""
  ).trim();
  if (
    originSharedSecret &&
    (originSharedSecret === internalAuthSecret || originSharedSecret === stateSecret)
  ) {
    throw new Error(
      "SPARKRAY_MCP_ORIGIN_SHARED_SECRET must be separate from MCP internal and state secrets",
    );
  }

  const baseFetch = options.internalFetch ?? globalThis.fetch;
  const resourceMetadataUrl = buildResourceMetadataUrl(resourceParsed);
  const metadataPayload = {
    resource: canonicalResourceUri,
    authorization_servers: [canonicalIssuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:use", "mcp:purge", "offline_access"],
    resource_name: "SparkRay MCP",
    resource_documentation: DEFAULT_RESOURCE_DOCUMENTATION,
  };
  const metadataPaths = new Set([
    "/.well-known/oauth-protected-resource",
    ...(resourcePath && resourcePath !== "/"
      ? [`/.well-known/oauth-protected-resource${resourcePath}`]
      : []),
  ]);

  const connRateLimitPerMin =
    options.rateLimitPerMinute ??
    Number(
      process.env.SPARKRAY_MCP_RATE_LIMIT_PER_MIN ??
        String(DEFAULT_CONNECTION_RATE_LIMIT_PER_MINUTE),
    );
  const rateLimitExplicitlyDisabled =
    options.rateLimitPerMinute !== undefined && options.rateLimitPerMinute <= 0;
  const unauthRateLimitPerMin =
    options.unauthRateLimitPerMinute ??
    (rateLimitExplicitlyDisabled
      ? 0
      : Number(
          process.env.SPARKRAY_MCP_UNAUTH_RATE_LIMIT_PER_MIN ??
            String(DEFAULT_UNAUTH_IP_RATE_LIMIT_PER_MINUTE),
        ));
  const trustProxyHeaders =
    options.trustProxyHeaders ?? process.env.SPARKRAY_MCP_TRUST_PROXY_HEADERS === "true";
  const incomingOriginSecret = (
    options.incomingOriginSecret ??
    process.env.SPARKRAY_MCP_INCOMING_ORIGIN_SECRET ??
    ""
  ).trim();
  const incomingOriginSecretPrevious = (
    options.incomingOriginSecretPrevious ??
    process.env.SPARKRAY_MCP_INCOMING_ORIGIN_SECRET_PREVIOUS ??
    ""
  ).trim();
  for (const s of [incomingOriginSecret, incomingOriginSecretPrevious]) {
    if (s && Buffer.byteLength(s, "utf8") < 32) {
      throw new Error(
        "SPARKRAY_MCP_INCOMING_ORIGIN_SECRET must contain at least 32 bytes of random secret material",
      );
    }
    if (s && (s === internalAuthSecret || s === stateSecret)) {
      throw new Error(
        "SPARKRAY_MCP_INCOMING_ORIGIN_SECRET must be separate from MCP internal and state secrets",
      );
    }
  }
  const rawTrustedCidrs =
    options.trustedProxyCidrs ??
    (process.env.SPARKRAY_MCP_TRUSTED_PROXY_CIDRS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  const cfOriginPolicy: CloudflareOriginPolicy = {
    trustProxyHeaders,
    originSecrets: [incomingOriginSecret, incomingOriginSecretPrevious].filter((s) => s.length > 0),
    trustedCidrs: rawTrustedCidrs.map(parseCidr),
  };

  const clock = options.clock ?? Date.now;
  const rateLimitMaxEntries = options.rateLimitMaxEntries ?? DEFAULT_MAX_RATE_LIMIT_BUCKETS;
  const authCacheTtlMs =
    options.authCacheTtlMs !== undefined
      ? options.authCacheTtlMs <= 0
        ? 0
        : parseAuthCacheTtlMs(options.authCacheTtlMs)
      : parseAuthCacheTtlMs(process.env.SPARKRAY_MCP_AUTH_CACHE_TTL_MS);
  const authNegativeTtlMs =
    options.authCacheNegativeTtlMs !== undefined
      ? parseAuthNegativeCacheTtlMs(options.authCacheNegativeTtlMs)
      : parseAuthNegativeCacheTtlMs(process.env.SPARKRAY_MCP_AUTH_NEGATIVE_CACHE_TTL_MS);
  const authCacheMaxEntries = options.authCacheMaxEntries ?? DEFAULT_AUTH_CACHE_MAX_ENTRIES;
  const authCache = new BoundedSingleflightCache<AuthCacheValue>({
    maxEntries: authCacheTtlMs > 0 ? authCacheMaxEntries : 0,
    clock,
  });

  const catalogCacheTtlMs =
    options.catalogCacheTtlMs !== undefined
      ? parseCatalogCacheTtlMs(options.catalogCacheTtlMs)
      : parseCatalogCacheTtlMs(process.env.SPARKRAY_MCP_CATALOG_CACHE_TTL_MS);
  const catalogCache = catalogCacheTtlMs > 0 ? createCatalogReadCache({ clock }) : undefined;
  // Factories are built per request, so this has to outlive them.
  const consumedConfirmations = new ConsumedConfirmationRegistry({ clock });

  // Authenticated traffic is limited strictly per connection or API key so users behind shared
  // egress IPs never share one bucket. Unauthenticated missing-token and invalid-token floods use
  // separate per-IP buckets, while expired/revoked OAuth tokens always get 401 first.
  const unauthIpLimiter = new FixedWindowLimiter(
    unauthRateLimitPerMin,
    60_000,
    rateLimitMaxEntries,
  );
  const invalidTokenIpLimiter = new FixedWindowLimiter(
    unauthRateLimitPerMin,
    60_000,
    rateLimitMaxEntries,
  );
  const connLimiter = new FixedWindowLimiter(connRateLimitPerMin, 60_000, rateLimitMaxEntries);

  const defaultThresholdUsd =
    options.highCostConfirmThresholdUsd ??
    process.env.SPARKRAY_MCP_HIGH_COST_CONFIRM_THRESHOLD_USD ??
    "2";
  const maxWaitSeconds = Math.min(240, Math.max(1, options.maxWaitSeconds ?? 200));
  const sseKeepAliveMs = options.sseKeepAliveMs ?? DEFAULT_KEEPALIVE_MS;
  const progressHeartbeatMs = options.progressHeartbeatMs ?? DEFAULT_KEEPALIVE_MS;
  const inlineImageThumbnails =
    options.inlineImageThumbnails ?? process.env.SPARKRAY_MCP_INLINE_IMAGE_THUMBNAILS === "true";
  const onError = options.onError ?? ((error: Error) => console.error(error.message));

  async function introspectTokenUncached(accessToken: string): Promise<IntrospectResult> {
    let response: Response;
    try {
      response = await baseFetch(`${serviceBaseUrl}/internal/v1/mcp/introspect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          [INTERNAL_AUTH_HEADER]: internalAuthSecret,
          "User-Agent": HOSTED_USER_AGENT,
          ...(originSharedSecret ? { [ORIGIN_SECRET_HEADER]: originSharedSecret } : {}),
        },
        redirect: "error",
        body: JSON.stringify({ token: accessToken, resource: canonicalResourceUri }),
        signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
      });
    } catch {
      return { kind: "upstream_error" };
    }
    let bodyConsumed = false;
    try {
      if (response.status === 404) return { kind: "disabled" };
      if (response.status === 401 || response.status === 403) return { kind: "unauthorized" };
      if (!response.ok) return { kind: "upstream_error" };

      let identity: IntrospectIdentity | undefined;
      try {
        identity = unwrapInternalData<IntrospectIdentity>(await response.json());
        bodyConsumed = true;
      } catch {
        return { kind: "upstream_error" };
      }
      if (!identity || identity.active !== true) {
        if (identity?.inactiveReason === "expired") return { kind: "expired" };
        if (identity?.inactiveReason === "revoked") return { kind: "revoked" };
        return { kind: "unauthorized" };
      }
      // Fail-closed audience and issuer verification inside the MCP resource server itself.
      if (
        identity.aud !== canonicalResourceUri ||
        identity.iss !== canonicalIssuer ||
        !identity.userId ||
        !identity.connectionId ||
        !identity.connectorKeyId
      ) {
        return { kind: "unauthorized" };
      }
      return { kind: "ok", identity };
    } finally {
      if (!bodyConsumed) {
        await cancelResponseBody(response);
      }
    }
  }

  async function introspectToken(
    accessToken: string,
    clientIp: string,
  ): Promise<IntrospectResult> {
    const cacheKey = authCacheKey("oauth", accessToken, clientIp);
    const cached = await authCache.getOrLoad(
      cacheKey,
      async () => ({ mode: "oauth", result: await introspectTokenUncached(accessToken) }),
      (entry, now) => {
        if (entry.mode !== "oauth" || authCacheTtlMs <= 0) return 0;
        const result = entry.result;
        if (result.kind === "ok") {
          const exp = result.identity.exp;
          if (typeof exp === "number" && Number.isFinite(exp)) {
            const remainingMs = exp * 1_000 - now;
            return remainingMs > 0 ? Math.min(authCacheTtlMs, remainingMs) : 0;
          }
          return authCacheTtlMs;
        }
        if (
          result.kind === "unauthorized" ||
          result.kind === "expired" ||
          result.kind === "revoked"
        ) {
          return authNegativeTtlMs;
        }
        // Never cache 5xx/network errors or 404 disabled state.
        return 0;
      },
    );
    return cached.mode === "oauth" ? cached.result : { kind: "upstream_error" };
  }

  /**
   * Dual-mode direct API key check (`sk-sr-...`): verifies the key against GET /v1/models
   * (zero capabilities required, validates key hash, revocation, expiry, IP allowlist, account).
   */
  async function verifyDirectApiKeyUncached(apiKey: string): Promise<DirectKeyVerifyResult> {
    let response: Response;
    try {
      response = await baseFetch(`${serviceBaseUrl}/v1/models`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "User-Agent": HOSTED_API_KEY_USER_AGENT,
          ...(originSharedSecret ? { [ORIGIN_SECRET_HEADER]: originSharedSecret } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
      });
    } catch {
      return "upstream_error";
    }
    try {
      if (response.ok) return "ok";
      if (response.status === 401) return "unauthorized";
      if (response.status === 403) return "forbidden";
      return "upstream_error";
    } finally {
      await cancelResponseBody(response);
    }
  }

  async function verifyDirectApiKey(
    apiKey: string,
    clientIp: string,
  ): Promise<DirectKeyVerifyResult> {
    const cacheKey = authCacheKey("api_key", apiKey, clientIp);
    const cached = await authCache.getOrLoad(
      cacheKey,
      async () => ({ mode: "api_key", result: await verifyDirectApiKeyUncached(apiKey) }),
      (entry) => {
        if (entry.mode !== "api_key" || authCacheTtlMs <= 0) return 0;
        if (entry.result === "ok") return authCacheTtlMs;
        if (entry.result === "unauthorized" || entry.result === "forbidden") {
          return authNegativeTtlMs;
        }
        // Never cache 5xx/network errors.
        return 0;
      },
    );
    return cached.mode === "api_key" ? cached.result : "upstream_error";
  }

  let draining = false;

  const server = createServer({
    // Keep server-side requestTimeout above maxWaitSeconds (<= 240s) and above headersTimeout;
    // keepAliveTimeout > Fly Proxy idle timeout (~60s) prevents premature ECONNRESET 502s.
    requestTimeout: Math.max((maxWaitSeconds + 30) * 1_000, 70_000),
    headersTimeout: DEFAULT_HEADERS_TIMEOUT_MS,
    keepAliveTimeout: DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  });

  server.on("request", (request, response) => {
    void (async () => {
      const parsedReqUrl = new URL(request.url ?? "/", "http://localhost");
      const pathname =
        parsedReqUrl.pathname.length > 1
          ? parsedReqUrl.pathname.replace(/\/+$/, "")
          : parsedReqUrl.pathname;

      if (request.method === "OPTIONS") {
        setCorsHeaders(response);
        response.writeHead(204);
        response.end();
        return;
      }

      if (pathname === "/healthz" && request.method === "GET") {
        if (draining) {
          sendJson(response, 503, {
            ok: false,
            draining: true,
            service: "sparkray-mcp",
            mode: "hosted",
          });
          return;
        }
        sendJson(response, 200, { ok: true, service: "sparkray-mcp", mode: "hosted" });
        return;
      }

      if (pathname === "/" && resourcePath !== "/" && request.method === "GET") {
        sendJson(
          response,
          200,
          {
            service: "sparkray-mcp",
            transport: "streamable-http",
            endpoint: resourcePath,
            resource_metadata: resourceMetadataUrl,
            docs: DEFAULT_RESOURCE_DOCUMENTATION,
          },
          { "Cache-Control": "public, max-age=60" },
        );
        return;
      }

      // Some clients pick a connector icon from the server host's favicon instead of serverInfo.icons.
      if ((pathname === "/favicon.ico" || pathname === "/icon.png") && request.method === "GET") {
        response.writeHead(302, {
          Location: DEFAULT_ICON_URL,
          "Cache-Control": "public, max-age=86400",
        });
        response.end();
        return;
      }

      if (metadataPaths.has(pathname) && request.method === "GET") {
        sendJson(response, 200, metadataPayload, { "Cache-Control": "public, max-age=300" });
        return;
      }

      if (pathname !== resourcePath) {
        sendJson(response, 404, { error: "not found" });
        return;
      }

      if (
        request.method !== "POST" &&
        request.method !== "GET" &&
        request.method !== "DELETE"
      ) {
        sendJson(response, 405, { error: "method_not_allowed" }, { Allow: "GET, POST, DELETE, OPTIONS" });
        return;
      }

      // Reject tokens passed in query string (OAuth 2.1 forbids URI query credentials).
      if (hasQueryToken(parsedReqUrl.searchParams)) {
        sendJson(
          response,
          401,
          {
            error: "invalid_request",
            error_description: "Access tokens must be sent in the Authorization Bearer header",
          },
          {
            "WWW-Authenticate": `Bearer error="invalid_request", resource_metadata="${resourceMetadataUrl}"`,
          },
        );
        return;
      }

      const clientIp = extractClientIp(request, cfOriginPolicy);
      const accessToken = extractBearerToken(request.headers.authorization);
      if (!accessToken) {
        const ipGate = unauthIpLimiter.allow(clientIp, undefined, clock());
        if (!ipGate.allowed) {
          sendJson(
            response,
            429,
            { error: "rate_limit_exceeded", errorCode: "rate_limited" },
            { "Retry-After": String(ipGate.retryAfterSeconds) },
          );
          return;
        }
        sendJson(
          response,
          401,
          { error: "unauthorized" },
          {
            "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}", scope="mcp:use"`,
          },
        );
        return;
      }

      let factoryOptions: SparkRayMcpFactoryOptions;

      if (accessToken.startsWith(DIRECT_API_KEY_PREFIX)) {
        // Dual-mode auth: direct SparkRay API key (`sk-sr-...`) verified against api.sparkray.ai.
        const verified = await verifyDirectApiKey(accessToken, clientIp);
        if (verified === "upstream_error") {
          sendJson(response, 503, { error: "temporarily_unavailable" });
          return;
        }
        if (verified === "forbidden") {
          sendJson(response, 403, {
            error: "forbidden",
            error_description: "API key is not permitted from this client",
          });
          return;
        }
        if (verified !== "ok") {
          const ipGate = invalidTokenIpLimiter.allow(clientIp, undefined, clock());
          if (!ipGate.allowed) {
            sendJson(
              response,
              429,
              { error: "rate_limit_exceeded", errorCode: "rate_limited" },
              { "Retry-After": String(ipGate.retryAfterSeconds) },
            );
            return;
          }
          sendJson(
            response,
            401,
            { error: "invalid_token" },
            {
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}", scope="mcp:use"`,
            },
          );
          return;
        }

        const keyHash = hashDirectKey(accessToken);
        const keyGate = connLimiter.allow(
          `apikey:${keyHash}`,
          rateLimitExplicitlyDisabled ? 0 : connRateLimitPerMin,
          clock(),
        );
        if (!keyGate.allowed) {
          sendJson(
            response,
            429,
            { error: "rate_limit_exceeded", errorCode: "rate_limited" },
            { "Retry-After": String(keyGate.retryAfterSeconds) },
          );
          return;
        }

        const directApiFetch = createDirectApiKeyFetch({
          baseFetch,
          allowedOrigins: allowedInternalOrigins,
          ...(originSharedSecret ? { originSharedSecret } : {}),
        });
        const scopedClient = new SparkRayClient({
          apiKey: accessToken,
          apiBaseUrl,
          serviceBaseUrl,
          fetch: directApiFetch,
        });
        factoryOptions = {
          mode: "hosted",
          authMode: "api_key",
          client: scopedClient,
          stateSecret,
          principalBinding: `hosted-apikey:${keyHash}`,
          includeBalanceInConfirmation: true,
          maxWaitSeconds,
          progressHeartbeatMs,
          inlineImageThumbnails,
          ...(catalogCache
            ? { catalogCache, catalogCacheTtlMs, catalogBaseUrl: apiBaseUrl }
            : {}),
          ...(options.thumbnailFetch ? { thumbnailFetch: options.thumbnailFetch } : {}),
          onError,
        };
      } else {
        // OAuth 2.1 Bearer access token verified via /internal/v1/mcp/introspect.
        // Authenticate before rate limiting so expired / revoked tokens always get 401 ahead of 429.
        const introspected = await introspectToken(accessToken, clientIp);
        if (introspected.kind === "disabled") {
          sendJson(response, 404, { error: "not found" });
          return;
        }
        if (introspected.kind === "upstream_error") {
          sendJson(response, 503, { error: "temporarily_unavailable" });
          return;
        }
        if (introspected.kind === "expired" || introspected.kind === "revoked") {
          sendJson(
            response,
            401,
            { error: "invalid_token" },
            {
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}", scope="mcp:use"`,
            },
          );
          return;
        }
        if (introspected.kind !== "ok") {
          const ipGate = invalidTokenIpLimiter.allow(clientIp, undefined, clock());
          if (!ipGate.allowed) {
            sendJson(
              response,
              429,
              { error: "rate_limit_exceeded", errorCode: "rate_limited" },
              { "Retry-After": String(ipGate.retryAfterSeconds) },
            );
            return;
          }
          sendJson(
            response,
            401,
            { error: "invalid_token" },
            {
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}", scope="mcp:use"`,
            },
          );
          return;
        }

        const identity = introspected.identity;
        const effectiveConnLimit = rateLimitExplicitlyDisabled
          ? 0
          : (identity.rateLimitPerMinute ?? connRateLimitPerMin);
        const connGate = connLimiter.allow(identity.connectionId!, effectiveConnLimit, clock());
        if (!connGate.allowed) {
          sendJson(
            response,
            429,
            { error: "rate_limit_exceeded", errorCode: "rate_limited" },
            { "Retry-After": String(connGate.retryAfterSeconds) },
          );
          return;
        }

        const hostedApiFetch = createHostedApiFetch({
          baseFetch,
          allowedOrigins: allowedInternalOrigins,
          internalAuthSecret,
          ...(originSharedSecret ? { originSharedSecret } : {}),
          connectorKeyId: identity.connectorKeyId!,
          connectionId: identity.connectionId!,
        });
        const scopedClient = new SparkRayClient({
          apiKey: HOSTED_INTERNAL_API_PLACEHOLDER_KEY,
          apiBaseUrl,
          serviceBaseUrl,
          fetch: hostedApiFetch,
        });
        const spendConfirmation = createSpendConfirmationClient({
          baseFetch,
          serviceBaseUrl,
          internalAuthSecret,
          ...(originSharedSecret ? { originSharedSecret } : {}),
          connectorKeyId: identity.connectorKeyId!,
          connectionId: identity.connectionId!,
        });

        const principalBinding = `hosted:${identity.userId}:${identity.connectionId}:${identity.connectorKeyId}`;
        factoryOptions = {
          mode: "hosted",
          authMode: "oauth",
          client: scopedClient,
          stateSecret,
          principalBinding,
          capabilities: identity.capabilities ?? ["run_models", "read_tasks", "read_balance"],
          highCostConfirmThresholdUsd: identity.highCostConfirmThresholdUsd ?? defaultThresholdUsd,
          spendConfirmation,
          consumedConfirmations,
          includeBalanceInConfirmation: true,
          maxWaitSeconds,
          progressHeartbeatMs,
          inlineImageThumbnails,
          ...(catalogCache
            ? { catalogCache, catalogCacheTtlMs, catalogBaseUrl: apiBaseUrl }
            : {}),
          ...(options.thumbnailFetch ? { thumbnailFetch: options.thumbnailFetch } : {}),
          onError,
        };
      }

      const declaredLength = Number(request.headers["content-length"] ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_BODY_BYTES) {
        sendJson(response, 413, { error: "request body too large" }, { Connection: "close" });
        return;
      }

      let body: Buffer;
      try {
        body = await readBoundedBody(request);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          request.resume();
          sendJson(response, 413, { error: "request body too large" }, { Connection: "close" });
          return;
        }
        throw error;
      }

      const handler = createMcpHandler(createSparkRayMcpFactory(factoryOptions), {
        legacy: "stateless",
        // Tool calls are streamed from the first byte when the client accepts SSE so keep-alive
        // comments flow during long sparkray_task_wait calls past upstream proxy idle timeouts.
        responseMode: streamsToolCall(body, request.headers.accept) ? "sse" : "auto",
        keepAliveMs: sseKeepAliveMs > 0 ? sseKeepAliveMs : 0,
        maxSubscriptions: 128,
        onerror: onError,
      });
      const nodeHandler = toNodeHandler(handler);
      setCorsHeaders(response);
      try {
        await nodeHandler(
          {
            headers: request.headers,
            ...(request.method === undefined ? {} : { method: request.method }),
            ...(request.url === undefined ? {} : { url: request.url }),
            [Symbol.asyncIterator]: () =>
              Readable.from(body.byteLength > 0 ? [body] : [])[Symbol.asyncIterator](),
          },
          response,
        );
      } finally {
        await handler.close();
      }
    })().catch((error: unknown) => {
      onError(error instanceof Error ? error : new Error("Hosted MCP request failed"));
      if (!response.headersSent) {
        sendJson(response, 500, { error: "internal error" });
      } else if (!response.writableEnded) {
        response.end();
      }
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
  if (address === null || typeof address === "string") {
    throw new Error("Hosted MCP HTTP server did not bind a TCP port");
  }
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::1" ? "[::1]" : host;
  const boundPath = resourcePath === "/" ? "" : resourcePath;

  return {
    server,
    url: `http://${displayHost}:${address.port}${boundPath}`,
    resourceMetadataUrl,
    beginDrain: () => {
      draining = true;
    },
    close: async () => {
      draining = true;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections?.();
      });
    },
  };
}

export interface GracefulShutdownOptions {
  /** Signal emitter (defaults to `process`). */
  signals?: Pick<NodeJS.Process, "on" | "off">;
  /** Milliseconds to keep /healthz serving 503 on SIGTERM before calling handle.close(). */
  drainDelayMs?: number;
  onError?: (error: unknown) => void;
}

/**
 * Registers SIGINT / SIGTERM handlers that immediately flip `/healthz` to 503 draining
 * before closing the HTTP server gracefully.
 */
export function installGracefulShutdown(
  handle: Pick<SparkRayMcpHostedHandle, "beginDrain" | "close">,
  options: GracefulShutdownOptions = {},
): () => void {
  const emitter = options.signals ?? process;
  const drainDelayMs =
    options.drainDelayMs !== undefined
      ? parseDrainDelayMs(options.drainDelayMs)
      : parseDrainDelayMs(process.env.SPARKRAY_MCP_DRAIN_DELAY_MS);
  const reportError =
    options.onError ??
    ((error: unknown) => {
      console.error(error instanceof Error ? error.message : "failed to close hosted MCP server");
    });

  let shuttingDown = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const trigger = (signal: "SIGINT" | "SIGTERM"): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    handle.beginDrain();
    const finish = (): void => {
      void handle.close().catch(reportError);
    };
    if (signal === "SIGTERM" && drainDelayMs > 0) {
      drainTimer = setTimeout(finish, drainDelayMs);
      drainTimer.unref();
    } else {
      finish();
    }
  };

  const onSigint = (): void => trigger("SIGINT");
  const onSigterm = (): void => trigger("SIGTERM");
  emitter.on("SIGINT", onSigint);
  emitter.on("SIGTERM", onSigterm);

  return () => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    emitter.off("SIGINT", onSigint);
    emitter.off("SIGTERM", onSigterm);
  };
}

if (isMainModule(import.meta.url)) {
  if (shouldRelaunchWithEnvProxy()) await relaunchWithEnvProxy();
  const handle = await startHostedHttpServer();
  installGracefulShutdown(handle);
}
