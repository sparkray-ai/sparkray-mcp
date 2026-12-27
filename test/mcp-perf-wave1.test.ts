import assert from "node:assert/strict";
import { hkdfSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SparkRayClient } from "@sparkray/sdk";

import {
  authCacheKey,
  BoundedSingleflightCache,
  catalogCacheKey,
  createCatalogReadCache,
  FixedWindowLimiter,
  hashPrincipal,
  parseAuthCacheTtlMs,
  parseAuthNegativeCacheTtlMs,
  parseCatalogCacheTtlMs,
} from "../src/mcp/cache.js";
import {
  installGracefulShutdown,
  startHostedHttpServer,
  type SparkRayMcpHostedHandle,
} from "../src/mcp/hosted.js";
import { startHttpServer } from "../src/mcp/http.js";
import {
  _hoistedSchemasForTests,
  _setOpenApiContractLoaderForTests,
  createSparkRayMcpFactory,
  readCachedOpenApiContract,
} from "../src/mcp/server.js";

const INTERNAL_SECRET = "sparkray_internal_secret_0123456789abcdef0123456789";
const STATE_SECRET = "sparkray_state_secret_fedcba9876543210fedcba9876543210";
const ORIGIN_SECRET = "sparkray_incoming_origin_secret_0123456789abcdef";
const RESOURCE_URI = "https://mcp.sparkray.ai/mcp";
const ISSUER = "https://api.sparkray.ai";
const API_BASE = "https://api.sparkray.ai";

function envelope(data: unknown, status = 200): Response {
  return Response.json(
    { code: 200, msg: "success", data, request_id: "req_perf_w1" },
    { status },
  );
}

interface TrackedBody {
  response: Response;
  cancelCalled: () => boolean;
  underlyingCanceled: () => boolean;
}

function trackedResponse(body: string, init?: ResponseInit): TrackedBody {
  let cancelCalled = false;
  let underlyingCanceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (body.length > 0) {
        controller.enqueue(new TextEncoder().encode(body));
      }
      controller.close();
    },
    cancel() {
      underlyingCanceled = true;
    },
  });
  const response = new Response(stream, init);
  const bodyObj = response.body;
  assert.ok(bodyObj, "expected ReadableStream body");
  const originalCancel = bodyObj.cancel.bind(bodyObj);
  bodyObj.cancel = (reason?: unknown) => {
    cancelCalled = true;
    return originalCancel(reason);
  };
  return {
    response,
    cancelCalled: () => cancelCalled,
    underlyingCanceled: () => underlyingCanceled,
  };
}

function validIdentity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    active: true,
    userId: "usr_perf",
    connectionId: "conn_perf",
    connectorKeyId: "key_perf",
    aud: RESOURCE_URI,
    iss: ISSUER,
    capabilities: ["run_models", "read_tasks", "read_balance"],
    ...overrides,
  };
}

async function startHostedForTest(
  handler: (req: {
    method: string;
    url: URL;
    headers: Headers;
    body: Record<string, unknown> | undefined;
  }) => Response | Promise<Response>,
  extra: Partial<Parameters<typeof startHostedHttpServer>[0]> = {},
): Promise<{ handle: SparkRayMcpHostedHandle; calls: Array<{ method: string; url: URL; headers: Headers; body: Record<string, unknown> | undefined }> }> {
  const calls: Array<{
    method: string;
    url: URL;
    headers: Headers;
    body: Record<string, unknown> | undefined;
  }> = [];
  const internalFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const req = {
      method,
      url,
      headers: new Headers(init?.headers),
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined,
    };
    calls.push(req);
    return handler(req);
  };
  const handle = await startHostedHttpServer({
    host: "127.0.0.1",
    port: 0,
    resourceUri: RESOURCE_URI,
    authServerIssuer: ISSUER,
    apiBaseUrl: API_BASE,
    internalAuthSecret: INTERNAL_SECRET,
    stateSecret: STATE_SECRET,
    rateLimitPerMinute: 0,
    internalFetch,
    onError: () => undefined,
    ...extra,
  });
  return { handle, calls };
}

