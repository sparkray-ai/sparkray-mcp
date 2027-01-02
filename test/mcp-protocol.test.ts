import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SparkRayClient } from "@sparkray/sdk";

import {
  createSparkRayMcpFactory,
  SPARKRAY_MCP_TOOLS,
  type SparkRayMcpFactoryOptions,
} from "../src/mcp/server.js";

interface ConnectedMcp {
  client: Client;
  close: () => Promise<void>;
}

/** How the simulated user answers a confirmation; "none" = the client cannot confirm at all. */
type UserAnswer = "accept" | "decline" | "cancel" | "accept-unchecked" | "none";

async function connectMcp(
  options: SparkRayMcpFactoryOptions,
  confirmation: UserAnswer = "accept",
  messages: string[] = [],
): Promise<ConnectedMcp> {
  const handler = createMcpHandler(createSparkRayMcpFactory(options), {
    legacy: "stateless",
    responseMode: "auto",
  });
  const clientTransport = new StreamableHTTPClientTransport(new URL("http://sparkray-mcp.test/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const canConfirm = confirmation !== "none";
  const client = new Client(
    { name: "sparkray-devkit-test", version: "1.0.0" },
    {
      capabilities: canConfirm ? { elicitation: {} } : {},
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      ...(canConfirm ? { inputRequired: { autoFulfill: true, maxRounds: 3 } } : {}),
    },
  );
  if (canConfirm) {
    client.setRequestHandler("elicitation/create", (request) => {
      if (request.params.mode === "form" || request.params.mode === undefined)
        messages.push(request.params.message);
      switch (confirmation) {
        case "accept":
          return { action: "accept", content: { confirm: true } };
        case "accept-unchecked":
          return { action: "accept", content: { confirm: false } };
        case "decline":
          return { action: "decline" };
        default:
          return { action: "cancel" };
      }
    });
  }
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

function apiClient(fetchImplementation: typeof fetch): SparkRayClient {
  return new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030/api/v1",
    serviceBaseUrl: "http://127.0.0.1:4030",
    fetch: fetchImplementation,
    maxRetries: 0,
  });
}

interface SeenRequest {
  method: string;
  path: string;
  search: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

type Route = (request: SeenRequest) => Response | Promise<Response>;

/** A stub SparkRay API: routes are "METHOD /path"; every request is recorded. */
function stubApi(routes: Record<string, Route>): { client: SparkRayClient; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const request: SeenRequest = {
      method,
      path: url.pathname,
      search: url.search,
      headers: new Headers(init?.headers),
      body: rawBody === undefined ? undefined : (JSON.parse(rawBody) as Record<string, unknown>),
    };
    seen.push(request);
    const route = routes[`${method} ${url.pathname}`];
    if (!route) {
      return Response.json(
        { error: { message: `no stub for ${method} ${url.pathname}`, type: "invalid_request_error", code: "not_found", param: null } },
        { status: 404 },
      );
    }
    return route(request);
  };
  return { client: apiClient(fetchImplementation), seen };
}

const STATE_SECRET = "0123456789abcdef0123456789abcdef";
const MODEL = "family/model";

function envelope(data: unknown, status = 200): Response {
  return Response.json(
    { code: 200, msg: status === 202 ? "accepted" : "success", data, request_id: "req_stub" },
    { status },
  );
}

function jobError(status: number, code: number, msg: string, reason?: string): Response {
  return Response.json(
    { code, msg, request_id: "req_err", ...(reason ? { data: { reason } } : {}) },
    { status, headers: { "X-SparkRay-Request-Id": "req_err" } },
  );
}

function unifiedError(status: number, type: string, code: string, message: string): Response {
  return Response.json(
    { error: { message, type, code, param: null } },
    { status, headers: { "X-SparkRay-Request-Id": "req_unified_err" } },
  );
}

function quote(fields: Record<string, unknown> = {}): Route {
  return () =>
    envelope({
      serverTime: "2026-12-12T00:00:00Z",
      model: MODEL,
      amountUsd: "0.050000000",
      amount: "0.050000000",
      currency: "USD",
      unit: "per_image",
      quantity: "1",
      priceType: "estimate",
      ...fields,
    });
}

/** POST /v1/tasks: same Idempotency-Key ⇒ the original task, as the server does. */
function createRoute(): { route: Route; created: () => number } {
  const byKey = new Map<string, string>();
  return {
    created: () => byKey.size,
    route: (request) => {
      const key = request.headers.get("idempotency-key") ?? "";
      let taskId = byKey.get(key);
      if (!taskId) {
        taskId = `sr_${byKey.size + 1}`;
        byKey.set(key, taskId);
      }
      return Response.json(
        {
          taskId,
          id: taskId,
          model: MODEL,
          state: "queued",
          estimatedCost: String(request.body?.expectedCost ?? "0.050000000"),
          createdAt: "2026-12-12T00:00:00Z",
        },
        { status: 202, headers: { "X-SparkRay-Request-Id": "req_create" } },
      );
    },
  };
}

function taskRecord(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: "sr_1",
    model: MODEL,
    state: "succeeded",
    cost: "0.050000000",
    settled: true,
    createdAt: "2026-12-12T00:00:00Z",
    deadlineAt: "2026-12-12T00:20:00Z",
    contentState: "present",
    retention: { source: "platform" },
    ...fields,
  };
}

