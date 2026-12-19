import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SparkRayClient } from "@sparkray/sdk";

import { createSparkRayMcpFactory, SPARKRAY_MCP_TOOLS } from "../src/mcp/server.js";

const ASSET_TOOLS = [
  "sparkray_assets_list",
  "sparkray_assets_usage_get",
  "sparkray_characters_list",
  "sparkray_character_get",
  "sparkray_asset_save",
  "sparkray_asset_rename",
  "sparkray_asset_delete",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

function recorder(responses: Array<Response | ((call: Call) => Response)>): {
  calls: Call[];
  fetch: typeof fetch;
} {
  const calls: Call[] = [];
  const implementation: typeof fetch = (input, init) => {
    const raw = init?.body;
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(String(input instanceof Request ? input.url : input)),
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    };
    calls.push(call);
    const next = responses.shift();
    if (!next) return Promise.reject(new Error(`unexpected request to ${call.url.href}`));
    return Promise.resolve(typeof next === "function" ? next(call) : next);
  };
  return { calls, fetch: implementation };
}

function envelope(data: unknown): Response {
  return Response.json({ code: 200, msg: "success", data, request_id: "req_mcp_asset" });
}

function failure(status: number, reason?: string): Response {
  return Response.json(
    {
      code: status,
      msg: "refused by the asset library",
      request_id: "req_mcp_fail",
      ...(reason === undefined ? {} : { data: { reason } }),
    },
    { status },
  );
}

function asset(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    uri: `sparkray://a/${id}`,
    name: "Hero portrait",
    kind: "image",
    contentType: "image/png",
    bytes: 1843201,
    source: "task_output",
    sourceId: "sr_1",
    createdAt: "2026-10-11T08:20:11Z",
    updatedAt: "2026-10-11T08:20:11Z",
    url: "https://preview.example/private",
    favorite: false,
    tags: [],
    model: "family/model",
    ...overrides,
  };
}

