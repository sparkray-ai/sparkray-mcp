import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { startHostedHttpServer, type SparkRayMcpHostedHandle } from "../src/mcp/hosted.js";

const INTERNAL_SECRET = "sparkray_internal_secret_0123456789abcdef0123456789";
const STATE_SECRET = "sparkray_state_secret_fedcba9876543210fedcba9876543210";
const RESOURCE_URI = "https://mcp.sparkray.ai/mcp";
const ISSUER = "https://api.sparkray.ai";
const API_BASE = "https://api.sparkray.ai";

interface SeenCall {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

function envelope(data: unknown, status = 200): Response {
  return Response.json(
    { code: 200, msg: status === 202 ? "accepted" : "success", data, request_id: "req_hosted" },
    { status },
  );
}

async function startTestHosted(
  handler: (call: SeenCall) => Response | Promise<Response>,
  extra: Partial<Parameters<typeof startHostedHttpServer>[0]> = {},
): Promise<{ handle: SparkRayMcpHostedHandle; seen: SeenCall[] }> {
  const seen: SeenCall[] = [];
  const internalFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const call: SeenCall = {
      method,
      url,
      headers: new Headers(init?.headers),
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined,
    };
    seen.push(call);
    return handler(call);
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
  return { handle, seen };
}

void test("hosted MCP serves RFC 9728 protected resource metadata, healthz, icons, and 401 WWW-Authenticate", async () => {
  const { handle } = await startTestHosted(() => Response.json({ active: false }));
  try {
    assert.equal(handle.resourceMetadataUrl, "https://mcp.sparkray.ai/.well-known/oauth-protected-resource");

    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await fetch(new URL(path, handle.url));
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.resource, RESOURCE_URI);
      assert.deepEqual(body.authorization_servers, [ISSUER]);
      assert.equal(body.resource_name, "SparkRay MCP");
      assert.equal(body.resource_documentation, "https://sparkray.ai/docs/mcp");
    }

    const health = await fetch(new URL("/healthz", handle.url));
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: "sparkray-mcp", mode: "hosted" });

    const favicon = await fetch(new URL("/favicon.ico", handle.url), { redirect: "manual" });
    assert.equal(favicon.status, 302);
    assert.equal(favicon.headers.get("location"), "https://sparkray.ai/icon.png");

    // Unauthenticated POST returns RFC 9728 WWW-Authenticate pointing to resource_metadata.
    const unauth = await fetch(handle.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers.get("www-authenticate"),
      'Bearer resource_metadata="https://mcp.sparkray.ai/.well-known/oauth-protected-resource", scope="mcp:use"',
    );

    // Query-string tokens are forbidden (OAuth 2.1).
    const queryTok = await fetch(`${handle.url}?access_token=secret`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(queryTok.status, 401);
    assert.match(queryTok.headers.get("www-authenticate") ?? "", /invalid_request/);
  } finally {
    await handle.close();
  }
});