function errorText(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

function structured<T = Record<string, unknown>>(result: unknown): T {
  return (result as { structuredContent: { result: T } }).structuredContent.result;
}

const paidPaths = (seen: SeenRequest[]): string[] =>
  seen
    .filter((request) => request.method === "POST" && (request.path === "/v1/tasks" || request.path === "/api/v1/jobs/retry"))
    .map((request) => request.path);

void test("a 404 from /readyz on the public surface is not reported as a fault, and whoever reads it can tell why", async () => {
  // A colleague reviewing this read the 404 as "the readiness endpoint needs fixing" and suggested
  // implementing /readyz to answer 200 on the public surface - which would expose the state of the
  // database and Redis to the internet, the very reason the server deliberately does not register
  // it. The logic here was always right (operational already treats a 404 as "no such probe here");
  // what was missing is that the conclusion lived only in a source comment, and MCP consumers do
  // not read source. So `readiness.ok: false` and `operational: true` sat side by side in the
  // structure, looking self-contradictory.
  //
  // This test therefore pins two things: that the conclusion is right, and that the reason for it
  // travels with the output.
  const fetchImplementation: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/healthz")) {
      return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
    }
    if (url.endsWith("/readyz")) {
      return Promise.resolve(new Response("404 page not found", { status: 404 }));
    }
    return Promise.reject(new Error(`unexpected probe: ${url}`));
  };

  const connection = await connectMcp({
    client: apiClient(fetchImplementation),
    stateSecret: "0123456789abcdef0123456789abcdef",
  });
  try {
    const tools = await connection.client.listTools();
    const statusTool = tools.tools.find((tool) => tool.name === "sparkray_service_status");
    assert.ok(statusTool, "sparkray_service_status is missing");

    // 1. The tool description has to say the 404 is by design, or readers report it as an incident.
    assert.match(
      statusTool.description ?? "",
      /404/,
      "the tool description never mentions the /readyz 404, leaving consumers to guess",
    );
    assert.match(
      statusTool.description ?? "",
      /operational/,
      "the tool description does not say which field to report",
    );

    // 2. The output schema has to carry the explanation too - descriptions travel to the model with
    //    the schema.
    const schemaText = JSON.stringify(statusTool.outputSchema ?? {});
    assert.match(
      schemaText,
      /admin process/,
      "the outputSchema does not explain where the 404 comes from",
    );
    assert.match(
      schemaText,
      /503/,
      "the outputSchema does not say what genuine unreadiness looks like",
    );

    // 3. The conclusion itself: a 404 must not make operational false.
    const result = await connection.client.callTool({
      name: "sparkray_service_status",
      arguments: {},
    });
    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as {
      result?: { operational?: boolean; readiness?: { status?: number } };
    };
    assert.equal(structured.result?.readiness?.status, 404);
    assert.equal(
      structured.result?.operational,
      true,
      "the public surface does not offer /readyz by design, and treating its 404 as a fault would make operational permanently false",
    );
  } finally {
    await connection.close();
  }
});

void test("read-only docs tool returns structured first-party results", async () => {
  const connection = await connectMcp({
    client: apiClient(() => Promise.reject(new Error("API must not be called"))),
    stateSecret: "0123456789abcdef0123456789abcdef",
  });
  try {
    await connection.client.listTools();
    const result = await connection.client.callTool({
      name: "sparkray_docs_search",
      arguments: { query: "idempotency", limit: 3 },
    });
    assert.equal(result.isError, undefined);
    assert.ok(result.structuredContent !== undefined);
    const structured = result.structuredContent as {
      result?: Array<{ slug: string; url: string }>;
    };
    assert.equal(structured.result?.[0]?.slug, "idempotency");
    assert.equal(structured.result?.[0]?.url, "https://sparkray.ai/docs/idempotency");

    const naturalLanguageCases = [
      ["avoid duplicate holds across keys", "idempotency"],
      ["raw body callback signing", "webhooks"],
      ["no route effective customer price unavailable", "errors"],
      ["model capabilities no content review", "policy"],
    ] as const;
    for (const [query, expectedSlug] of naturalLanguageCases) {
      const naturalResult = await connection.client.callTool({
        name: "sparkray_docs_search",
        arguments: { query, limit: 3 },
      });
      const naturalStructured = naturalResult.structuredContent as {
        result?: Array<{ slug: string }>;
      };
      assert.equal(naturalStructured.result?.[0]?.slug, expectedSlug, query);
    }
  } finally {
    await connection.close();
  }
});