async function connect(
  fetchImplementation: typeof fetch,
  confirmation: "accept" | "decline" = "accept",
  messages: string[] = [],
  maxRetries = 0,
) {
  const handler = createMcpHandler(
    createSparkRayMcpFactory({
      client: new SparkRayClient({
        apiKey: "sk-sr-test_0000",
        apiBaseUrl: "http://127.0.0.1:4031/api/v1",
        serviceBaseUrl: "http://127.0.0.1:4031",
        fetch: fetchImplementation,
        maxRetries,
        sleep: () => Promise.resolve(),
      }),
      stateSecret: "0123456789abcdef0123456789abcdef",
    }),
    { legacy: "stateless", responseMode: "auto" },
  );
  const client = new Client(
    { name: "sparkray-devkit-asset-test", version: "1.0.0" },
    {
      capabilities: { elicitation: {} },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: true, maxRounds: 3 },
    },
  );
  client.setRequestHandler("elicitation/create", (request) => {
    if (request.params.mode === "form") messages.push(request.params.message);
    return confirmation === "accept"
      ? { action: "accept", content: { confirm: true } }
      : { action: "decline" };
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://sparkray-mcp.test/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

void test("all asset and character tools are registered with honest annotations", async () => {
  const connection = await connect(recorder([]).fetch);
  try {
    const { tools } = await connection.client.listTools();
    for (const name of ASSET_TOOLS) assert.ok((SPARKRAY_MCP_TOOLS as readonly string[]).includes(name));
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.get("sparkray_assets_list")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("sparkray_assets_usage_get")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("sparkray_characters_list")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("sparkray_character_get")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("sparkray_asset_save")?.annotations?.readOnlyHint, false);
    assert.equal(byName.get("sparkray_asset_delete")?.annotations?.destructiveHint, true);
    assert.equal(byName.get("sparkray_asset_rename")?.annotations?.destructiveHint, false);
    assert.match(byName.get("sparkray_assets_list")?.description ?? "", /sparkray:\/\/a\//);
  } finally {
    await connection.close();
  }
});

void test("assets_usage_get, characters_list and character_get call the library endpoints", async () => {
  const character = {
    id: "ent_1",
    kind: "character",
    name: "Nova",
    note: "Lead character",
    coverAssetId: "ast_1",
    cover: asset("ast_1"),
    assets: [asset("ast_1")],
    count: 1,
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
  };
  const api = recorder([
    envelope({
      tier: { id: "starter", name: "Starter", minTopupUsd: "10", maxBytes: 524288000, maxCount: 200, maxFileBytes: 52428800 },
      usage: { count: 3, bytes: 2048000 },
      limits: { maxCount: 200, maxBytes: 524288000 },
      full: false,
      nextTier: null,
      tiers: [],
      dailyCreateLimit: 50,
      createdToday: 2,
    }),
    envelope({ items: [character, { ...character, id: "ent_2", assets: [] }], nextCursor: "cur_ent_2" }),
    envelope(character),
  ]);
  const connection = await connect(api.fetch);
  try {
    const usage = await connection.client.callTool({
      name: "sparkray_assets_usage_get",
      arguments: {},
    });
    assert.equal(usage.isError, undefined, text(usage));
    assert.equal(api.calls[0]?.url.pathname, "/api/v1/assets/usage");
    assert.equal(
      (usage.structuredContent as { result: { dailyCreateLimit: number } }).result.dailyCreateLimit,
      50,
    );

    const chars = await connection.client.callTool({
      name: "sparkray_characters_list",
      arguments: { assetId: "sparkray://a/ast_1", limit: 10 },
    });
    assert.equal(chars.isError, undefined, text(chars));
    assert.equal(api.calls[1]?.url.pathname, "/api/v1/assets/entities");
    assert.equal(api.calls[1]?.url.searchParams.get("kind"), "character");
    assert.equal(api.calls[1]?.url.searchParams.get("limit"), "10");
    assert.equal(
      (chars.structuredContent as { result: { items: Array<{ id: string }> } }).result.items[0]?.id,
      "ent_1",
    );

    assert.equal((chars.structuredContent as { result: { items: unknown[] } }).result.items.length, 1);
    const one = await connection.client.callTool({
      name: "sparkray_character_get",
      arguments: { characterId: "ent_1" },
    });
    assert.equal(one.isError, undefined, text(one));
    assert.equal(api.calls[2]?.url.pathname, "/api/v1/assets/entities/ent_1");
    assert.equal((one.structuredContent as { result: { name: string } }).result.name, "Nova");
  } finally {
    await connection.close();
  }
});

void test("assets_list maps its filters onto the API and returns every item", async () => {
  const api = recorder([
    envelope({
      items: [asset("ast_1")],
      usage: { count: 1, bytes: 1843201 },
      limits: { maxCount: 100, maxBytes: 1, maxFileBytes: 1, nameMaxChars: 120 },
      nextCursor: null,
    }),
  ]);
  const connection = await connect(api.fetch);
  try {
    const result = await connection.client.callTool({
      name: "sparkray_assets_list",
      arguments: { kind: "image", source: "task_output", query: "hero", favorite: true, sort: "name" },
    });
    assert.equal(result.isError, undefined, text(result));
    const url = api.calls[0]!.url;
    assert.equal(url.pathname, "/api/v1/assets");
    assert.equal(url.searchParams.get("kind"), "image");
    assert.equal(url.searchParams.get("source"), "task_output");
    assert.equal(url.searchParams.get("q"), "hero");
    assert.equal(url.searchParams.get("favorite"), "true");
    assert.equal(url.searchParams.get("sort"), "name");
    const listed = (result.structuredContent as { result: { items: Array<{ uri: string }> } }).result;
    assert.equal(listed.items[0]?.uri, "sparkray://a/ast_1");
  } finally {
    await connection.close();
  }
});

void test("asset_save from a task output sends the output key and an idempotency key", async () => {
  const api = recorder([envelope(asset("ast_2"))]);
  const connection = await connect(api.fetch);
  try {
    const result = await connection.client.callTool({
      name: "sparkray_asset_save",
      arguments: { taskId: "sr_1", key: "out/1.png", name: "Hero" },
    });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(api.calls[0]?.method, "POST");
    assert.equal(api.calls[0]?.url.pathname, "/api/v1/assets");
    assert.deepEqual(api.calls[0]?.body, { source: "task_output", taskId: "sr_1", key: "out/1.png", name: "Hero" });
    assert.match(api.calls[0]?.headers.get("idempotency-key") ?? "", UUID);
  } finally {
    await connection.close();
  }
});

void test("asset_save refuses an ambiguous or removed source before calling the API", async () => {
  const api = recorder([]);
  const connection = await connect(api.fetch);
  try {
    const both = await connection.client.callTool({
      name: "sparkray_asset_save",
      arguments: { taskId: "sr_1", fileId: "fil_1" },
    });
    assert.equal(both.isError, true);
    const keyOnly = await connection.client.callTool({
      name: "sparkray_asset_save",
      arguments: { fileId: "fil_1", key: "out/1.png" },
    });
    assert.equal(keyOnly.isError, true);
    let urlRefused = false;
    try {
      const result = await connection.client.callTool({
        name: "sparkray_asset_save",
        arguments: { url: "https://example.com/a.png" },
      });
      urlRefused = result.isError === true;
    } catch {
      urlRefused = true;
    }
    assert.equal(urlRefused, true, "saving from a URL is not in the contract");
    assert.equal(api.calls.length, 0);
  } finally {
    await connection.close();
  }
});

void test("asset_rename sends a PATCH with the new name", async () => {
  const api = recorder([envelope(asset("ast_1", { name: "Renamed" }))]);
  const connection = await connect(api.fetch);
  try {
    const result = await connection.client.callTool({
      name: "sparkray_asset_rename",
      arguments: { assetId: "sparkray://a/ast_1", name: "Renamed" },
    });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(api.calls[0]?.method, "PATCH");
    assert.equal(api.calls[0]?.url.pathname, "/api/v1/assets/ast_1");
    assert.deepEqual(api.calls[0]?.body, { name: "Renamed" });
  } finally {
    await connection.close();
  }
});

void test("a refusal reaches the model with its reason and request ID, and a 403 is not retried", async () => {
  const api = recorder([failure(403, "ASSET_UNAVAILABLE"), failure(403)]);
  const connection = await connect(api.fetch, "accept", [], 2);
  try {
    const result = await connection.client.callTool({
      name: "sparkray_asset_save",
      arguments: { fileId: "fil_1" },
    });
    assert.equal(result.isError, true);
    const details = JSON.parse(text(result)) as Record<string, unknown>;
    assert.equal(details.status, 403);
    assert.equal(details.requestId, "req_mcp_fail");
    assert.equal(api.calls.length, 1, "403 is never retried");
  } finally {
    await connection.close();
  }
});

void test("asset_save from a local path uploads inside the allowed roots and saves the file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sparkray-mcp-assets-"));
  const filePath = join(directory, "logo.png");
  await writeFile(filePath, "png-bytes");
  process.env.SPARKRAY_MCP_UPLOAD_ROOTS = directory;
  const api = recorder([
    envelope({
      fileId: "fil_8",
      key: "pending",
      uploadUrl: "https://storage.example/upload/fil_8",
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      expiresAt: "2026-10-12T00:10:00Z",
      maxBytes: 10_485_760,
    }),
    new Response(null, { status: 204 }),
    envelope({
      fileId: "fil_8",
      status: "ready",
      bytes: 9,
      contentType: "image/png",
      sha256: "d".repeat(64),
      uri: "sparkray://f/fil_8",
      expiresAt: "2026-10-13T00:00:00Z",
    }),
    envelope(asset("ast_logo", { source: "upload", name: "logo.png" })),
  ]);
  const connection = await connect(api.fetch);
  try {
    const saved = await connection.client.callTool({
      name: "sparkray_asset_save",
      arguments: { path: filePath },
    });
    assert.equal(saved.isError, undefined, text(saved));
    assert.deepEqual(api.calls[3]?.body, { source: "upload", fileId: "fil_8", name: "logo.png" });
    // The upload ticket must never reach the model's context.
    assert.equal(text(saved).includes("storage.example"), false);

    const outside = await connection.client.callTool({
      name: "sparkray_asset_save",
      arguments: { path: join(tmpdir(), "definitely-not-allowed.png") },
    });
    assert.equal(outside.isError, true);
    assert.equal(api.calls.length, 4, "a refused path must not start an upload");
  } finally {
    await connection.close();
    delete process.env.SPARKRAY_MCP_UPLOAD_ROOTS;
    await rm(directory, { recursive: true, force: true });
  }
});

