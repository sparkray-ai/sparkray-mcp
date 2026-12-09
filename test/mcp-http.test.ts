import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { resolveUpstreamUrls, startHttpServer } from "../src/mcp/http.js";

const token = "mcp_http_token_0123456789abcdef0123456789";

void test("resolveUpstreamUrls appends /api/v1 for origin-only internal URLs", () => {
  assert.deepEqual(resolveUpstreamUrls("http://sparkray-api.internal:8080", undefined), {
    apiBaseUrl: "http://sparkray-api.internal:8080/api/v1",
    serviceBaseUrl: "http://sparkray-api.internal:8080",
  });
  assert.deepEqual(resolveUpstreamUrls("https://api.sparkray.ai/api/v1", "https://api.sparkray.ai"), {
    apiBaseUrl: "https://api.sparkray.ai/api/v1",
    serviceBaseUrl: "https://api.sparkray.ai",
  });
});

void test("MCP HTTP refuses remote binding when remoteMode is off and refuses weak or reused tokens", async () => {
  await assert.rejects(
    startHttpServer({ host: "0.0.0.0", port: 0, token }),
    /remote MCP HTTP is disabled/,
  );
  await assert.rejects(startHttpServer({ port: 0, token: "short" }), /at least 32 bytes/);
  await assert.rejects(
    startHttpServer({ port: 0, token, clientOptions: { apiKey: token } }),
    /must be separate from SPARKRAY_API_KEY/,
  );
});

function chunkedPost(
  url: string,
  authorization: string,
  body: Buffer,
): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
        "Transfer-Encoding": "chunked",
      },
    });
    outgoing.once("error", reject);
    outgoing.once("response", (incoming) => {
      incoming.resume();
      incoming.once("end", () => resolve(incoming.statusCode));
    });
    outgoing.end(body);
  });
}

void test("loopback MCP HTTP enforces auth and completes a modern handshake", async () => {
  const handle = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    token,
    clientOptions: {
      apiKey: "sk-sr-http-local",
      apiBaseUrl: "http://127.0.0.1:4040/api/v1",
      serviceBaseUrl: "http://127.0.0.1:4040",
      fetch: () => Promise.reject(new Error("API should not be called by discovery")),
    },
    stateSecret: "abcdef0123456789abcdef0123456789",
    onError: () => undefined,
  });
  const client = new Client(
    { name: "sparkray-http-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    const healthUrl = new URL("/healthz", handle.url);
    const health = await fetch(healthUrl);
    assert.equal(health.status, 200);

    const unauthorized = await fetch(handle.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get("www-authenticate") ?? "", /^Bearer/);

    const badOrigin = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: "{}",
    });
    assert.equal(badOrigin.status, 403);

    const oversized = await chunkedPost(
      handle.url,
      `Bearer ${token}`,
      Buffer.alloc(2 * 1_024 * 1_024 + 1, 0x20),
    );
    assert.equal(oversized, 413);

    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      authProvider: { token: () => Promise.resolve(token) },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 22);
    assert.ok(tools.tools.some((tool) => tool.name === "sparkray_usage_get"));
    assert.ok(tools.tools.some((tool) => tool.name === "sparkray_tasks_list"));
    assert.ok(tools.tools.some((tool) => tool.name === "sparkray_task_create"));
  } finally {
    await client.close();
    await handle.close();
  }
});

void test("remote Streamable HTTP mode authenticates per-caller API key and blocks local disk uploads", async () => {
  const seenAuthHeaders: string[] = [];
  const handle = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    remoteMode: true,
    clientOptions: {
      apiBaseUrl: "http://sparkray-api.internal:8080",
      fetch: (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth) seenAuthHeaders.push(auth);
        return Promise.resolve(
          Response.json({
            code: 200,
            msg: "ok",
            request_id: "req_remote_1",
            data: { available: "42.00", held: "0.00", total: "42.00" },
          }),
        );
      },
    },
    stateSecret: "remote_secret_0123456789abcdef0123456789",
    onError: () => undefined,
  });
  const client = new Client(
    { name: "sparkray-remote-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    const health = await fetch(new URL("/healthz", handle.url));
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { ok: boolean; mode: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.mode, "remote");

    const root = await fetch(new URL("/", handle.url));
    assert.equal(root.status, 200);
    const rootBody = (await root.json()) as { endpoint: string };
    assert.equal(rootBody.endpoint, "https://mcp.sparkray.ai/mcp");

    const missingAuth = await fetch(handle.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(missingAuth.status, 401);

    const callerKey = "sk-sr-remote-caller-key";
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      authProvider: { token: () => Promise.resolve(callerKey) },
    });
    await client.connect(transport);

    const balance = await client.callTool({ name: "sparkray_balance_get", arguments: {} });
    assert.equal(balance.isError, undefined);
    assert.deepEqual(seenAuthHeaders, [`Bearer ${callerKey}`]);

    const uploadBlocked = await client.callTool({
      name: "sparkray_upload_file",
      arguments: { path: "/etc/hosts" },
    });
    assert.equal(uploadBlocked.isError, true);
  } finally {
    await client.close();
    await handle.close();
  }
});