void test("model schemas reach the agent as plain JSON Schema without display or rate-card keys", async () => {
  // The public schema the server sends carries x-ui and x-pricing; the MCP side has to strip them
  // before returning, including those nested under items.properties.
  const catalogItem = {
    model: "family/version/task",
    family: "family",
    familyPageSlug: "family-page",
    familyDisplayName: "Family",
    displayName: "Family Endpoint",
    provider: "Model Creator",
    modality: "video",
    tasks: ["text-to-video"],
    async: true,
    policyTier: "unspecified",
    taskTimeoutSeconds: 900,
    enabled: true,
    available: true,
    quantityField: "duration_seconds",
    pricing: [{ variant: "", unit: "per_second", price: "0.10", currency: "USD" }],
    version: "1",
    availability: "available",
    badges: [],
    relatedModels: [],
    updatedAt: "2026-09-04T00:00:00Z",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      "x-pricing": { variantFields: ["resolution"], billingMode: "variant_matrix" },
      "x-order-properties": ["prompt"],
      required: ["prompt"],
      properties: {
        prompt: { type: "string", "x-ui": { widget: "textarea", order: 990 } },
        adapters: {
          type: "array",
          "x-ui": { widget: "object-list", order: 980 },
          items: {
            type: "object",
            properties: { path: { type: "string", "x-ui": { widget: "select" } } },
          },
        },
      },
    },
  };
  const fetchImplementation: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const data = url.includes("/models?")
      ? { total: 1, items: [catalogItem] }
      : (catalogItem as unknown);
    return Promise.resolve(Response.json({ code: 200, msg: "success", request_id: "req", data }));
  };
  const connection = await connectMcp({
    client: apiClient(fetchImplementation),
    stateSecret: "0123456789abcdef0123456789abcdef",
  });
  try {
    const tools = await connection.client.listTools();
    for (const name of ["sparkray_models_list", "sparkray_model_get"]) {
      const tool = tools.tools.find((candidate) => candidate.name === name);
      assert.match(tool?.description ?? "", /plain JSON Schema/);
      assert.match(tool?.description ?? "", /change the price/);
    }

    const listed = await connection.client.callTool({
      name: "sparkray_models_list",
      arguments: { includeSchema: true },
    });
    const listedText = listed.content[0]?.type === "text" ? listed.content[0].text : "";
    for (const key of ["x-ui", "x-pricing", "x-order-properties", "billingMode", "variantFields"]) {
      assert.equal(listedText.includes(key), false, `${key} must not reach the agent`);
    }
    assert.ok(listedText.includes("textarea") === false);
    assert.ok(listedText.includes("additionalProperties"));

    const single = await connection.client.callTool({
      name: "sparkray_model_get",
      arguments: { model: "family/version/task" },
    });
    const schema = (
      single.structuredContent as {
        result?: {
          inputSchema?: {
            required?: string[];
            properties?: Record<string, Record<string, unknown>>;
          };
        };
      }
    ).result?.inputSchema;
    assert.deepEqual(schema?.required, ["prompt"]);
    assert.equal(schema?.properties?.prompt?.type, "string");
    assert.equal("x-ui" in (schema?.properties?.prompt ?? {}), false);
    const nested = schema?.properties?.adapters?.items as {
      properties?: Record<string, Record<string, unknown>>;
    };
    assert.equal("x-ui" in (nested.properties?.path ?? {}), false);
    assert.equal(nested.properties?.path?.type, "string");
  } finally {
    await connection.close();
  }
});

void test("every live content-policy tier survives the output schema instead of failing the call", async () => {
  // This field's outputSchema once hard-coded three values (unrestricted, borderline, unspecified)
  // while the server already had five. Measured against production on 2026-09-20: 16 of the 121
  // endpoints were softened or filtered, so any unfiltered models_list threw an Output validation
  // error - a structuredContent validation failure in the MCP SDK is a hard failure, not a warning.
  //
  // It went undetected because the fixture above used `unspecified`, a value that has never once
  // appeared in production. So this test runs every real tier plus one nobody has seen: the day the
  // server adds a sixth, it must still work.
  const tiers = [
    "unrestricted",
    "borderline",
    "softened",
    "filtered",
    "unspecified",
    "tier-we-have-not-shipped-yet",
  ];
  const items = tiers.map((policyTier, index) => ({
    model: `family/version-${index}/text-to-video`,
    family: `family-${index}`,
    familyPageSlug: `family-${index}`,
    familyDisplayName: "Family",
    displayName: `Endpoint ${index}`,
    provider: "Model Creator",
    modality: "video",
    tasks: ["text-to-video"],
    async: true,
    policyTier,
    taskTimeoutSeconds: 900,
    enabled: true,
    available: true,
    quantityField: "duration_seconds",
    pricing: [{ variant: "", unit: "per_second", price: "0.10", currency: "USD" }],
    version: "1",
    availability: "available",
    badges: [],
    relatedModels: [],
    updatedAt: "2026-09-04T00:00:00Z",
  }));
  const fetchImplementation: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const data = url.includes("/models?") ? { total: items.length, items } : (items[0] as unknown);
    return Promise.resolve(Response.json({ code: 200, msg: "success", request_id: "req", data }));
  };
  const connection = await connectMcp({
    client: apiClient(fetchImplementation),
    stateSecret: "0123456789abcdef0123456789abcdef",
  });
  try {
    const listed = await connection.client.callTool({
      name: "sparkray_models_list",
      arguments: {},
    });
    assert.equal(listed.isError, undefined, "a live policy tier must not fail the listing");
    const returned = (
      listed.structuredContent as { result?: { items?: Array<{ policyTier?: string }> } }
    ).result?.items;
    assert.deepEqual(
      returned?.map((item) => item.policyTier),
      tiers,
      "each tier must reach the agent unchanged",
    );
  } finally {
    await connection.close();
  }
});