void test("asset_delete sends nothing when declined and deletes after confirmation", async () => {
  const declinedApi = recorder([]);
  const messages: string[] = [];
  const declined = await connect(declinedApi.fetch, "decline", messages);
  try {
    const result = await declined.client.callTool({
      name: "sparkray_asset_delete",
      arguments: { assetId: "sparkray://a/ast_1" },
    });
    assert.equal(result.isError, true);
    assert.match(text(result), /the asset was not deleted/);
    assert.equal(declinedApi.calls.length, 0);
    assert.match(messages[0] ?? "", /cannot be undone/);
    assert.equal(messages[0]?.includes("Idempotency-Key"), false);
  } finally {
    await declined.close();
  }

  const acceptedApi = recorder([envelope({ id: "ast_1", deleted: true })]);
  const accepted = await connect(acceptedApi.fetch);
  try {
    const result = await accepted.client.callTool({
      name: "sparkray_asset_delete",
      arguments: { assetId: "sparkray://a/ast_1" },
    });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(acceptedApi.calls[0]?.method, "DELETE");
    assert.equal(acceptedApi.calls[0]?.url.pathname, "/api/v1/assets/ast_1");
    assert.deepEqual(result.structuredContent, { result: { id: "ast_1", deleted: true } });
  } finally {
    await accepted.close();
  }
});