void test("Undici response.body.cancel() is called on EVERY branch of verifyDirectApiKey", async () => {
  const trackedByKey = new Map<string, TrackedBody>();
  const statusByKey: Record<string, number> = {
    "sk-sr-branch-200": 200,
    "sk-sr-branch-401": 401,
    "sk-sr-branch-403": 403,
    "sk-sr-branch-500": 500,
    "sk-sr-branch-503": 503,
  };

  const { handle } = await startHostedForTest(
    (req) => {
      if (req.url.pathname === "/v1/models") {
        const key = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        const status = statusByKey[key] ?? 500;
        const tracked = trackedResponse(JSON.stringify({ object: "list", data: [{ id: "m1" }] }), {
          status,
          headers: { "Content-Type": "application/json" },
        });
        trackedByKey.set(key, tracked);
        return tracked.response;
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
    { authCacheTtlMs: 0 },
  );

  try {
    const expectations: Array<[string, number]> = [
      ["sk-sr-branch-200", 200],
      ["sk-sr-branch-401", 401],
      ["sk-sr-branch-403", 403],
      ["sk-sr-branch-500", 503],
      ["sk-sr-branch-503", 503],
    ];
    for (const [key, expectedStatus] of expectations) {
      const res = await fetch(handle.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      if (expectedStatus === 200) {
        assert.ok(res.status < 500, `expected non-5xx for ${key}, got ${res.status}`);
      } else {
        assert.equal(res.status, expectedStatus, `unexpected status for ${key}`);
      }
      await res.text();
      const tracked = trackedByKey.get(key);
      assert.ok(tracked, `missing upstream response tracker for ${key}`);
      assert.equal(
        tracked.cancelCalled(),
        true,
        `response.body.cancel() must be called on verifyDirectApiKey branch ${key}`,
      );
      assert.equal(
        tracked.underlyingCanceled(),
        true,
        `underlying ReadableStream must be canceled on verifyDirectApiKey branch ${key}`,
      );
    }
  } finally {
    await handle.close();
  }
});

void test("Undici response.body.cancel() is called on every non-2xx and JSON-error branch of introspectToken", async () => {
  const trackedByToken = new Map<string, TrackedBody>();

  const { handle } = await startHostedForTest(
    (req) => {
      if (req.url.pathname === "/internal/v1/mcp/introspect") {
        const token = String(req.body?.token ?? "");
        if (token === "tok_404") {
          const t = trackedResponse('{"error":"disabled"}', { status: 404 });
          trackedByToken.set(token, t);
          return t.response;
        }
        if (token === "tok_401") {
          const t = trackedResponse('{"error":"unauthorized"}', { status: 401 });
          trackedByToken.set(token, t);
          return t.response;
        }
        if (token === "tok_403") {
          const t = trackedResponse('{"error":"forbidden"}', { status: 403 });
          trackedByToken.set(token, t);
          return t.response;
        }
        if (token === "tok_502") {
          const t = trackedResponse("bad gateway", { status: 502 });
          trackedByToken.set(token, t);
          return t.response;
        }
        if (token === "tok_bad_json") {
          const t = trackedResponse("<<<not valid json>>>", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
          trackedByToken.set(token, t);
          return t.response;
        }
        if (token === "tok_ok") {
          const t = trackedResponse(
            JSON.stringify({ code: 200, msg: "success", data: validIdentity() }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
          trackedByToken.set(token, t);
          return t.response;
        }
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
    { authCacheTtlMs: 0 },
  );

  try {
    const nonOkCases: Array<[string, number]> = [
      ["tok_404", 404],
      ["tok_401", 401],
      ["tok_403", 401],
      ["tok_502", 503],
      ["tok_bad_json", 503],
    ];
    for (const [token, expectedStatus] of nonOkCases) {
      const res = await fetch(handle.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(res.status, expectedStatus, `unexpected status for ${token}`);
      await res.text();
      const tracked = trackedByToken.get(token);
      assert.ok(tracked, `missing tracker for ${token}`);
      assert.equal(
        tracked.cancelCalled(),
        true,
        `response.body.cancel() must be called on introspectToken branch ${token}`,
      );
      if (token !== "tok_bad_json") {
        assert.equal(
          tracked.underlyingCanceled(),
          true,
          `underlying stream must be canceled on non-2xx branch ${token}`,
        );
      }
    }

    // Valid 200 JSON branch consumes body normally via response.json().
    const okRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok_ok",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.ok(okRes.status < 500);
    await okRes.text();
    const okTracked = trackedByToken.get("tok_ok");
    assert.ok(okTracked);
    assert.equal(okTracked.response.bodyUsed, true);
  } finally {
    await handle.close();
  }
});

void test("auth cache TTL clamping and cache key format enforce strict tenant & IP isolation", () => {
  // Positive TTL clamped to safe [15s, 30s], default 20s.
  assert.equal(parseAuthCacheTtlMs(undefined), 20_000);
  assert.equal(parseAuthCacheTtlMs(""), 20_000);
  assert.equal(parseAuthCacheTtlMs("not-a-number"), 20_000);
  assert.equal(parseAuthCacheTtlMs("5000"), 15_000);
  assert.equal(parseAuthCacheTtlMs(10_000), 15_000);
  assert.equal(parseAuthCacheTtlMs(20_000), 20_000);
  assert.equal(parseAuthCacheTtlMs(25_000), 25_000);
  assert.equal(parseAuthCacheTtlMs(120_000), 30_000);
  assert.equal(parseAuthCacheTtlMs("999999"), 30_000);

  // Negative TTL clamped to <= 3s, default 3s.
  assert.equal(parseAuthNegativeCacheTtlMs(undefined), 3_000);
  assert.equal(parseAuthNegativeCacheTtlMs(1_500), 1_500);
  assert.equal(parseAuthNegativeCacheTtlMs(0), 0);
  assert.equal(parseAuthNegativeCacheTtlMs(10_000), 3_000);

  // Catalog cache TTL default 60s, clamped [0, 300s].
  assert.equal(parseCatalogCacheTtlMs(undefined), 60_000);
  assert.equal(parseCatalogCacheTtlMs(0), 0);
  assert.equal(parseCatalogCacheTtlMs(900_000), 300_000);

  // Key MUST be derived via HKDF-SHA256 isolated by mode and client IP.
  const expectedOauth = Buffer.from(
    hkdfSync("sha256", "tok_abc", "oauth:203.0.113.1", "sparkray.mcp.auth-cache", 32),
  ).toString("hex");
  assert.equal(authCacheKey("oauth", "tok_abc", "203.0.113.1"), expectedOauth);
  assert.notEqual(
    authCacheKey("oauth", "tok_abc", "203.0.113.1"),
    authCacheKey("oauth", "tok_abc", "203.0.113.2"),
  );
  assert.notEqual(
    authCacheKey("oauth", "tok_abc", "203.0.113.1"),
    authCacheKey("api_key", "tok_abc", "203.0.113.1"),
  );
  assert.equal(authCacheKey("oauth", "tok_abc", "203.0.113.1").includes("tok_abc"), false);
});

void test("hosted auth cache: positive hit/expiry, exp cap, singleflight, 3s negative cache, 5xx no-cache, and IP-isolated keys", async () => {
  let now = 1_700_000_000_000;
  let upstreamMode: "ok" | "401" | "403" | "503" | "network_error" = "ok";
  let introspectCount = 0;
  let verifyKeyCount = 0;
  let releaseBarrier: (() => void) | undefined;
  let waitOnBarrier = false;

  const { handle } = await startHostedForTest(
    async (req) => {
      if (waitOnBarrier) {
        await new Promise<void>((resolve) => {
          releaseBarrier = resolve;
        });
      }
      if (req.url.pathname === "/internal/v1/mcp/introspect") {
        introspectCount += 1;
        const token = String(req.body?.token ?? "");
        if (upstreamMode === "network_error") throw new TypeError("socket hang up");
        if (upstreamMode === "503") return Response.json({ error: "down" }, { status: 503 });
        if (upstreamMode === "401") return Response.json({ error: "unauthorized" }, { status: 401 });
        if (token === "tok_short_exp") {
          // Expires in 5 seconds (< 20s default TTL).
          return envelope(validIdentity({ exp: Math.floor((now + 5_000) / 1_000) }));
        }
        return envelope(validIdentity());
      }
      if (req.url.pathname === "/v1/models") {
        verifyKeyCount += 1;
        if (upstreamMode === "network_error") throw new TypeError("connection reset");
        if (upstreamMode === "503") return Response.json({ error: "down" }, { status: 503 });
        if (upstreamMode === "401") return Response.json({ error: "bad key" }, { status: 401 });
        if (upstreamMode === "403") return Response.json({ error: "ip blocked" }, { status: 403 });
        return Response.json({ object: "list", data: [] });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
    {
      clock: () => now,
      trustProxyHeaders: true,
      incomingOriginSecret: ORIGIN_SECRET,
    },
  );

  const callMcp = (token: string, clientIp = "203.0.113.10") =>
    fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Origin-Secret": ORIGIN_SECRET,
        "CF-Connecting-IP": clientIp,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

  try {
    // 1. Positive OAuth cache hit within 20s TTL, then miss after 20s.
    assert.ok((await callMcp("tok_cache_1")).status < 500);
    assert.equal(introspectCount, 1);
    now += 19_999;
    assert.ok((await callMcp("tok_cache_1")).status < 500);
    assert.equal(introspectCount, 1, "should hit positive auth cache before 20s TTL");
    now += 2; // now at +20,001ms
    assert.ok((await callMcp("tok_cache_1")).status < 500);
    assert.equal(introspectCount, 2, "should re-introspect after 20s TTL expires");

    // 2. OAuth token with shorter `exp` (5s) expires at `exp`, not 20s!
    assert.ok((await callMcp("tok_short_exp")).status < 500);
    assert.equal(introspectCount, 3);
    now += 4_000;
    assert.ok((await callMcp("tok_short_exp")).status < 500);
    assert.equal(introspectCount, 3);
    now += 1_500; // past exp
    assert.ok((await callMcp("tok_short_exp")).status < 500);
    assert.equal(introspectCount, 4, "OAuth cache TTL must be capped by identity.exp");

    // 3. Singleflight coalescing: 8 concurrent requests for the same uncached token -> 1 upstream call.
    waitOnBarrier = true;
    const beforeSf = introspectCount;
    const concurrent = Array.from({ length: 8 }, () => callMcp("tok_singleflight"));
    // Let the first request hit the barrier.
    while (!releaseBarrier) {
      await new Promise((r) => setTimeout(r, 5));
    }
    waitOnBarrier = false;
    releaseBarrier();
    releaseBarrier = undefined;
    const responses = await Promise.all(concurrent);
    for (const res of responses) {
      assert.ok(res.status < 500);
      await res.text();
    }
    assert.equal(
      introspectCount - beforeSf,
      1,
      "8 concurrent identical auth requests must coalesce into 1 upstream call",
    );

    // 4. Negative cache (401/403) TTL <= 3s.
    upstreamMode = "401";
    const negStart = verifyKeyCount;
    assert.equal((await callMcp("sk-sr-bad-neg")).status, 401);
    assert.equal(verifyKeyCount - negStart, 1);
    now += 2_900;
    assert.equal((await callMcp("sk-sr-bad-neg")).status, 401);
    assert.equal(verifyKeyCount - negStart, 1, "401 must be negative-cached within 3s");
    now += 200; // +3,100ms
    assert.equal((await callMcp("sk-sr-bad-neg")).status, 401);
    assert.equal(verifyKeyCount - negStart, 2, "401 negative cache must expire after 3s");

    upstreamMode = "403";
    const forbStart = verifyKeyCount;
    assert.equal((await callMcp("sk-sr-forb-neg")).status, 403);
    assert.equal(verifyKeyCount - forbStart, 1);
    now += 2_000;
    assert.equal((await callMcp("sk-sr-forb-neg")).status, 403);
    assert.equal(verifyKeyCount - forbStart, 1, "403 must be negative-cached within 3s");
    now += 1_100;
    assert.equal((await callMcp("sk-sr-forb-neg")).status, 403);
    assert.equal(verifyKeyCount - forbStart, 2, "403 negative cache must expire after 3s");

    // 5. 5xx & network errors MUST NOT be cached.
    upstreamMode = "503";
    const errStart = verifyKeyCount;
    assert.equal((await callMcp("sk-sr-503")).status, 503);
    assert.equal((await callMcp("sk-sr-503")).status, 503);
    assert.equal(verifyKeyCount - errStart, 2, "503 must never be cached");

    upstreamMode = "network_error";
    assert.equal((await callMcp("sk-sr-503")).status, 503);
    assert.equal(verifyKeyCount - errStart, 3, "network errors must never be cached");

    upstreamMode = "ok";
    assert.ok((await callMcp("sk-sr-503")).status < 500);
    assert.equal(verifyKeyCount - errStart, 4, "recovery after 5xx must succeed immediately");

    // 6. IP-isolated cache keys: same API key from two IPs must NEVER share cache entries!
    const ipStart = verifyKeyCount;
    upstreamMode = "ok";
    assert.ok((await callMcp("sk-sr-ip-test", "203.0.113.10")).status < 500);
    assert.equal(verifyKeyCount - ipStart, 1);
    // Second IP hits upstream independently and gets 403 (e.g. IP allowlist mismatch).
    upstreamMode = "403";
    assert.equal((await callMcp("sk-sr-ip-test", "203.0.113.99")).status, 403);
    assert.equal(verifyKeyCount - ipStart, 2, "different clientIp must miss cache");
    // Original IP still hits its cached positive entry cleanly.
    assert.ok((await callMcp("sk-sr-ip-test", "203.0.113.10")).status < 500);
    assert.equal(verifyKeyCount - ipStart, 2);
  } finally {
    await handle.close();
  }
});

void test("BoundedSingleflightCache enforces LRU max capacity and byte budget", () => {
  let now = 1_000;
  const cache = new BoundedSingleflightCache<string>({
    maxEntries: 3,
    clock: () => now,
  });
  cache.set("a", "1", 10_000);
  cache.set("b", "2", 10_000);
  cache.set("c", "3", 10_000);
  assert.equal(cache.size, 3);

  // Touch "a" so "b" becomes LRU.
  assert.deepEqual(cache.get("a"), { hit: true, value: "1" });
  cache.set("d", "4", 10_000);
  assert.equal(cache.size, 3);
  assert.deepEqual(cache.get("b"), { hit: false });
  assert.deepEqual(cache.get("a"), { hit: true, value: "1" });
  assert.deepEqual(cache.get("c"), { hit: true, value: "3" });
  assert.deepEqual(cache.get("d"), { hit: true, value: "4" });

  // Byte-bounded cache evicts oldest entries to respect maxBytes.
  const byteCache = new BoundedSingleflightCache<string>({
    maxEntries: 100,
    maxBytes: 100,
    clock: () => now,
  });
  byteCache.set("k1", "v1", 10_000, 60);
  byteCache.set("k2", "v2", 10_000, 60);
  assert.equal(byteCache.size, 1);
  assert.equal(byteCache.bytes, 60);
  assert.deepEqual(byteCache.get("k1"), { hit: false });
  assert.deepEqual(byteCache.get("k2"), { hit: true, value: "v2" });

  // Entry larger than maxBytes is skipped without evicting existing entries.
  byteCache.set("huge", "x", 10_000, 500);
  assert.equal(byteCache.size, 1);
  assert.deepEqual(byteCache.get("k2"), { hit: true, value: "v2" });
});

void test("hosted catalog cache caches models_list/model_get for 60s with strict baseUrl + principal + query isolation", async () => {
  let now = 1_700_000_000_000;
  let modelsListCalls = 0;
  let modelGetCalls = 0;

  const { handle } = await startHostedForTest(
    (req) => {
      if (req.url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [] });
      }
      if (req.url.pathname === "/api/v1/models") {
        modelsListCalls += 1;
        const modality = req.url.searchParams.get("modality") ?? "all";
        const auth = req.headers.get("authorization") ?? "";
        return envelope({
          total: 1,
          items: [
            {
              model: `maker/${modality}-${auth.slice(-4)}`,
              displayName: `Model ${modality}`,
              modality,
              inputSchema: { type: "object", "x-ui": { order: 1 }, properties: {} },
            },
          ],
        });
      }
      if (req.url.pathname.startsWith("/api/v1/models/")) {
        modelGetCalls += 1;
        return envelope({
          model: "maker/one",
          displayName: "One",
          modality: "image",
          inputSchema: { type: "object", "x-pricing": { tier: 1 }, properties: {} },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
    { clock: () => now },
  );

  const clientA = new Client(
    { name: "cat-a", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const clientB = new Client(
    { name: "cat-b", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );

  try {
    await clientA.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        authProvider: { token: () => Promise.resolve("sk-sr-tenant-aaaa") },
      }),
    );
    await clientB.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        authProvider: { token: () => Promise.resolve("sk-sr-tenant-bbbb") },
      }),
    );

    // Tenant A calls models_list twice with same args -> 1 upstream call.
    const r1 = await clientA.callTool({
      name: "sparkray_models_list",
      arguments: { modality: "image", includeSchema: true },
    });
    assert.equal(r1.isError, undefined);
    assert.equal(modelsListCalls, 1);

    const r2 = await clientA.callTool({
      name: "sparkray_models_list",
      arguments: { modality: "image", includeSchema: true },
    });
    assert.equal(r2.isError, undefined);
    assert.equal(modelsListCalls, 1, "same principal + query should hit 60s catalog cache");
    assert.equal(JSON.stringify(r2.structuredContent).includes("x-ui"), false);

    // Different query args for same tenant -> cache miss.
    await clientA.callTool({
      name: "sparkray_models_list",
      arguments: { modality: "video", includeSchema: false },
    });
    assert.equal(modelsListCalls, 2);

    // Different tenant (principal) with identical query args -> cache miss & isolated result!
    const rB = await clientB.callTool({
      name: "sparkray_models_list",
      arguments: { modality: "image", includeSchema: true },
    });
    assert.equal(modelsListCalls, 3, "different principal must never share catalog cache");
    assert.match(JSON.stringify(rB.structuredContent), /bbbb/);

    // model_get also caches for 60s and expires after 60s.
    await clientA.callTool({ name: "sparkray_model_get", arguments: { model: "maker/one" } });
    await clientA.callTool({ name: "sparkray_model_get", arguments: { model: "maker/one" } });
    assert.equal(modelGetCalls, 1);

    // Concurrent calls for a new model coalesce via singleflight into 1 upstream call.
    await Promise.all([
      clientA.callTool({ name: "sparkray_model_get", arguments: { model: "maker/coalesced" } }),
      clientA.callTool({ name: "sparkray_model_get", arguments: { model: "maker/coalesced" } }),
      clientA.callTool({ name: "sparkray_model_get", arguments: { model: "maker/coalesced" } }),
    ]);
    assert.equal(modelGetCalls, 2, "concurrent identical model_get calls must coalesce");

    now += 61_000;
    await clientA.callTool({ name: "sparkray_model_get", arguments: { model: "maker/one" } });
    assert.equal(modelGetCalls, 3, "catalog cache must expire after 60s");
  } finally {
    await clientA.close();
    await clientB.close();
    await handle.close();
  }

  // Verify baseUrl isolation and error non-caching in catalog cache directly.
  const pHash = hashPrincipal("hosted:u1:c1:k1");
  assert.notEqual(
    catalogCacheKey("https://api.sparkray.ai/api/v1", pHash, "models_list", "{}"),
    catalogCacheKey("https://staging.sparkray.ai/api/v1", pHash, "models_list", "{}"),
  );
  const directCache = createCatalogReadCache({ maxEntries: 4 });
  let attempts = 0;
  await assert.rejects(
    directCache.getOrLoad(
      "err-key",
      () => {
        attempts += 1;
        return Promise.reject(new Error("upstream 500"));
      },
      60_000,
    ),
    /upstream 500/,
  );
  const recovered = await directCache.getOrLoad(
    "err-key",
    () => {
      attempts += 1;
      return Promise.resolve({ items: [] });
    },
    60_000,
  );
  assert.deepEqual(recovered, { items: [] });
  assert.equal(attempts, 2, "failed catalog fetches must never be cached");
  assert.equal(directCache.size, 1);
});

void test("FixedWindowLimiter enforces strictly bounded max capacity with O(1) LRU eviction and no OOM/CPU DoS", () => {
  const maxEntries = 256;
  const limiter = new FixedWindowLimiter(2, 60_000, maxEntries);
  const t0 = 1_700_000_000_000;

  // Normal window enforcement and reset.
  assert.equal(limiter.allow("hot-key", undefined, t0).allowed, true);
  assert.equal(limiter.allow("hot-key", undefined, t0).allowed, true);
  const blocked = limiter.allow("hot-key", undefined, t0);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 60);

  // Flood 20,000 unique abusive IPs inside the SAME active window (none expired!).
  const startNs = process.hrtime.bigint();
  for (let i = 0; i < 20_000; i += 1) {
    // Keep touching hot-key periodically so LRU retains active blocked keys.
    if (i % 100 === 0) {
      assert.equal(limiter.allow("hot-key", undefined, t0 + 1_000).allowed, false);
    }
    const res = limiter.allow(`attacker-${i}`, undefined, t0 + 1_000);
    assert.equal(res.allowed, true);
    assert.ok(
      limiter.size <= maxEntries,
      `limiter.size (${limiter.size}) exceeded hard cap (${maxEntries})`,
    );
  }
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  assert.equal(limiter.size, maxEntries);
  assert.equal(limiter.allow("hot-key", undefined, t0 + 1_000).allowed, false);
  // 20,000 O(1) operations should finish in well under 500ms (typically <25ms).
  assert.ok(elapsedMs < 1_000, `expected O(1) throughput, took ${elapsedMs.toFixed(1)}ms`);

  // After window expires, hot-key is allowed again.
  assert.equal(limiter.allow("hot-key", undefined, t0 + 60_001).allowed, true);
});

void test("Zod v4 schemas are hoisted to module scope and readOpenApiContract() is memoized", async () => {
  // 1. Source guard: zero inline `z.` or `resultOf(` constructions inside createSparkRayMcpFactory.
  const serverSource = readFileSync(
    new URL("../../src/mcp/server.ts", import.meta.url),
    "utf8",
  );
  const factoryStart = serverSource.indexOf("export function createSparkRayMcpFactory");
  assert.ok(factoryStart > 0, "createSparkRayMcpFactory must exist");
  const factoryBody = serverSource.slice(factoryStart);
  assert.equal(
    /\bz\./.test(factoryBody),
    false,
    "no z.* schema constructors should remain inside createSparkRayMcpFactory",
  );
  assert.equal(
    /\bresultOf\(/.test(factoryBody),
    false,
    "no resultOf() output schema constructors should remain inside createSparkRayMcpFactory",
  );

  // 2. Task-wait schema memoizes by maxWaitSeconds (same reference on repeated lookups).
  assert.equal(
    _hoistedSchemasForTests.getTaskWaitInputSchema(200),
    _hoistedSchemasForTests.getTaskWaitInputSchema(200),
  );
  assert.equal(
    _hoistedSchemasForTests.getTaskWaitInputSchema(300),
    _hoistedSchemasForTests.getTaskWaitInputSchema(300),
  );
  assert.notEqual(
    _hoistedSchemasForTests.getTaskWaitInputSchema(200),
    _hoistedSchemasForTests.getTaskWaitInputSchema(300),
  );

  // 3. OpenAPI contract memoization: single disk read across concurrent calls & multiple MCP server instances,
  //    plus error recovery if an initial load fails.
  let loadCalls = 0;
  let shouldFail = true;
  try {
    _setOpenApiContractLoaderForTests(async () => {
      loadCalls += 1;
      if (shouldFail) throw new Error("transient read failure");
      return "openapi: 3.1.0\ninfo:\n  title: SparkRay Test\n";
    });

    await assert.rejects(readCachedOpenApiContract(), /transient read failure/);
    assert.equal(loadCalls, 1);

    // After transient failure clears the cached promise, subsequent calls succeed and memoize!
    shouldFail = false;
    const [a, b, c] = await Promise.all([
      readCachedOpenApiContract(),
      readCachedOpenApiContract(),
      readCachedOpenApiContract(),
    ]);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.equal(loadCalls, 2, "concurrent calls must share one in-flight OpenAPI read");

    // Verify reading sparkray://contract/openapi through two separate MCP server instances does NOT re-read disk!
    for (let i = 0; i < 2; i += 1) {
      const handler = createMcpHandler(
        createSparkRayMcpFactory({
          client: new SparkRayClient({
            apiKey: "sk-sr-openapi-memo",
            apiBaseUrl: "http://127.0.0.1:4040/api/v1",
            serviceBaseUrl: "http://127.0.0.1:4040",
            fetch: () => Promise.reject(new Error("no network")),
          }),
          stateSecret: STATE_SECRET,
        }),
        { legacy: "stateless", responseMode: "auto" },
      );
      const client = new Client(
        { name: `openapi-test-${i}`, version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL("http://sparkray-mcp.test/mcp"), {
            fetch: (url, init) => handler.fetch(new Request(url, init)),
          }),
        );
        const resource = await client.readResource({ uri: "sparkray://contract/openapi" });
        assert.match(JSON.stringify(resource.contents), /SparkRay Test/);
      } finally {
        await client.close();
        await handler.close();
      }
    }
    assert.equal(loadCalls, 2, "multiple MCP server instances must reuse memoized OpenAPI contract");
  } finally {
    _setOpenApiContractLoaderForTests();
  }
});

void test("HTTP server keepAliveTimeout/headersTimeout hardening and SIGTERM /healthz 503 draining", async () => {
  // 1. Hosted server timeouts & SIGTERM draining before close.
  let releaseSlowTool: (() => void) | undefined;
  const { handle } = await startHostedForTest(
    async (req) => {
      if (req.url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [] });
      }
      if (req.url.pathname === "/api/v1/chat/credit") {
        await new Promise<void>((resolve) => {
          releaseSlowTool = resolve;
        });
        return envelope({ balance: "10.00", available: "10.00", held: "0.00", currency: "USD" });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  );

  const fakeSignals = new EventEmitter();
  let detach: (() => void) | undefined;
  try {
    assert.equal(handle.server.keepAliveTimeout, 65_000);
    assert.equal(handle.server.headersTimeout, 66_000);
    assert.ok(handle.server.headersTimeout > handle.server.keepAliveTimeout);
    assert.ok(handle.server.requestTimeout >= 70_000);

    // Healthy before SIGTERM.
    const before = await fetch(new URL("/healthz", handle.url));
    assert.equal(before.status, 200);
    assert.deepEqual(await before.json(), { ok: true, service: "sparkray-mcp", mode: "hosted" });

    // Start an in-flight balance call so we can verify it completes during draining.
    const inflightPromise = fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: "Bearer sk-sr-drain-test",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sparkray_balance_get", arguments: {} },
      }),
    });

    while (!releaseSlowTool) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Install graceful shutdown with a 60ms drain window and emit SIGTERM.
    const closedPromise = new Promise<void>((resolve) => {
      handle.server.once("close", () => resolve());
    });
    detach = installGracefulShutdown(handle, {
      signals: fakeSignals as unknown as NodeJS.Process,
      drainDelayMs: 60,
    });
    fakeSignals.emit("SIGTERM");

    // Immediately after SIGTERM, /healthz MUST return 503 draining!
    const drainingRes = await fetch(new URL("/healthz", handle.url));
    assert.equal(drainingRes.status, 503);
    assert.deepEqual(await drainingRes.json(), {
      ok: false,
      draining: true,
      service: "sparkray-mcp",
      mode: "hosted",
    });

    // Release the in-flight request and confirm it finishes cleanly before graceful close!
    releaseSlowTool();
    const inflightRes = await inflightPromise;
    assert.equal(inflightRes.status, 200);
    const bodyText = await inflightRes.text();
    assert.match(bodyText, /10\.00/);

    // Confirm SIGTERM automatically closes the server after the drain window.
    await closedPromise;
  } finally {
    detach?.();
    if (handle.server.listening) {
      await handle.close().catch(() => undefined);
    }
  }

  // 2. Local/remote HTTP server also enforces keepAliveTimeout/headersTimeout and draining /healthz.
  const httpHandle = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    token: "mcp_http_drain_test_token_0123456789abcdef",
    stateSecret: STATE_SECRET,
    onError: () => undefined,
  });
  try {
    assert.equal(httpHandle.server.keepAliveTimeout, 65_000);
    assert.equal(httpHandle.server.headersTimeout, 66_000);
    const okHealth = await fetch(new URL("/healthz", httpHandle.url));
    assert.equal(okHealth.status, 200);
    httpHandle.beginDrain();
    const drainHealth = await fetch(new URL("/healthz", httpHandle.url));
    assert.equal(drainHealth.status, 503);
    assert.deepEqual(await drainHealth.json(), {
      ok: false,
      draining: true,
      service: "sparkray-mcp",
      mode: "local",
    });
  } finally {
    await httpHandle.close();
  }
});

void test("sparkray_service_status reflects public /readyz returning 200 (ready) and 503 (degraded)", async () => {
  let readyStatus = 200;
  const fetchImpl: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/healthz")) {
      return Promise.resolve(Response.json({ status: "ok" }, { status: 200 }));
    }
    if (url.endsWith("/readyz")) {
      return Promise.resolve(
        Response.json(
          readyStatus === 200
            ? { status: "ready", db: "ok" }
            : { status: "degraded", db: "unreachable" },
          { status: readyStatus },
        ),
      );
    }
    return Promise.reject(new Error(`unexpected URL ${url}`));
  };

  const handler = createMcpHandler(
    createSparkRayMcpFactory({
      client: new SparkRayClient({
        apiKey: "sk-sr-status-test",
        apiBaseUrl: "http://127.0.0.1:4030/api/v1",
        serviceBaseUrl: "http://127.0.0.1:4030",
        fetch: fetchImpl,
        maxRetries: 0,
      }),
      stateSecret: STATE_SECRET,
    }),
    { legacy: "stateless", responseMode: "auto" },
  );
  const client = new Client(
    { name: "readyz-status-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://sparkray-mcp.test/mcp"), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }),
    );

    const tools = await client.listTools();
    const statusTool = tools.tools.find((t) => t.name === "sparkray_service_status");
    assert.ok(statusTool);
    assert.match(statusTool.description ?? "", /api\.sparkray\.ai.*\/readyz.*200.*503/i);
    assert.equal(
      (statusTool.description ?? "").includes("answers 404 by design"),
      false,
      "stale claim that public /readyz answers 404 by design should be removed",
    );

    const ready = await client.callTool({ name: "sparkray_service_status", arguments: {} });
    assert.equal(ready.isError, undefined);
    const readyBody = (
      ready.structuredContent as {
        result: { operational: boolean; readiness: { ok: boolean; status: number } };
      }
    ).result;
    assert.equal(readyBody.operational, true);
    assert.equal(readyBody.readiness.status, 200);
    assert.equal(readyBody.readiness.ok, true);

    readyStatus = 503;
    const degraded = await client.callTool({ name: "sparkray_service_status", arguments: {} });
    assert.equal(degraded.isError, undefined);
    const degradedBody = (
      degraded.structuredContent as {
        result: { operational: boolean; readiness: { ok: boolean; status: number } };
      }
    ).result;
    assert.equal(degradedBody.operational, false);
    assert.equal(degradedBody.readiness.status, 503);
    assert.equal(degradedBody.readiness.ok, false);
  } finally {
    await client.close();
    await handler.close();
  }
});