void test("every live price unit survives the output schema instead of failing the call", async () => {
  // The same failure as the policy tiers above, one field over: `pricing[].unit` was pinned to four
  // values, and the service added `per_1k_characters` for speech models billed by the character.
  // From then on any listing that included one of them - the unfiltered catalogue, modality=audio,
  // task=text-to-speech - and model_get on any of them raised an Output validation error instead
  // of returning models. One unit nobody has shipped yet rides along, so the next one cannot do it
  // again.
  const units = [
    "per_image",
    "per_second",
    "per_request",
    "per_1k_tokens",
    "per_1k_characters",
    "unit-we-have-not-shipped-yet",
  ];
  const items = units.map((unit, index) => ({
    model: `maker/model-${index}/text-to-speech`,
    family: `maker/model-${index}`,
    displayName: `Endpoint ${index}`,
    provider: "Model Creator",
    modality: "audio",
    tasks: ["text-to-speech"],
    async: true,
    taskTimeoutSeconds: 600,
    enabled: true,
    available: true,
    quantityField: "text",
    pricing: [{ variant: "", unit, price: "0.06", currency: "USD" }],
    startingPrice: { variant: "", unit, price: "0.06", currency: "USD" },
    version: "1",
    availability: "available",
    badges: ["audio_output"],
    relatedModels: [],
    updatedAt: "2026-10-05T00:00:00Z",
  }));
  const characterBilled = items[4]!;
  const fetchImplementation: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const data = url.includes("/models?") ? { total: items.length, items } : characterBilled;
    return Promise.resolve(Response.json({ code: 200, msg: "success", request_id: "req", data }));
  };
  const connection = await connectMcp({
    client: apiClient(fetchImplementation),
    stateSecret: "0123456789abcdef0123456789abcdef",
  });
  try {
    const listed = await connection.client.callTool({
      name: "sparkray_models_list",
      arguments: { modality: "audio" },
    });
    assert.equal(listed.isError, undefined, "a live price unit must not fail the listing");
    const returned = (
      listed.structuredContent as {
        result?: { items?: Array<{ pricing?: Array<{ unit?: string }> }> };
      }
    ).result?.items;
    assert.deepEqual(
      returned?.map((item) => item.pricing?.[0]?.unit),
      units,
      "each unit must reach the agent unchanged",
    );

    const single = await connection.client.callTool({
      name: "sparkray_model_get",
      arguments: { model: characterBilled.model },
    });
    assert.equal(single.isError, undefined, "model_get on a character-billed model must not fail");
    assert.equal(
      (single.structuredContent as { result?: { startingPrice?: { unit?: string } } }).result
        ?.startingPrice?.unit,
      "per_1k_characters",
    );

    const tool = (await connection.client.listTools()).tools.find(
      (candidate) => candidate.name === "sparkray_models_list",
    );
    assert.match(
      JSON.stringify(tool?.outputSchema ?? {}),
      /per_1k_characters/,
      "the output schema should name the known units, so an agent can read them",
    );
  } finally {
    await connection.close();
  }
});

void test("discovery lists exactly the contract tools with honest annotations", async () => {
  const { client } = stubApi({});
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const { tools } = await connection.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...SPARKRAY_MCP_TOOLS].sort());
    assert.equal(tools.length, 25);
    const readOnly = [
      "sparkray_service_status",
      "sparkray_docs_search",
      "sparkray_models_list",
      "sparkray_model_get",
      "sparkray_balance_get",
      "sparkray_usage_get",
      "sparkray_tasks_list",
      "sparkray_task_get",
      "sparkray_task_wait",
      "sparkray_download_url_create",
      "sparkray_task_quote",
      "sparkray_quotes_compare",
      "sparkray_assets_list",
      "sparkray_assets_usage_get",
      "sparkray_characters_list",
      "sparkray_character_get",
    ];
    for (const tool of tools) {
      const hints = tool.annotations ?? {};
      assert.equal(hints.readOnlyHint, readOnly.includes(tool.name), `${tool.name} readOnlyHint`);
      const destructive = tool.name === "sparkray_task_purge" || tool.name === "sparkray_asset_delete";
      assert.equal(hints.destructiveHint, destructive, `${tool.name} destructiveHint`);
      assert.equal(typeof hints.idempotentHint, "boolean", `${tool.name} idempotentHint`);
      assert.equal(typeof hints.openWorldHint, "boolean", `${tool.name} openWorldHint`);
    }
    for (const paid of ["sparkray_task_create", "sparkray_task_retry"]) {
      const tool = tools.find((candidate) => candidate.name === paid)!;
      assert.equal(tool.annotations?.idempotentHint, false, `${paid} repeats create new tasks`);
      const properties = Object.keys((tool.inputSchema as { properties: object }).properties);
      assert.ok(properties.includes("maxCostUsd"), `${paid} takes maxCostUsd`);
      assert.ok(properties.includes("idempotencyKey"), `${paid} takes idempotencyKey`);
      assert.match(tool.description ?? "", /maxCostUsd/);
    }
    const create = tools.find((tool) => tool.name === "sparkray_task_create")!;
    assert.deepEqual(
      Object.keys((create.inputSchema as { properties: object }).properties).sort(),
      ["idempotencyKey", "input", "maxCostUsd", "model", "webhookUrl"],
    );
    const purge = tools.find((tool) => tool.name === "sparkray_task_purge")!;
    assert.match(purge.description ?? "", /cannot be undone/);
    assert.match(purge.description ?? "", /NOT cancel/);
    const everything = JSON.stringify(tools);
    for (const stale of ["quoteId", "maxCharge", "retentionSeconds", "entityId", "locked price is"]) {
      assert.equal(everything.includes(stale), false, `no tool mentions ${stale}`);
    }
  } finally {
    await connection.close();
  }
});

void test("quote is free, reads the real fields and reports the worst case", async () => {
  const { client, seen } = stubApi({
    "POST /api/v1/jobs/quote": quote({ amountUsd: "0.050000000", maxAmountUsd: "0.080000000" }),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_quote",
      arguments: { model: MODEL, input: { prompt: "a lighthouse" } },
    });
    assert.equal(result.isError, undefined);
    const body = structured(result);
    assert.equal(body.priceKind, "quote");
    assert.equal(body.amountUsd, "0.050000000");
    assert.equal(body.worstCaseUsd, "0.080000000");
    assert.deepEqual(seen.map((request) => `${request.method} ${request.path}`), ["POST /api/v1/jobs/quote"]);
    assert.deepEqual(seen[0]!.body, { model: MODEL, input: { prompt: "a lighthouse" } });
  } finally {
    await connection.close();
  }
});