void test("prompt enhancement requires approval before sending the paid request", async () => {
  for (const choice of ["decline", "accept"] as const) {
    const api = recorder([envelope({ available: true, maxCostUsd: "0.006" }), envelope({ prompt: "Sunrise", costUsd: "0.001", taskId: "sr_1", settled: true, replayed: false })]);
    const messages: string[] = [];
    const connection = await connect(api.fetch, choice, messages);
    try {
      const result = await connection.client.callTool({
        name: "sparkray_prompt_enhance",
        arguments: { prompt: "sun", taskType: "text-to-image", look: "anime", idempotencyKey: "rewrite-1" },
      });
      assert.match(messages[0] ?? "", /USD 0.006/);
      assert.equal(api.calls[0]?.url.pathname, "/console/v1/catalog/prompt-enhance");
      assert.equal(api.calls[0]?.headers.has("Authorization"), false);
      if (choice === "decline") {
        assert.equal(result.isError, true);
        assert.equal(api.calls.length, 1);
      } else {
        assert.equal(result.isError, undefined, text(result));
        assert.equal(api.calls[1]?.url.pathname, "/api/v1/prompts/enhance");
        assert.deepEqual(api.calls[1]?.body, { prompt: "sun", task: "text-to-image", look: "anime" });
        assert.equal(api.calls[1]?.headers.get("Idempotency-Key"), "rewrite-1");
      }
    } finally {
      await connection.close();
    }
  }
});