void test("hosted MCP OAuth 2.1 Bearer authenticates via introspect, injects Act-As headers, gates capabilities, and advertises SparkRay serverInfo", async () => {
  const { handle, seen } = await startTestHosted((call) => {
    if (call.url.pathname === "/internal/v1/mcp/introspect") {
      assert.equal(call.headers.get("x-sparkray-mcp-internal-auth"), INTERNAL_SECRET);
      if (call.body?.token === "tok_expired") {
        return envelope({ active: false, inactiveReason: "expired" });
      }
      if (call.body?.token === "tok_wrong_aud") {
        return envelope({
          active: true,
          userId: "usr_1",
          connectionId: "conn_1",
          connectorKeyId: "key_conn_1",
          aud: "https://other.example/mcp",
          iss: ISSUER,
        });
      }
      if (call.body?.token === "tok_valid") {
        return envelope({
          active: true,
          userId: "usr_1",
          connectionId: "conn_1",
          connectorKeyId: "key_conn_1",
          aud: RESOURCE_URI,
          iss: ISSUER,
          capabilities: ["run_models", "read_tasks", "read_balance", "read_assets"],
          highCostConfirmThresholdUsd: "2",
        });
      }
      return envelope({ active: false });
    }
    if (call.url.pathname === "/api/v1/chat/credit") {
      // Must NEVER forward Bearer OAuth token; must carry Act-As headers instead.
      assert.equal(call.headers.get("authorization"), null);
      assert.equal(call.headers.get("x-sparkray-mcp-internal-auth"), INTERNAL_SECRET);
      assert.equal(call.headers.get("x-sparkray-act-as-key"), "key_conn_1");
      assert.equal(call.headers.get("x-sparkray-mcp-connection"), "conn_1");
      return envelope({ balance: "25.00", available: "25.00", held: "0.00", currency: "USD" });
    }
    if (call.url.pathname === "/api/v1/assets/usage") {
      assert.equal(call.headers.get("x-sparkray-act-as-key"), "key_conn_1");
      return envelope({
        tier: "standard",
        usage: { count: 2, bytes: 1024 },
        limits: { maxCount: 100, maxBytes: 104857600 },
        full: false,
      });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  });

  const client = new Client(
    { name: "hosted-oauth-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    // Expired token -> 401 invalid_token with RFC 9728 header.
    const expiredRes = await fetch(handle.url, {
      method: "POST",
      headers: { Authorization: "Bearer tok_expired", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(expiredRes.status, 401);
    assert.match(expiredRes.headers.get("www-authenticate") ?? "", /invalid_token/);

    // Audience mismatch fails closed.
    const wrongAudRes = await fetch(handle.url, {
      method: "POST",
      headers: { Authorization: "Bearer tok_wrong_aud", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(wrongAudRes.status, 401);

    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      authProvider: { token: () => Promise.resolve("tok_valid") },
    });
    await client.connect(transport);

    const serverInfo = client.getServerVersion() as {
      name?: string;
      title?: string;
      websiteUrl?: string;
      icons?: Array<{ src: string }>;
    };
    assert.equal(serverInfo?.name, "sparkray");
    assert.equal(serverInfo?.title, "SparkRay");
    assert.equal(serverInfo?.websiteUrl, "https://sparkray.ai");
    assert.equal(serverInfo?.icons?.[0]?.src, "https://sparkray.ai/icon.png");

    const { tools } = await client.listTools();
    const names = new Set(tools.map((t) => t.name));
    assert.equal(names.has("sparkray_upload_file"), false, "local upload must be absent in hosted mode");
    assert.equal(names.has("sparkray_task_purge"), false, "purge_tasks not granted");
    assert.equal(names.has("sparkray_asset_save"), false, "manage_assets not granted");
    assert.equal(names.has("sparkray_balance_get"), true);
    assert.equal(names.has("sparkray_assets_usage_get"), true);
    assert.equal(names.has("sparkray_characters_list"), true);
    assert.equal(names.has("sparkray_character_get"), true);

    const bal = await client.callTool({ name: "sparkray_balance_get", arguments: {} });
    assert.equal(bal.isError, undefined);
    assert.equal((bal.structuredContent as { result: { available: string } }).result.available, "25.00");

    const usage = await client.callTool({ name: "sparkray_assets_usage_get", arguments: {} });
    assert.equal(usage.isError, undefined);
    assert.equal((usage.structuredContent as { result: { tier: string } }).result.tier, "standard");
    assert.ok(seen.some((c) => c.url.pathname === "/internal/v1/mcp/introspect"));
  } finally {
    await client.close();
    await handle.close();
  }
});

void test("dual-mode auth: direct sk-sr-... API key Bearer bypasses OAuth introspect and authenticates cleanly", async () => {
  const { handle, seen } = await startTestHosted((call) => {
    if (call.url.pathname === "/v1/models") {
      const auth = call.headers.get("authorization");
      if (auth === "Bearer sk-sr-direct-valid") {
        return Response.json({ object: "list", data: [] });
      }
      if (auth === "Bearer sk-sr-direct-blocked") {
        return Response.json({ error: { message: "ip blocked" } }, { status: 403 });
      }
      return Response.json({ error: { message: "invalid api key" } }, { status: 401 });
    }
    if (call.url.pathname === "/api/v1/chat/credit") {
      assert.equal(call.headers.get("authorization"), "Bearer sk-sr-direct-valid");
      assert.equal(call.headers.get("x-sparkray-mcp-internal-auth"), null);
      return envelope({ balance: "99.50", available: "99.50", held: "0.00", currency: "USD" });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  });

  const client = new Client(
    { name: "direct-apikey-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    // Bad sk-sr- key -> 401 with RFC 9728 WWW-Authenticate.
    const badRes = await fetch(handle.url, {
      method: "POST",
      headers: { Authorization: "Bearer sk-sr-invalid", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(badRes.status, 401);
    assert.match(badRes.headers.get("www-authenticate") ?? "", /resource_metadata/);

    // IP-blocked sk-sr- key -> 403.
    const blockedRes = await fetch(handle.url, {
      method: "POST",
      headers: { Authorization: "Bearer sk-sr-direct-blocked", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(blockedRes.status, 403);

    // Valid sk-sr- key -> full hosted MCP without OAuth!
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      authProvider: { token: () => Promise.resolve("sk-sr-direct-valid") },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 22, "23 tools minus local-only sparkray_upload_file");
    assert.equal(tools.some((t) => t.name === "sparkray_upload_file"), false);

    // Local path is omitted from sparkray_asset_save schema in hosted mode.
    const assetSave = tools.find((t) => t.name === "sparkray_asset_save")!;
    const assetSaveProps = Object.keys((assetSave.inputSchema as { properties: object }).properties);
    assert.equal(assetSaveProps.includes("path"), false);

    const bal = await client.callTool({ name: "sparkray_balance_get", arguments: {} });
    assert.equal(bal.isError, undefined);
    assert.equal((bal.structuredContent as { result: { available: string } }).result.available, "99.50");
    assert.equal(
      seen.some((c) => c.url.pathname === "/internal/v1/mcp/introspect"),
      false,
      "direct sk-sr- API keys must not call OAuth introspect",
    );
  } finally {
    await client.close();
    await handle.close();
  }
});

void test("hosted Layer-3 high-cost spend confirmation works via confirmation_token and URL elicitation, including quote-bound retries", async () => {
  let approved = false;
  let confirmCounter = 0;
  let lastCreatedFingerprint = "";
  const createdRequests: Array<Record<string, unknown>> = [];

  const { handle } = await startTestHosted((call) => {
    if (call.url.pathname === "/internal/v1/mcp/introspect") {
      return envelope({
        active: true,
        userId: "usr_high",
        connectionId: "conn_high",
        connectorKeyId: "key_high",
        aud: RESOURCE_URI,
        iss: ISSUER,
        capabilities: ["run_models", "read_tasks", "read_balance"],
        highCostConfirmThresholdUsd: "2",
      });
    }
    if (call.url.pathname === "/api/v1/jobs/quote") {
      return envelope({
        model: "bytedance/seedance-2.5/text-to-video",
        amountUsd: "3.50",
        maxAmountUsd: "4.00",
        currency: "USD",
        unit: "per_second",
        quantity: "10",
      });
    }
    if (call.url.pathname === "/internal/v1/mcp/confirmations") {
      confirmCounter += 1;
      const id = `conf_${confirmCounter}`;
      lastCreatedFingerprint = String(call.body?.requestFingerprint ?? "");
      return envelope({
        confirmationId: id,
        confirmUrl: `https://sparkray.ai/oauth/confirm-spend/${id}`,
        status: "pending",
        expiresAt: "2026-12-16T00:00:00Z",
      });
    }
    if (call.url.pathname.startsWith("/internal/v1/mcp/confirmations/") && call.url.pathname.endsWith("/consume")) {
      if (!approved) {
        return Response.json({ msg: "still waiting for user approval" }, { status: 409 });
      }
      if (call.body?.requestFingerprint !== lastCreatedFingerprint) {
        return Response.json({ msg: "fingerprint mismatch" }, { status: 409 });
      }
      return envelope({ consumed: true, confirmationId: `conf_${confirmCounter}`, status: "consumed" });
    }
    if (call.url.pathname === "/v1/tasks" && call.method === "POST") {
      createdRequests.push(call.body ?? {});
      return Response.json(
        {
          taskId: "sr_high_1",
          model: "bytedance/seedance-2.5/text-to-video",
          state: "queued",
          estimatedCost: String(call.body?.expectedCost),
        },
        { status: 202 },
      );
    }
    if (call.url.pathname === "/v1/tasks/sr_failed_1") {
      return Response.json({
        taskId: "sr_failed_1",
        model: "bytedance/seedance-2.5/text-to-video",
        state: "failed",
        input: { prompt: "sunset over ocean", duration: 10 },
        cost: "0",
        settled: true,
      });
    }
    if (call.url.pathname === "/api/v1/jobs/retry") {
      createdRequests.push(call.body ?? {});
      return envelope({
        taskId: "sr_retry_high_1",
        sourceTaskId: "sr_failed_1",
        state: "queued",
        estimatedCost: String(call.body?.expectedCost),
      });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  });

  // 1. Client without URL elicitation -> confirmation_token fallback flow.
  const plainClient = new Client(
    { name: "plain-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  // 2. Client with URL elicitation -> elicitUrl flow for quote-bound retry.
  const elicitedUrls: string[] = [];
  const urlClient = new Client(
    { name: "url-elicit-client", version: "1.0.0" },
    {
      capabilities: { elicitation: { url: {} } },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: true, maxRounds: 3 },
    },
  );
  urlClient.setRequestHandler("elicitation/create", (request) => {
    if (request.params.mode === "url") {
      elicitedUrls.push(request.params.url);
      approved = true; // User opens sparkray.ai/oauth/confirm-spend/:id and clicks Approve.
    }
    return { action: "accept" };
  });

  try {
    await plainClient.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        authProvider: { token: () => Promise.resolve("tok_high") },
      }),
    );

    const first = await plainClient.callTool({
      name: "sparkray_task_create",
      arguments: {
        model: "bytedance/seedance-2.5/text-to-video",
        input: { prompt: "ocean", duration: 10 },
        maxCostUsd: "10", // Even with maxCostUsd, Layer-3 web confirm cannot be bypassed!
      },
    });
    assert.equal(first.isError, true);
    const firstPayload = JSON.parse((first.content[0] as { text: string }).text) as Record<string, unknown>;
    assert.equal(firstPayload.code, "web_confirmation_required");
    assert.equal(firstPayload.confirmUrl, "https://sparkray.ai/oauth/confirm-spend/conf_1");
    assert.equal(typeof firstPayload.confirmation_token, "string");
    assert.equal(createdRequests.length, 0);

    // Calling back before approval -> web_confirmation_not_approved.
    const unapproved = await plainClient.callTool({
      name: "sparkray_task_create",
      arguments: {
        model: "bytedance/seedance-2.5/text-to-video",
        input: { prompt: "ocean", duration: 10 },
        maxCostUsd: "10",
        confirmation_token: String(firstPayload.confirmation_token),
      },
    });
    assert.equal(unapproved.isError, true);
    assert.equal(
      (JSON.parse((unapproved.content[0] as { text: string }).text) as Record<string, unknown>).code,
      "web_confirmation_not_approved",
    );

    // User approves on sparkray.ai -> calling back succeeds with web_confirmation!
    approved = true;
    const confirmed = await plainClient.callTool({
      name: "sparkray_task_create",
      arguments: {
        model: "bytedance/seedance-2.5/text-to-video",
        input: { prompt: "ocean", duration: 10 },
        maxCostUsd: "10",
        confirmation_token: String(firstPayload.confirmation_token),
      },
    });
    assert.equal(confirmed.isError, undefined, JSON.stringify(confirmed.content));
    const createdResult = (confirmed.structuredContent as { result: Record<string, unknown> }).result;
    assert.equal(createdResult.confirmedBy, "web_confirmation");
    assert.equal(createdResult.confirmationId, "conf_1");
    assert.equal(createdRequests[0]?.expectedCost, "3.50");

    // Now test quote-bound high-cost retry via URL elicitation!
    approved = false;
    await urlClient.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        authProvider: { token: () => Promise.resolve("tok_high") },
      }),
    );
    const retried = await urlClient.callTool({
      name: "sparkray_task_retry",
      arguments: { taskId: "sr_failed_1" },
    });
    assert.equal(retried.isError, undefined, JSON.stringify(retried.content));
    assert.deepEqual(elicitedUrls, ["https://sparkray.ai/oauth/confirm-spend/conf_2"]);
    const retryResult = (retried.structuredContent as { result: Record<string, unknown> }).result;
    assert.equal(retryResult.confirmedBy, "web_confirmation");
    assert.equal(retryResult.confirmationId, "conf_2");
    assert.equal(createdRequests[1]?.expectedCost, "3.50");
  } finally {
    await plainClient.close();
    await urlClient.close();
    await handle.close();
  }
});

void test("hosted MCP streams SSE keepalive comments on slow tool calls and emits task_wait progress heartbeats", async () => {
  let polls = 0;
  const { handle } = await startTestHosted(
    async (call) => {
      if (call.url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [] });
      }
      if (call.url.pathname === "/v1/tasks/sr_wait_1") {
        polls += 1;
        await new Promise((r) => setTimeout(r, 90));
        return Response.json({
          taskId: "sr_wait_1",
          model: "family/model",
          state: polls >= 2 ? "succeeded" : "running",
          cost: "0.05",
          settled: polls >= 2,
          output: polls >= 2 ? { images: [{ key: "out/1.png", url: "https://files.example/1.png", mime: "image/png" }] } : undefined,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
    { sseKeepAliveMs: 35, progressHeartbeatMs: 35 },
  );

  try {
    // Raw SSE check: tools/call with Accept: text/event-stream receives `: keepalive` comment frames and progress notifications!
    const rawRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: "Bearer sk-sr-sse-test",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "sparkray_task_wait",
          arguments: { taskId: "sr_wait_1", intervalSeconds: 1, timeoutSeconds: 5 },
          _meta: { progressToken: "prog_1" },
        },
      }),
    });
    assert.equal(rawRes.status, 200);
    assert.match(rawRes.headers.get("content-type") ?? "", /text\/event-stream/);
    const sseText = await rawRes.text();
    assert.ok(sseText.includes(": keepalive"), `expected SSE keepalive comment in:\n${sseText}`);
    assert.ok(
      sseText.includes("notifications/progress"),
      `expected progress notification in:\n${sseText}`,
    );
    assert.ok(sseText.includes("sr_wait_1"));
    assert.ok(sseText.includes("resource_link"), "completed task output attaches clickable resource_link");
  } finally {
    await handle.close();
  }
});