for (const [label, fields] of [
  ["a missing amount", { amountUsd: undefined, amount: undefined }],
  ["a zero amount", { amountUsd: "0", amount: "0" }],
  ["a malformed amount", { amountUsd: "1e-3", amount: "1e-3" }],
  ["a negative amount", { amountUsd: "-0.05", amount: "-0.05" }],
] as const) {
  void test(`a quote with ${label} is unusable: the quote tool errors and create never spends`, async () => {
    const tasks = createRoute();
    const { client, seen } = stubApi({
      "POST /api/v1/jobs/quote": quote(fields as Record<string, unknown>),
      "POST /v1/tasks": tasks.route,
    });
    const messages: string[] = [];
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "accept", messages);
    try {
      const quoted = await connection.client.callTool({
        name: "sparkray_task_quote",
        arguments: { model: MODEL, input: {} },
      });
      assert.equal(quoted.isError, true);
      assert.equal(errorText(quoted).type, "SparkRayQuoteUnusableError");
      const created = await connection.client.callTool({
        name: "sparkray_task_create",
        arguments: { model: MODEL, input: {}, maxCostUsd: "10" },
      });
      assert.equal(created.isError, true);
      assert.match(String(errorText(created).action), /nothing was created/);
      assert.deepEqual(messages, [], "the user is never asked to approve an unknown price");
      assert.deepEqual(paidPaths(seen), []);
    } finally {
      await connection.close();
    }
  });
}

void test("create with confirmation: the user sees the USD amount, and accepting sends exactly the quoted expectedCost once", async () => {
  const tasks = createRoute();
  const { client, seen } = stubApi({
    "POST /api/v1/jobs/quote": quote({ amountUsd: "0.120000000", amount: "0.120000000" }),
    "POST /v1/tasks": tasks.route,
  });
  const messages: string[] = [];
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "accept", messages);
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_create",
      arguments: { model: MODEL, input: { prompt: "x" } },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /USD 0\.120000000/);
    assert.match(messages[0]!, /not a locked price/);
    const creates = seen.filter((request) => request.path === "/v1/tasks");
    assert.equal(creates.length, 1);
    assert.equal(creates[0]!.body?.expectedCost, "0.120000000");
    const key = creates[0]!.headers.get("idempotency-key");
    assert.ok(key);
    const body = structured(result);
    assert.equal(body.taskId, "sr_1");
    assert.equal(body.idempotencyKey, key, "the key actually sent is echoed");
    assert.equal(body.costStatus, "reservation");
    assert.equal(body.confirmedBy, "user_confirmation");
    assert.equal(body.quotedAmountUsd, "0.120000000");
    assert.equal(seen.filter((request) => request.path === "/api/v1/jobs/quote").length, 1);
  } finally {
    await connection.close();
  }
});

for (const answer of ["decline", "cancel", "accept-unchecked"] as const) {
  void test(`create with confirmation: ${answer} creates nothing and reserves nothing`, async () => {
    const tasks = createRoute();
    const { client, seen } = stubApi({
      "POST /api/v1/jobs/quote": quote(),
      "POST /v1/tasks": tasks.route,
    });
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, answer);
    try {
      const result = await connection.client.callTool({
        name: "sparkray_task_create",
        arguments: { model: MODEL, input: { prompt: "x" } },
      });
      assert.equal(result.isError, true);
      assert.match(String(errorText(result).error), /declined; no task was created/);
      assert.deepEqual(paidPaths(seen), []);
      assert.equal(tasks.created(), 0);
    } finally {
      await connection.close();
    }
  });
}

void test("create on a client without confirmations and without maxCostUsd sends nothing at all and explains the two-step flow", async () => {
  const tasks = createRoute();
  const { client, seen } = stubApi({ "POST /api/v1/jobs/quote": quote(), "POST /v1/tasks": tasks.route });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "none");
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_create",
      arguments: { model: MODEL, input: { prompt: "x" } },
    });
    assert.equal(result.isError, true);
    const text = String(errorText(result).error);
    assert.match(text, /cannot show a spend confirmation/);
    assert.match(text, /sparkray_task_quote/);
    assert.match(text, /maxCostUsd/);
    assert.deepEqual(seen, [], "no request of any kind");
  } finally {
    await connection.close();
  }
});

void test("create on a client without confirmations uses the approved maxCostUsd: fresh quote, then exactly one guarded create", async () => {
  const tasks = createRoute();
  const { client, seen } = stubApi({
    "POST /api/v1/jobs/quote": quote({ amountUsd: "0.050000000", maxAmountUsd: "0.070000000" }),
    "POST /v1/tasks": tasks.route,
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "none");
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_create",
      arguments: { model: MODEL, input: { prompt: "x" }, maxCostUsd: "0.07" },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    const body = structured(result);
    assert.equal(body.confirmedBy, "max_cost_usd");
    assert.equal(body.worstCaseUsd, "0.070000000");
    assert.equal(body.maxCostUsd, "0.070000000");
    assert.deepEqual(
      seen.map((request) => `${request.method} ${request.path}`),
      ["POST /api/v1/jobs/quote", "POST /v1/tasks"],
    );
    assert.equal(seen[1]!.body?.expectedCost, "0.050000000");
  } finally {
    await connection.close();
  }
});

for (const answer of ["none", "accept"] as const) {
  void test(`create over budget (${answer === "none" ? "no confirmation support" : "confirmation support"}) is refused before anything is created or shown`, async () => {
    const tasks = createRoute();
    const { client, seen } = stubApi({
      "POST /api/v1/jobs/quote": quote({ amountUsd: "0.050000000", maxAmountUsd: "0.300000000" }),
      "POST /v1/tasks": tasks.route,
    });
    const messages: string[] = [];
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, answer, messages);
    try {
      const result = await connection.client.callTool({
        name: "sparkray_task_create",
        arguments: { model: MODEL, input: {}, maxCostUsd: "0.10" },
      });
      assert.equal(result.isError, true);
      const details = errorText(result);
      assert.equal(details.type, "SparkRayBudgetExceededError");
      assert.equal(details.worstCaseUsd, "0.300000000");
      assert.deepEqual(messages, []);
      assert.deepEqual(paidPaths(seen), []);
    } finally {
      await connection.close();
    }
  });
}

for (const bad of ["0", "-1", "abc", "1e3"]) {
  void test(`an invalid maxCostUsd (${bad}) is refused before any request`, async () => {
    const { client, seen } = stubApi({ "POST /api/v1/jobs/quote": quote() });
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "none");
    try {
      let refused = false;
      try {
        const result = await connection.client.callTool({
          name: "sparkray_task_create",
          arguments: { model: MODEL, input: {}, maxCostUsd: bad },
        });
        refused = result.isError === true;
      } catch {
        refused = true; // schema validation error from the protocol layer
      }
      assert.equal(refused, true);
      assert.deepEqual(seen, []);
    } finally {
      await connection.close();
    }
  });
}

void test("pricing unavailable (503 on quote) blocks the spend on both paths", async () => {
  const tasks = createRoute();
  const { client, seen } = stubApi({
    "POST /api/v1/jobs/quote": () => jobError(503, 503, "pricing is temporarily unavailable; please retry shortly"),
    "POST /v1/tasks": tasks.route,
  });
  for (const answer of ["accept", "none"] as const) {
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, answer);
    try {
      const result = await connection.client.callTool({
        name: "sparkray_task_create",
        arguments: { model: MODEL, input: {}, maxCostUsd: "1" },
      });
      assert.equal(result.isError, true);
      const details = errorText(result);
      assert.equal(details.type, "SparkRayPricingUnavailableError");
      assert.equal(details.requestId, "req_err");
      assert.match(String(details.action), /nothing was created/);
    } finally {
      await connection.close();
    }
  }
  assert.deepEqual(paidPaths(seen), []);
});

void test("a price change (409) after the quote is reported and never resubmitted", async () => {
  let creates = 0;
  const { client } = stubApi({
    "POST /api/v1/jobs/quote": quote(),
    "POST /v1/tasks": () => {
      creates += 1;
      return unifiedError(409, "api_error", "task_creation_failed", "review the updated price");
    },
  });
  for (const answer of ["accept", "none"] as const) {
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, answer);
    try {
      const result = await connection.client.callTool({
        name: "sparkray_task_create",
        arguments: { model: MODEL, input: {}, maxCostUsd: "1", idempotencyKey: `idem-price-${answer}` },
      });
      assert.equal(result.isError, true);
      const details = errorText(result);
      assert.equal(details.type, "SparkRayPriceChangedError");
      assert.equal(details.status, 409);
      assert.equal(details.idempotencyKey, `idem-price-${answer}`);
      assert.match(String(details.action), /never resubmit/);
    } finally {
      await connection.close();
    }
  }
  assert.equal(creates, 2, "one attempt per call, no automatic resubmission");
});

void test("calling create twice with the same idempotencyKey reaches the same task: one task, no double charge", async () => {
  const tasks = createRoute();
  const { client, seen } = stubApi({ "POST /api/v1/jobs/quote": quote(), "POST /v1/tasks": tasks.route });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "none");
  try {
    const call = () =>
      connection.client.callTool({
        name: "sparkray_task_create",
        arguments: { model: MODEL, input: { prompt: "x" }, maxCostUsd: "1", idempotencyKey: "idem-dup-1" },
      });
    const first = structured(await call());
    const second = structured(await call());
    assert.equal(first.taskId, second.taskId);
    assert.equal(first.idempotencyKey, "idem-dup-1");
    assert.equal(tasks.created(), 1);
    const keys = seen
      .filter((request) => request.path === "/v1/tasks")
      .map((request) => request.headers.get("idempotency-key"));
    assert.deepEqual(keys, ["idem-dup-1", "idem-dup-1"]);
  } finally {
    await connection.close();
  }
});

void test("a transport failure on create returns the key to replay with", async () => {
  const { client } = stubApi({
    "POST /api/v1/jobs/quote": quote(),
    "POST /v1/tasks": () => Promise.reject(new TypeError("fetch failed")),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "none");
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_create",
      arguments: { model: MODEL, input: {}, maxCostUsd: "1" },
    });
    assert.equal(result.isError, true);
    const details = errorText(result);
    assert.equal(typeof details.idempotencyKey, "string");
    assert.match(String(details.action), /same idempotencyKey/);
  } finally {
    await connection.close();
  }
});

void test("retry is guarded: source read, free quote, confirmation, then one retry with expectedCost", async () => {
  const { client, seen } = stubApi({
    "GET /v1/tasks/sr_src": () => Response.json(taskRecord({ taskId: "sr_src", state: "failed", input: { prompt: "x" } })),
    "POST /api/v1/jobs/quote": quote({ amountUsd: "0.040000000" }),
    "POST /api/v1/jobs/retry": (request) =>
      envelope({ taskId: "sr_new", sourceTaskId: "sr_src", state: "queued", estimatedCost: String(request.body?.expectedCost) }),
  });
  const messages: string[] = [];
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "accept", messages);
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_retry",
      arguments: { taskId: "sr_src" },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.match(messages[0]!, /USD 0\.040000000/);
    const retries = seen.filter((request) => request.path === "/api/v1/jobs/retry");
    assert.equal(retries.length, 1);
    assert.deepEqual(retries[0]!.body, { taskId: "sr_src", expectedCost: "0.040000000" });
    assert.ok(retries[0]!.headers.get("idempotency-key"));
    const body = structured(result);
    assert.equal(body.taskId, "sr_new");
    assert.equal(body.sourceTaskId, "sr_src");
    assert.equal(body.costStatus, "reservation");
  } finally {
    await connection.close();
  }
});

void test("retry without confirmation support needs maxCostUsd, and refuses when the request is no longer retained", async () => {
  const { client, seen } = stubApi({
    "GET /v1/tasks/sr_src": () => Response.json(taskRecord({ taskId: "sr_src", state: "failed" })),
    "POST /api/v1/jobs/quote": quote(),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "none");
  try {
    const noCeiling = await connection.client.callTool({ name: "sparkray_task_retry", arguments: { taskId: "sr_src" } });
    assert.equal(noCeiling.isError, true);
    assert.deepEqual(seen, []);
    const notRetained = await connection.client.callTool({
      name: "sparkray_task_retry",
      arguments: { taskId: "sr_src", maxCostUsd: "1" },
    });
    assert.equal(notRetained.isError, true);
    assert.match(String(errorText(notRetained).error), /no longer retained/);
    assert.deepEqual((seen as SeenRequest[]).map((request) => request.path), ["/v1/tasks/sr_src"]);
  } finally {
    await connection.close();
  }
});

void test("retry declined sends no retry", async () => {
  const { client, seen } = stubApi({
    "GET /v1/tasks/sr_src": () => Response.json(taskRecord({ taskId: "sr_src", state: "failed", input: { prompt: "x" } })),
    "POST /api/v1/jobs/quote": quote(),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "decline");
  try {
    const result = await connection.client.callTool({ name: "sparkray_task_retry", arguments: { taskId: "sr_src" } });
    assert.equal(result.isError, true);
    assert.deepEqual(paidPaths(seen), []);
  } finally {
    await connection.close();
  }
});

void test("task_get labels reservation versus final charge and reports review_pending as keep polling", async () => {
  const { client } = stubApi({
    "GET /v1/tasks/sr_pending": () =>
      Response.json(taskRecord({ taskId: "sr_pending", state: "queued", settled: false, errorCode: "review_pending" })),
    "GET /v1/tasks/sr_done": () =>
      Response.json(taskRecord({ taskId: "sr_done", output: { images: [{ key: "out/1.png", url: "https://files.example/1.png" }] } })),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const pending = structured(await connection.client.callTool({ name: "sparkray_task_get", arguments: { taskId: "sr_pending" } }));
    assert.equal(pending.reviewPending, true);
    assert.equal(pending.costStatus, "reservation");
    assert.match(String(pending.note), /do not resubmit/);
    const done = structured(await connection.client.callTool({ name: "sparkray_task_get", arguments: { taskId: "sr_done" } }));
    assert.equal(done.costStatus, "final_charge");
    assert.equal(done.terminal, true);
    assert.deepEqual(done.outputFiles, [{ key: "out/1.png", url: "https://files.example/1.png" }]);
  } finally {
    await connection.close();
  }
});

void test("a wait timeout returns the task ID and says to resume, not to create again", async () => {
  const { client } = stubApi({
    "GET /v1/tasks/sr_slow": () => Response.json(taskRecord({ taskId: "sr_slow", state: "running", settled: false })),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const result = await connection.client.callTool({
      name: "sparkray_task_wait",
      arguments: { taskId: "sr_slow", intervalSeconds: 1, timeoutSeconds: 1 },
    });
    assert.equal(result.isError, true);
    const details = errorText(result);
    assert.equal(details.taskId, "sr_slow");
    assert.equal(details.taskStillExists, true);
    assert.match(String(details.action), /never create the task again/);
  } finally {
    await connection.close();
  }
});

void test("tasks_list reads the unified list with cursor and filters", async () => {
  const { client, seen } = stubApi({
    "GET /v1/tasks": () =>
      Response.json({ object: "list", data: [taskRecord({ settled: false })], has_more: true, next_cursor: "cur_2" }),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const page = structured<{ items: Array<Record<string, unknown>>; hasMore: boolean; nextCursor: string }>(
      await connection.client.callTool({
        name: "sparkray_tasks_list",
        arguments: { state: ["queued", "running"], limit: 10, cursor: "cur_1" },
      }),
    );
    assert.equal(page.hasMore, true);
    assert.equal(page.nextCursor, "cur_2");
    assert.equal(page.items[0]!.costStatus, "reservation");
    const query = new URLSearchParams(seen[0]!.search);
    assert.equal(query.get("cursor"), "cur_1");
    assert.equal(query.get("limit"), "10");
    assert.equal(query.get("state"), "queued,running");
  } finally {
    await connection.close();
  }
});

void test("balance and usage reach the agent with their USD fields", async () => {
  const { client } = stubApi({
    "GET /api/v1/chat/credit": () => envelope({ balance: "12.500000000", available: "12.500000000", held: "0.050000000", currency: "USD" }),
    "GET /api/v1/usage": () =>
      envelope({
        from: "2026-11-12",
        to: "2026-12-12",
        timeZone: "UTC",
        totalCalls: 3,
        totalSpend: "0.150000000",
        pendingCalls: 1,
        heldUsd: "0.050000000",
        days: [],
        models: [],
        origins: [],
        keys: [],
      }),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const balance = await connection.client.callTool({ name: "sparkray_balance_get", arguments: {} });
    assert.equal(balance.isError, undefined, JSON.stringify(balance.content));
    assert.equal(structured(balance).available, "12.500000000");
    const usage = await connection.client.callTool({ name: "sparkray_usage_get", arguments: { from: "2026-11-12" } });
    assert.equal(usage.isError, undefined, JSON.stringify(usage.content));
    assert.equal(structured(usage).heldUsd, "0.050000000");
  } finally {
    await connection.close();
  }
});

void test("a missing permission is reported as a permission problem with the request ID, never as a balance problem", async () => {
  const { client } = stubApi({
    "GET /api/v1/chat/credit": () => jobError(403, 403, "forbidden"),
  });
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET });
  try {
    const result = await connection.client.callTool({ name: "sparkray_balance_get", arguments: {} });
    assert.equal(result.isError, true);
    const details = errorText(result);
    assert.equal(details.status, 403);
    assert.equal(details.requestId, "req_err");
    assert.match(String(details.action), /topping up does not help/i);
  } finally {
    await connection.close();
  }
});

void test("purge: declined or unsupported sends nothing; accepted deletes content and returns only the allow-listed fields", async () => {
  const route: Route = () =>
    Response.json({
      taskId: "sr_1",
      contentState: "purged",
      contentRemovedBy: "user",
      purgedAt: "2026-12-12T01:00:00Z",
      billingRetained: true,
      mediaDeletionPending: false,
      url: "https://files.example/should-not-leak",
    });
  for (const answer of ["decline", "cancel", "none"] as const) {
    const { client, seen } = stubApi({ "DELETE /v1/tasks/sr_1/content": route });
    const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, answer);
    try {
      const result = await connection.client.callTool({ name: "sparkray_task_purge", arguments: { taskId: "sr_1" } });
      assert.equal(result.isError, true, answer);
      assert.deepEqual(seen, [], `${answer}: no request at all`);
    } finally {
      await connection.close();
    }
  }
  const { client, seen } = stubApi({ "DELETE /v1/tasks/sr_1/content": route });
  const messages: string[] = [];
  const connection = await connectMcp({ client, stateSecret: STATE_SECRET }, "accept", messages);
  try {
    const result = await connection.client.callTool({ name: "sparkray_task_purge", arguments: { taskId: "sr_1" } });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.match(messages[0]!, /not cancel and cannot be undone/);
    assert.deepEqual(seen.map((request) => `${request.method} ${request.path}`), ["DELETE /v1/tasks/sr_1/content"]);
    assert.deepEqual(structured(result), {
      taskId: "sr_1",
      contentState: "purged",
      purgedAt: "2026-12-12T01:00:00Z",
      contentRemovedBy: "user",
      billingRetained: true,
    });
  } finally {
    await connection.close();
  }
});

void test("hosted imports HTTPS only, compares exact quotes and exposes Studio prompts", async () => {
  const api = stubApi({
    "POST /api/v1/files/import": () => envelope({ fileId: "fil_1", uri: "sparkray://f/fil_1", bytes: 30, status: "ready", contentType: "image/png" }),
    "POST /api/v1/jobs/quote": ({ body }) => envelope(body?.model === "bad" ? {} : { amountUsd: body?.model === "a" ? "10" : "2", unit: "per_image" }),
  });
  const { client, close } = await connectMcp({ client: api.client, mode: "hosted", stateSecret: STATE_SECRET });
  try {
    const run = (url: string) => client.callTool({ name: "sparkray_file_import", arguments: { url } });
    for (const url of ["http://example.com/a", "https://localhost/a", "https://127.0.0.1/a", "https://user@example.com/a", "https://example.com/a#x", "file:///tmp/x"])
      assert.equal((await run(url)).isError, true);
    assert.equal(api.seen.length, 0);
    assert.equal((await run("https://example.com/a.png")).isError, undefined);
    assert.deepEqual(api.seen[0]?.body, { url: "https://example.com/a.png" });
    const result = await client.callTool({ name: "sparkray_quotes_compare", arguments: { models: ["a", "bad", "b"], input: { prompt: "snow" } } });
    assert.match(JSON.stringify(result.content), /Model \| USD \| Unit/);
    const rows = (result.structuredContent as { result: { model: string; error?: string }[] }).result;
    assert.deepEqual(rows.map(row => row.model), ["b", "a", "bad"]);
    assert.ok(rows[2]?.error);
    const table = (result.content as { text: string }[])[0]!.text.split("\n");
    assert.deepEqual(table.slice(1), ["b | 2 | per_image | ", "a | 10 | per_image | ", `bad |  |  | ${rows[2]?.error}`]);
    assert.equal(api.seen.filter(call => call.path === "/api/v1/jobs/quote").length, 3);
    const prompts = await client.listPrompts();
    assert.equal(prompts.prompts.length, 5);
    for (const { name } of prompts.prompts) {
      const prompt = await client.getPrompt({ name, arguments: { goal: "snow" } });
      assert.match(JSON.stringify(prompt.messages), /sparkray_task_quote/);
    }
    assert.equal(api.seen.length, 4);
  } finally { await close(); }
});

void test("hosted tools enforce scope and model count before calling the API", async () => {
  const api = stubApi({});
  const read = await connectMcp({ client: api.client, mode: "hosted", capabilities: ["read_assets"], stateSecret: STATE_SECRET });
  try {
    const { tools } = await read.client.listTools();
    assert.equal(tools.some(tool => ["sparkray_file_import", "sparkray_quotes_compare"].includes(tool.name)), false);
  } finally { await read.close(); }
  const run = await connectMcp({ client: api.client, mode: "hosted", capabilities: ["run_models"], stateSecret: STATE_SECRET });
  try {
    for (const count of [1,9]) {
      const result = await run.client.callTool({name:"sparkray_quotes_compare",arguments:{models:Array(count).fill("a"), input:{}}});
      assert.equal(result.isError,true);
    }
    assert.equal(api.seen.length,0);
  } finally { await run.close(); }
});
