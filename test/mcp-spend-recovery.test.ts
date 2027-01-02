import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import * as sdk from "@sparkray/sdk";
import {
  SparkRayApiError,
  SparkRayClient,
  SparkRayIdempotencyConflictError,
  SparkRayInsufficientBalanceError,
  SparkRayPermissionError,
  SparkRayPriceChangedError,
  SparkRayTransportError,
} from "@sparkray/sdk";

import { ConsumedConfirmationRegistry } from "../src/mcp/cache.js";
import { startHostedHttpServer } from "../src/mcp/hosted.js";
import {
  createSparkRayMcpFactory,
  type HostedSpendConfirmationClient,
  type SparkRayMcpFactoryOptions,
} from "../src/mcp/server.js";

/**
 * Releases after the pinned one have a class for each account restriction, and look at every attempt
 * of a create before they report it. These tests hold with both.
 */
const NEWER_SDK = "SparkRayEmailNotVerifiedError" in sdk;

const MODEL = "family/model";
const STATE_SECRET = "0123456789abcdef0123456789abcdef";

type Json = Record<string, unknown>;
type Status = "pending" | "approved" | "rejected" | "consumed" | "expired";

function envelope(data: unknown): Response {
  return Response.json({ code: 200, msg: "success", data, request_id: "req_stub" });
}

function unifiedError(status: number, code: string, message: string): Response {
  return Response.json({ error: { message, type: "api_error", code, param: null } }, { status });
}

/**
 * The parts of the SparkRay API a guarded spend touches, with the real rules: a key replays the
 * original task for the unchanged body and is a 409 for any other, and a confirmation is single-use
 * and answers with the backend's own sentences.
 */
function backend() {
  const tasks = new Map<string, { body: string; taskId: string }>();
  const confirmations = new Map<string, { status: Status; fingerprint: string; key: string; owner: string }>();
  const state = {
    price: "3.50",
    taskState: "queued",
    /** Answers of POST /v1/tasks that are processed and then lost on the way back. */
    loseCreates: 0,
    /** Answers returned instead of processing POST /v1/tasks, one per request. */
    createAnswers: [] as Response[],
    creates: 0,
    consumes: 0,
    reads: undefined as (() => Response) | undefined,
  };
  const create = (key: string, body: string): Response => {
    const known = tasks.get(key);
    if (known && known.body !== body)
      return unifiedError(409, "task_creation_failed", "use a new idempotency key for a different request");
    const taskId = known?.taskId ?? `sr_${tasks.size + 1}`;
    tasks.set(key, { body, taskId });
    return Response.json(
      { taskId, model: MODEL, state: state.taskState, estimatedCost: state.price },
      { status: 202 },
    );
  };
  const consume = (id: string, fingerprint: string, owner: string): string | undefined => {
    state.consumes += 1;
    const row = confirmations.get(id);
    if (!row || row.owner !== owner) return "Spending confirmation not found";
    if (row.fingerprint !== fingerprint) return "Spending confirmation does not match request parameters";
    if (row.status === "expired") return "Spending confirmation has expired";
    if (row.status === "pending") return "Spending confirmation is still waiting for user approval";
    if (row.status !== "approved") return "Spending confirmation is not approved or was already consumed";
    row.status = "consumed";
    return undefined;
  };
  const request = (input: string | URL | Request, init?: RequestInit): Response => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const text = typeof init?.body === "string" ? init.body : "";
    const body = (text === "" ? {} : JSON.parse(text)) as Json;
    const owner = headers.get("x-sparkray-mcp-connection") ?? "";
    if (url.pathname === "/internal/v1/mcp/introspect") {
      return envelope({
        active: true,
        userId: `usr_${String(body.token)}`,
        connectionId: `conn_${String(body.token)}`,
        connectorKeyId: `key_${String(body.token)}`,
        aud: "https://mcp.sparkray.ai/mcp",
        iss: "https://api.sparkray.ai",
        capabilities: ["run_models", "read_tasks"],
        highCostConfirmThresholdUsd: "2",
      });
    }
    if (url.pathname === "/api/v1/jobs/quote")
      return envelope({ model: MODEL, amountUsd: state.price, currency: "USD" });
    if (url.pathname === "/internal/v1/mcp/confirmations") {
      const id = `osc_${confirmations.size + 1}`;
      confirmations.set(id, {
        status: "pending",
        fingerprint: String(body.requestFingerprint),
        key: String(body.idempotencyKey),
        owner,
      });
      return envelope({
        confirmationId: id,
        confirmUrl: `https://sparkray.ai/oauth/confirm-spend/${id}`,
        status: "pending",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    }
    const consumed = /^\/internal\/v1\/mcp\/confirmations\/([^/]+)\/consume$/.exec(url.pathname);
    if (consumed) {
      const refusal = consume(consumed[1]!, String(body.requestFingerprint), owner);
      return refusal === undefined
        ? envelope({ consumed: true, confirmationId: consumed[1], status: "consumed" })
        : Response.json({ code: 409, msg: refusal, data: null }, { status: 409 });
    }
    if (url.pathname === "/v1/tasks" && init?.method === "POST") {
      state.creates += 1;
      const canned = state.createAnswers.shift();
      if (canned) return canned;
      const answer = create(headers.get("idempotency-key") ?? "", text);
      if (state.loseCreates > 0) {
        state.loseCreates -= 1;
        throw new TypeError("fetch failed: response lost");
      }
      return answer;
    }
    if (url.pathname.startsWith("/v1/tasks/") && state.reads) return state.reads();
    return unifiedError(404, "not_found", `no stub for ${url.pathname}`);
  };
  const fetchImplementation: typeof fetch = async (input, init) => request(input, init);
  /** The same confirmation service for a factory that is not behind the hosted server. */
  const confirmationService = (owner: string, id?: string): HostedSpendConfirmationClient => ({
    create: async (input) => {
      const confirmationId = id ?? `osc_${confirmations.size + 1}`;
      if (!confirmations.has(confirmationId)) {
        confirmations.set(confirmationId, {
          status: "pending",
          fingerprint: input.requestFingerprint,
          key: input.idempotencyKey,
          owner,
        });
      }
      return {
        confirmationId,
        confirmUrl: `https://sparkray.ai/oauth/confirm-spend/${confirmationId}`,
        status: "pending",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      };
    },
    consume: async (input) => {
      const refusal = consume(input.confirmationId, input.requestFingerprint, owner);
      if (refusal !== undefined) throw new Error(refusal);
      return { consumed: true, confirmationId: input.confirmationId, status: "consumed" };
    },
  });
  return { state, tasks, confirmations, fetch: fetchImplementation, confirmationService };
}

type Backend = ReturnType<typeof backend>;

function payload(result: unknown): Json {
  const { isError, content, structuredContent } = result as {
    isError?: boolean;
    content: Array<{ text: string }>;
    structuredContent?: { result: Json };
  };
  return isError ? (JSON.parse(content[0]!.text) as Json) : structuredContent!.result;
}

type Call = (name: string, args: Json) => Promise<Json>;

async function connect(
  url: string,
  options: ConstructorParameters<typeof StreamableHTTPClientTransport>[1],
  onUrl?: (url: string) => void,
  form = false,
): Promise<{ call: Call; close: () => Promise<void> }> {
  const client = new Client(
    { name: "spend-recovery", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      ...(onUrl || form
        ? {
            capabilities: { elicitation: onUrl ? { url: {} } : { form: {} } },
            inputRequired: { autoFulfill: true, maxRounds: 3 },
          }
        : {}),
    },
  );
  if (onUrl || form) {
    client.setRequestHandler("elicitation/create", (request) => {
      if (request.params.mode === "url") onUrl?.(request.params.url);
      return form ? { action: "accept", content: { confirm: true } } : { action: "accept" };
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(url), options));
  return {
    call: async (name, args) => payload(await client.callTool({ name, arguments: args })),
    close: () => client.close(),
  };
}

/** One factory, used directly. */
async function direct(
  api: Backend,
  options: Partial<SparkRayMcpFactoryOptions> = {},
  form = false,
): Promise<{ call: Call; close: () => Promise<void> }> {
  const client =
    options.client ??
    new SparkRayClient({
      apiKey: "sk-sr-test_0000",
      apiBaseUrl: "http://127.0.0.1:4030",
      serviceBaseUrl: "http://127.0.0.1:4030",
      fetch: api.fetch,
      maxRetries: 0,
    });
  const handler = createMcpHandler(
    createSparkRayMcpFactory({ stateSecret: STATE_SECRET, ...options, client }),
    { legacy: "stateless", responseMode: "auto" },
  );
  const connection = await connect(
    "http://mcp.test/mcp",
    { fetch: (url, init) => handler.fetch(new Request(url, init)) },
    undefined,
    form,
  );
  return {
    call: connection.call,
    close: async () => {
      await connection.close();
      await handler.close();
    },
  };
}

function hostedOptions(
  api: Backend,
  options: Partial<SparkRayMcpFactoryOptions> = {},
): Partial<SparkRayMcpFactoryOptions> {
  return {
    mode: "hosted",
    authMode: "oauth",
    highCostConfirmThresholdUsd: "2",
    includeBalanceInConfirmation: false,
    spendConfirmation: api.confirmationService("conn_a"),
    principalBinding: "conn_a",
    ...options,
  };
}

/** The real hosted server, which builds a new factory for every request. */
async function hosted(api: Backend): Promise<{
  as: (token: string, onUrl?: (url: string) => void) => Promise<Call>;
  close: () => Promise<void>;
}> {
  const handle = await startHostedHttpServer({
    host: "127.0.0.1",
    port: 0,
    resourceUri: "https://mcp.sparkray.ai/mcp",
    authServerIssuer: "https://api.sparkray.ai",
    apiBaseUrl: "https://api.sparkray.ai",
    internalAuthSecret: "sparkray_internal_secret_0123456789abcdef0123456789",
    stateSecret: "sparkray_state_secret_fedcba9876543210fedcba9876543210",
    rateLimitPerMinute: 0,
    internalFetch: api.fetch,
    onError: () => undefined,
  });
  const open: Array<() => Promise<void>> = [];
  return {
    as: async (token, onUrl) => {
      const connection = await connect(
        handle.url,
        { authProvider: { token: () => Promise.resolve(token) } },
        onUrl,
      );
      open.push(connection.close);
      return connection.call;
    },
    close: async () => {
      for (const close of open) await close();
      await handle.close();
    },
  };
}

const CREATE = "sparkray_task_create";
const ARGS = { model: MODEL, input: { prompt: "ocean" } };

void test("a large create whose response is lost is repeated without a second approval and stays one task", async () => {
  const api = backend();
  const server = await hosted(api);
  try {
    const call = await server.as("a");
    const asked = await call(CREATE, ARGS);
    assert.equal(asked.code, "web_confirmation_required");
    assert.match(JSON.stringify(asked.nextSteps), /pass it as the idempotencyKey argument/);
    api.confirmations.get("osc_1")!.status = "approved";

    api.state.loseCreates = 3; // the SDK's own attempts all lose their answer
    const lost = await call(CREATE, { ...ARGS, confirmation_token: asked.confirmation_token });
    assert.equal(lost.type, "SparkRayTransportError");
    assert.equal(lost.taskMayExist, true);
    assert.equal(lost.idempotencyKey, asked.idempotencyKey);
    assert.match(String(lost.action), /same idempotencyKey/);
    assert.equal(api.tasks.size, 1, "the task exists although no answer arrived");

    const repeated = await call(CREATE, {
      ...ARGS,
      confirmation_token: asked.confirmation_token,
      idempotencyKey: lost.idempotencyKey,
    });
    assert.equal(repeated.taskId, "sr_1");
    assert.equal(repeated.confirmedBy, "web_confirmation");
    assert.equal(api.tasks.size, 1);
    assert.equal(api.state.consumes, 1, "the used confirmation is not presented to the backend again");
    assert.equal(api.confirmations.size, 1, "the user is not asked again");
  } finally {
    await server.close();
  }
});

void test("a client that confirmed through a link gets a token to repeat the lost create with", async () => {
  const api = backend();
  const server = await hosted(api);
  try {
    const opened: string[] = [];
    const call = await server.as("a", (url) => {
      opened.push(url);
      api.confirmations.get(url.split("/").at(-1)!)!.status = "approved";
      api.state.loseCreates = 3;
    });
    const lost = await call(CREATE, ARGS);
    assert.equal(lost.taskMayExist, true);
    assert.equal(typeof lost.idempotencyKey, "string");
    const repeated = await call(CREATE, {
      ...ARGS,
      confirmation_token: lost.confirmation_token,
      idempotencyKey: lost.idempotencyKey,
    });
    assert.equal(repeated.taskId, "sr_1");
    assert.equal(api.tasks.size, 1);
    assert.equal(opened.length, 1);
  } finally {
    await server.close();
  }
});

void test("when the process that used the confirmation is gone, confirming again with the same key still ends in one task", async () => {
  const api = backend();
  const first = await hosted(api);
  const call = await first.as("a");
  const asked = await call(CREATE, ARGS);
  api.confirmations.get("osc_1")!.status = "approved";
  api.state.loseCreates = 3;
  await call(CREATE, { ...ARGS, confirmation_token: asked.confirmation_token });
  await first.close();

  const second = await hosted(api);
  try {
    const again = await second.as("a");
    const refused = await again(CREATE, { ...ARGS, confirmation_token: asked.confirmation_token });
    assert.equal(refused.code, "web_confirmation_not_approved");
    assert.equal(refused.idempotencyKey, asked.idempotencyKey);
    const steps = JSON.stringify(refused.nextSteps);
    assert.match(steps, /sparkray_tasks_list/);
    assert.match(steps, /with unchanged arguments and this idempotencyKey/);

    const askedAgain = await again(CREATE, { ...ARGS, idempotencyKey: refused.idempotencyKey });
    assert.equal(askedAgain.code, "web_confirmation_required");
    assert.equal(askedAgain.idempotencyKey, asked.idempotencyKey);
    assert.equal(api.confirmations.get("osc_2")!.key, asked.idempotencyKey);
    api.confirmations.get("osc_2")!.status = "approved";
    const created = await again(CREATE, {
      ...ARGS,
      idempotencyKey: refused.idempotencyKey,
      confirmation_token: askedAgain.confirmation_token,
    });
    assert.equal(created.taskId, "sr_1");
    assert.equal(api.tasks.size, 1, "two approvals, one task");
  } finally {
    await second.close();
  }
});

void test("another caller never profits from a confirmation this process has used", async () => {
  const api = backend();
  const server = await hosted(api);
  try {
    const owner = await server.as("a");
    const other = await server.as("b");
    const asked = await owner(CREATE, ARGS);
    api.confirmations.get("osc_1")!.status = "approved";
    const created = await owner(CREATE, { ...ARGS, confirmation_token: asked.confirmation_token });
    assert.equal(created.taskId, "sr_1");

    const stolen = await other(CREATE, {
      ...ARGS,
      confirmation_token: asked.confirmation_token,
      idempotencyKey: asked.idempotencyKey,
    });
    assert.match(String(stolen.error), /^invalid confirmation_token/);
    assert.equal(api.state.creates, 1, "nothing was submitted for the other caller");
  } finally {
    await server.close();
  }

  // Even with a token of its own for the very same confirmation id, request and key, and with one
  // registry shared by both, the other caller has to get past the backend.
  const shared = backend();
  const consumedConfirmations = new ConsumedConfirmationRegistry();
  const args = { ...ARGS, idempotencyKey: "same-key" };
  const connections = await Promise.all(
    ["conn_a", "conn_b"].map((principalBinding) =>
      direct(
        shared,
        hostedOptions(shared, {
          principalBinding,
          consumedConfirmations,
          spendConfirmation: shared.confirmationService(principalBinding, "osc_shared"),
        }),
      ),
    ),
  );
  try {
    const [a, b] = connections.map((connection) => connection.call) as [Call, Call];
    const askedA = await a(CREATE, args);
    const askedB = await b(CREATE, args);
    shared.confirmations.get("osc_shared")!.status = "approved";
    const createdA = await a(CREATE, { ...args, confirmation_token: askedA.confirmation_token });
    assert.equal(createdA.taskId, "sr_1");
    const refusedB = await b(CREATE, { ...args, confirmation_token: askedB.confirmation_token });
    assert.equal(refusedB.code, "web_confirmation_not_approved");
    assert.equal(shared.state.consumes, 2, "the second caller was checked by the backend");
    assert.equal(shared.state.creates, 1);
  } finally {
    for (const connection of connections) await connection.close();
  }
});

void test("the record of used confirmations needs all four to match, and is bounded in time and size", () => {
  let now = 1_000;
  const registry = new ConsumedConfirmationRegistry({ maxEntries: 2, ttlMs: 500, clock: () => now });
  const used = { confirmationId: "osc_1", requestFingerprint: "fp", idempotencyKey: "key" };
  registry.remember("caller", used);
  assert.equal(registry.matches("caller", used), true);
  assert.equal(registry.matches("other", used), false);
  assert.equal(registry.matches("caller", { ...used, confirmationId: "osc_2" }), false);
  assert.equal(registry.matches("caller", { ...used, requestFingerprint: "fp2" }), false);
  assert.equal(registry.matches("caller", { ...used, idempotencyKey: "key2" }), false);
  now += 400;
  assert.equal(registry.matches("caller", used), true);
  now += 100;
  assert.equal(registry.matches("caller", used), false, "a match does not extend the record");

  for (const id of ["osc_a", "osc_b", "osc_c"]) registry.remember("caller", { ...used, confirmationId: id });
  assert.equal(registry.size, 2);
  assert.equal(registry.matches("caller", { ...used, confirmationId: "osc_a" }), false);
});

void test("changed arguments or a changed key are not covered by a used confirmation", async () => {
  const api = backend();
  const connection = await direct(api, hostedOptions(api));
  try {
    const asked = await connection.call(CREATE, ARGS);
    api.confirmations.get("osc_1")!.status = "approved";
    const token = { confirmation_token: asked.confirmation_token };
    await connection.call(CREATE, { ...ARGS, ...token });
    for (const changed of [
      { ...ARGS, input: { prompt: "another" }, ...token },
      { ...ARGS, idempotencyKey: "another-key", ...token },
    ]) {
      const refused = await connection.call(CREATE, changed);
      assert.match(String(refused.error), /does not match the current tool arguments/);
      assert.equal(refused.idempotencyKey, asked.idempotencyKey);
    }
    assert.equal(api.state.creates, 1);
  } finally {
    await connection.close();
  }
});

void test("every refused confirmation returns the key and says what to do next", async () => {
  for (const status of ["pending", "rejected", "consumed", "expired"] as const) {
    const api = backend();
    const connection = await direct(api, hostedOptions(api));
    try {
      const asked = await connection.call(CREATE, ARGS);
      api.confirmations.get("osc_1")!.status = status;
      const refused = await connection.call(CREATE, { ...ARGS, confirmation_token: asked.confirmation_token });
      assert.equal(refused.code, "web_confirmation_not_approved", status);
      assert.equal(refused.confirmationId, "osc_1", status);
      assert.equal(refused.idempotencyKey, asked.idempotencyKey, status);
      const steps = JSON.stringify(refused.nextSteps);
      if (status === "pending") {
        assert.match(steps, /Ask the user to approve/);
      } else {
        assert.match(steps, /Look for it first with sparkray_tasks_list/, status);
        assert.match(steps, /this idempotencyKey/, status);
      }
      assert.equal(api.state.creates, 0, status);
    } finally {
      await connection.close();
    }
  }
});

void test("an expired confirmation_token approves nothing but still names its key", async () => {
  const api = backend();
  const connection = await direct(api, hostedOptions(api, { stateTtlSeconds: -1 }));
  try {
    const asked = await connection.call(CREATE, ARGS);
    api.confirmations.get("osc_1")!.status = "approved";
    const expired = await connection.call(CREATE, { ...ARGS, confirmation_token: asked.confirmation_token });
    assert.match(String(expired.error), /confirmation_token has expired/);
    assert.equal(expired.idempotencyKey, asked.idempotencyKey);
    assert.match(String(expired.action), /sparkray_tasks_list/);
    assert.equal(api.state.consumes, 0);
    assert.equal(api.state.creates, 0);
  } finally {
    await connection.close();
  }
});

void test("a used confirmation can still be repeated after its token expired, for a limited time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-02T00:00:00Z") });
  const api = backend();
  const connection = await direct(api, hostedOptions(api));
  try {
    const asked = await connection.call(CREATE, ARGS);
    api.confirmations.get("osc_1")!.status = "approved";
    api.state.loseCreates = 1;
    const args = { ...ARGS, confirmation_token: asked.confirmation_token };
    t.mock.timers.tick(290_000);
    assert.equal((await connection.call(CREATE, args)).taskMayExist, true);
    t.mock.timers.tick(60_000);
    assert.equal((await connection.call(CREATE, args)).taskId, "sr_1");
    t.mock.timers.tick(600_000);
    const late = await connection.call(CREATE, args);
    assert.match(String(late.error), /confirmation_token has expired/);
    assert.equal(late.idempotencyKey, asked.idempotencyKey);
    assert.equal(api.tasks.size, 1);
  } finally {
    await connection.close();
  }
});

void test("a create that comes back already failed is reported as failed, not as accepted", async () => {
  for (const state of ["failed", "expired", "canceled"]) {
    const api = backend();
    api.state.taskState = state;
    const connection = await direct(api);
    try {
      const result = await connection.call(CREATE, { ...ARGS, maxCostUsd: "5" });
      assert.equal(result.state, state);
      assert.match(String(result.note), new RegExp(`already ended as ${state}`));
      assert.doesNotMatch(String(result.note), /Accepted|Poll with/);
    } finally {
      await connection.close();
    }
  }
});

void test("a reused key with a different quote points at the existing task instead of a new key", async () => {
  const api = backend();
  const connection = await direct(api);
  try {
    api.state.loseCreates = 1;
    const args = { ...ARGS, maxCostUsd: "5" };
    const lost = await connection.call(CREATE, args);
    assert.equal(lost.taskMayExist, true);
    api.state.price = "3.20";
    const conflict = await connection.call(CREATE, { ...args, idempotencyKey: lost.idempotencyKey });
    assert.equal(conflict.type, "SparkRayIdempotencyConflictError");
    assert.equal(conflict.idempotencyKey, lost.idempotencyKey);
    assert.match(String(conflict.action), /Look for that task first with sparkray_tasks_list/);
    assert.doesNotMatch(String(conflict.action), /Use a new key for a changed request/);
  } finally {
    await connection.close();
  }
});

void test("a refusal that may follow a lost attempt keeps the key, and an unreadable success is an open outcome", async () => {
  const api = backend();
  const connection = await direct(api);
  const args = { ...ARGS, maxCostUsd: "5" };
  try {
    api.state.createAnswers = [
      unifiedError(429, "rate_limit_exceeded", "rate limit exceeded"),
      unifiedError(503, "service_unavailable", "pricing is temporarily unavailable; please retry shortly"),
      unifiedError(408, "request_timeout", "request timeout"),
      Response.json({ ok: true }),
      unifiedError(400, "invalid_request", "prompt is too long"),
    ];
    const limited = await connection.call(CREATE, args);
    assert.equal(limited.taskMayExist, undefined);
    assert.match(String(limited.action), /^Rate limited\..*pass the same idempotencyKey/);
    for (const open of ["5xx", "408", "unreadable"]) {
      const result = await connection.call(CREATE, args);
      assert.equal(result.taskMayExist, true, open);
      assert.equal(typeof result.idempotencyKey, "string", open);
      assert.doesNotMatch(String(result.action), /nothing was created/, open);
    }
    const invalid = await connection.call(CREATE, args);
    assert.equal(typeof invalid.idempotencyKey, "string");
    assert.doesNotMatch(String(invalid.action), /same idempotencyKey/);
  } finally {
    await connection.close();
  }
});

void test("a task id on the SDK's error reaches the caller with an instruction to follow that task", async () => {
  const api = backend();
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030",
    fetch: api.fetch,
  });
  client.createTask = () =>
    Promise.reject(
      Object.assign(new SparkRayApiError("unreadable answer", { status: 202 }), { taskId: "sr_known" }),
    );
  const connection = await direct(api, { client });
  try {
    const result = await connection.call(CREATE, { ...ARGS, maxCostUsd: "5" });
    assert.equal(result.taskId, "sr_known");
    assert.equal(result.taskStillExists, true);
    assert.equal(typeof result.idempotencyKey, "string");
    assert.match(String(result.action), /Follow it with sparkray_task_wait.*never create it again/);
  } finally {
    await connection.close();
  }
});

void test("the SDK's own way out is not repeated next to the tool's", async () => {
  const api = backend();
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030",
    fetch: api.fetch,
    retryBaseDelayMs: 1,
  });
  const connection = await direct(api, { client });
  const unavailable = () => unifiedError(503, "service_unavailable", "temporarily unavailable");
  try {
    for (const [name, answers, error, mayExist] of [
      ["every answer unusable", [unavailable(), unavailable(), unavailable()], /^temporarily unavailable\.?$/, true],
      [
        "refused after a lost answer",
        [unavailable(), unifiedError(402, "insufficient_balance", "insufficient balance")],
        /^insufficient balance\.?$/,
        NEWER_SDK ? true : undefined,
      ],
      [
        "unreadable success that names its task",
        [Response.json({ ok: true }, { status: 202, headers: { "x-sparkray-task-id": "sr_named" } })],
        /^[^.]*\.?$/,
        NEWER_SDK ? undefined : true,
      ],
    ] as const) {
      api.state.createAnswers = [...answers];
      const result = await connection.call(CREATE, { ...ARGS, maxCostUsd: "5" });
      assert.match(String(result.error), error, name);
      assert.ok(!String(result.error).includes(String(result.idempotencyKey)), name);
      assert.equal(result.taskMayExist, mayExist, name);
      if (mayExist) assert.match(String(result.action), /may already have been created/, name);
      else if (name.startsWith("unreadable")) assert.equal(result.taskId, "sr_named", name);
    }
  } finally {
    await connection.close();
  }
});

void test("an SDK that has seen every attempt decides whether the task may exist", async () => {
  const api = backend();
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030",
    fetch: api.fetch,
  });
  const connection = await direct(api, { client });
  const fail = async (error: Error, outcomeUnknown: boolean): Promise<Json> => {
    if (outcomeUnknown)
      error.message +=
        ". The task may already have been created. Send the same request again unchanged, including expectedCost 3.50, with idempotency key key_sdk to get that task back without paying twice.";
    client.createTask = () =>
      Promise.reject(Object.assign(error, { idempotencyKey: "key_sdk", outcomeUnknown }));
    return connection.call(CREATE, { ...ARGS, maxCostUsd: "5", idempotencyKey: "key_sdk" });
  };
  const price = () =>
    new SparkRayPriceChangedError("review the updated price", { status: 409, code: 40901 });
  const balance = () =>
    new SparkRayInsufficientBalanceError("insufficient balance", { status: 402, code: 40201 });
  try {
    const lowBalance = await fail(balance(), true);
    assert.equal(lowBalance.error, "insufficient balance.");
    assert.equal(lowBalance.taskMayExist, true);
    assert.match(String(lowBalance.action), /^Only the last attempt was refused.*same idempotencyKey/);
    assert.doesNotMatch(JSON.stringify(lowBalance), /[Nn]othing was created|expectedCost/);

    const restricted = await fail(
      new SparkRayPermissionError("This model isn't available on this account.", {
        status: 403,
        code: "forbidden",
        kind: "forbidden",
      }),
      true,
    );
    assert.equal(restricted.taskMayExist, true);
    assert.match(String(restricted.action), /Do not repeat this call\..*may have created the task\. Look for it with sparkray_tasks_list/);
    assert.doesNotMatch(String(restricted.action), /same idempotencyKey/);

    const conflict = await fail(
      new SparkRayIdempotencyConflictError("use a new idempotency key for a different request", {
        status: 409,
        code: "task_creation_failed",
      }),
      true,
    );
    assert.equal(conflict.taskMayExist, true);
    assert.match(String(conflict.action), /Look for that task first/);
    assert.doesNotMatch(String(conflict.action), /Call this tool again/);

    const lostBefore = await fail(price(), true);
    assert.equal(lostBefore.taskMayExist, true);
    assert.match(String(lostBefore.action), /^An earlier attempt of this call got no usable answer and may have created the task\./);
    const settled = await fail(price(), false);
    assert.equal(settled.taskMayExist, undefined);
    assert.match(String(settled.action), /^The price went up after the quote, so this request was refused and not charged\./);
    assert.match(
      String(settled.action),
      /If an earlier call with this idempotencyKey got no answer, first wait a minute and look for its task with sparkray_tasks_list and use that one\. If there was no such call, or there is no task or it failed: quote again/,
    );
    assert.doesNotMatch(String(settled.action), /may have created/);
    for (const refused of [lostBefore, settled])
      assert.doesNotMatch(JSON.stringify(refused), /[Nn]othing was|expectedCost|same idempotencyKey/);
    const stopped = await fail(new SparkRayTransportError("request was cancelled"), false);
    assert.equal(stopped.taskMayExist, undefined);
    assert.match(String(stopped.action), /same idempotencyKey/);
  } finally {
    await connection.close();
  }
});

void test("a refusal that cannot succeed is final on both dialects: sent once, never to be repeated", async () => {
  const answers: Array<() => Response> = [];
  let sent = 0;
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030",
    retryBaseDelayMs: 1,
    fetch: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (init?.method !== "POST")
        return Response.json({ taskId: "sr_old", model: MODEL, state: "failed", settled: true, input: ARGS.input });
      if (pathname === "/api/v1/jobs/quote") return envelope({ model: MODEL, amountUsd: "0.05", currency: "USD" });
      sent += 1;
      return answers.shift()!();
    },
  });
  const unified = (status: number, type: string, code: string, message: string, reason?: string) => () =>
    Response.json(
      { error: { message, type, code, param: null, ...(reason === undefined ? {} : { reason }) } },
      { status },
    );
  const job = (status: number, code: number, msg: string) => () =>
    Response.json({ code, msg, data: null, request_id: "req_stub" }, { status });
  const lost = () => {
    throw new TypeError("fetch failed: response lost");
  };
  const price = /^The price went up after the quote, so this request was refused and not charged\. Do not repeat this call.*quote again, show the user the new USD amount and ask again.*new idempotencyKey/;
  // The pinned SDK does not tell whether an earlier attempt got an answer, so the action leaves it open.
  const lostNote = NEWER_SDK
    ? /An earlier attempt of this call got no usable answer and may have created the task\./
    : /If an earlier attempt of this call got no answer, it may have created the task\./;
  const lookFirst = /created the task\. Do not repeat this call\. Wait a minute, then look for .* with sparkray_tasks_list .*Only if there is none or it failed: .*quote again, show .*new idempotencyKey/;
  const large = /nothing was created or charged\. Do not repeat this call unchanged\..*sparkray:\/\/ reference/;
  const model = /^This model is not available on this account\. Do not repeat this call\./;
  const email = /^The account's email address is not verified\. Do not repeat this call until/;
  const noModel = "This model isn't available on this account.";
  const create: [string, Json] = [CREATE, { ...ARGS, maxCostUsd: "1", idempotencyKey: "key_used" }];
  const retry: [string, Json] = [
    "sparkray_task_retry",
    { taskId: "sr_old", maxCostUsd: "1", idempotencyKey: "key_used" },
  ];
  const fileImport: [string, Json] = ["sparkray_file_import", { url: "https://example.com/a.png" }];
  const connection = await direct(backend(), { client });
  try {
    for (const [name, [tool, args], replies, error, action, reason] of [
      ["/v1 model after a lost answer", create, [lost, unified(403, "permission_error", "forbidden", noModel, "MODEL_NOT_AVAILABLE")], /^This model isn't available on this account\.$/, model, "MODEL_NOT_AVAILABLE"],
      ["envelope model after a lost answer", retry, [lost, job(403, 40303, noModel)], /^This model isn't available on this account\.$/, model, undefined],
      ["envelope email after a 502", retry, [job(502, 502, "bad gateway"), job(403, 40310, "Please verify your email address before continuing.")], /^Please verify your email address before continuing\.$/, email, undefined],
      ["/v1 price", create, [unified(409, "invalid_request_error", "invalid_request", "review the updated price", "PRICE_CHANGED")], /^review the updated price\.?$/, price, "PRICE_CHANGED"],
      ["/v1 price after a lost answer", create, [lost, unified(409, "invalid_request_error", "invalid_request", "review the updated price")], /^review the updated price\.?$/, price, undefined],
      ["/v1 413", create, [unified(413, "invalid_request_error", "payload_too_large", "request body too large")], /^request body too large$/, large, undefined],
      ["/v1 413 after a lost answer", create, [lost, unified(413, "invalid_request_error", "payload_too_large", "request body too large")], /^request body too large$/, large, undefined],
      ["/v1 model", create, [unified(403, "permission_error", "forbidden", noModel, "MODEL_NOT_AVAILABLE")], /^This model isn't available on this account\.$/, model, "MODEL_NOT_AVAILABLE"],
      ["envelope price", retry, [job(409, 40901, "review the updated price")], /^review the updated price\.?$/, price, undefined],
      ["envelope price after a lost answer", retry, [lost, job(409, 40901, "review the updated price")], /^review the updated price\.?$/, price, undefined],
      ["envelope 413", retry, [job(413, 413, "request body too large")], /^request body too large$/, large, undefined],
      ["envelope model", retry, [job(403, 40303, noModel)], /^This model isn't available on this account\.$/, model, undefined],
      ["envelope email", fileImport, [job(403, 40310, "Please verify your email address before continuing.")], /^Please verify your email address before continuing\.$/, email, undefined],
      ["envelope file too large", fileImport, [job(413, 413, "file too large")], /^file too large$/, large, undefined],
    ] as const) {
      answers.push(...replies);
      sent = 0;
      const result = await connection.call(tool, args);
      assert.match(String(result.error), error, name);
      const settled = action === large || tool === "sparkray_file_import" || (NEWER_SDK && replies.length === 1);
      assert.match(String(result.action), action === price && !settled ? lookFirst : action, name);
      assert.equal(lostNote.test(String(result.action)), !settled, name);
      // A settled price change mentions the list too, for an earlier call with the same key.
      assert.equal(String(result.action).includes("sparkray_tasks_list"), !settled || action === price, name);
      assert.equal(result.taskMayExist, NEWER_SDK && !settled ? true : undefined, name);
      assert.doesNotMatch(JSON.stringify(result), /same idempotencyKey|expectedCost/, name);
      if (args.idempotencyKey !== undefined) assert.equal(result.idempotencyKey, "key_used", name);
      // The pinned SDK does not read the reason of a /v1 error.
      if (NEWER_SDK) assert.equal(result.reason, reason, name);
      assert.equal(sent, replies.length, `${name}: the refusal is not repeated`);
    }

    // With the reason, the sentence is free to change.
    if (NEWER_SDK) {
      answers.push(unified(403, "permission_error", "forbidden", "not offered here", "MODEL_NOT_AVAILABLE"));
      assert.match(String((await connection.call(...create)).action), model);
    }

    // A rate limit is still repeated by the SDK, with the same key.
    sent = 0;
    answers.push(unified(429, "rate_limit_error", "rate_limit_exceeded", "rate limit exceeded"), () =>
      Response.json({ taskId: "sr_new", model: MODEL, state: "queued", estimatedCost: "0.05" }, { status: 202 }),
    );
    assert.equal((await connection.call(...create)).taskId, "sr_new");
    assert.equal(sent, 2);
  } finally {
    await connection.close();
  }
});

void test("a failed read while waiting keeps the task id and never suggests creating again", async () => {
  const api = backend();
  const connection = await direct(api);
  try {
    for (const [name, answer] of [
      ["401", () => unifiedError(401, "invalid_api_key", "invalid API key")],
      ["403", () => unifiedError(403, "forbidden", "operation not available to this API key")],
    ] as const) {
      api.state.reads = answer;
      for (const tool of ["sparkray_task_wait", "sparkray_task_get"]) {
        const result = await connection.call(tool, { taskId: "sr_paid" });
        assert.equal(result.taskId, "sr_paid", `${tool} ${name}`);
        assert.match(String(result.action), /billed normally.*never create it again/, `${tool} ${name}`);
      }
    }
  } finally {
    await connection.close();
  }
});

const ENHANCE = "sparkray_prompt_enhance";

/** The rewrite route with its real key rules; `answer` stands in for one request when it is set. */
function rewriteBackend() {
  const rewrites = new Map<string, "running" | "failed" | "done">();
  const state = { charges: 0, sent: 0, lose: false, answer: undefined as (() => Response) | undefined };
  const fail = (status: number, msg: string, reason?: string, code = status): Response =>
    Response.json({ code, msg, data: reason === undefined ? null : { reason } }, { status });
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030",
    retryBaseDelayMs: 1,
    fetch: async (input, init) => {
      if (String(input).endsWith("/console/v1/catalog/prompt-enhance"))
        return envelope({ available: true, maxCostUsd: "0.01" });
      state.sent += 1;
      if (state.answer) return state.answer();
      const key = new Headers(init?.headers).get("idempotency-key") ?? "";
      const known = rewrites.get(key);
      if (known === "running" || known === "failed")
        return fail(409, "request does not match the saved operation", "CONFLICT");
      if (known === undefined) {
        rewrites.set(key, "done");
        state.charges += 1;
      }
      if (state.lose) throw new TypeError("fetch failed");
      return envelope({ prompt: "Sunrise", costUsd: "0.001", taskId: "sr_r", settled: true, replayed: known === "done" });
    },
  });
  return { rewrites, state, fail, client };
}

void test("a rewrite that brought no result gets one instruction that fits what happened to its key", async () => {
  const { state, fail, client } = rewriteBackend();
  const connection = await direct(backend(), { client }, true);
  const newKey = /^Nothing was charged, and this idempotencyKey is used up\..*without idempotencyKey, or with a new one\.$/;
  const sameKey = /with the same idempotencyKey and unchanged arguments/;
  const lost = /^No usable answer came back, so the rewrite may already be done and charged\./;
  try {
    for (const [name, answer, error, action, unknown] of [
      ["failed", () => fail(503, "Prompt enhancement failed. You were not charged.", "ENHANCEMENT_FAILED", 50302), /^Prompt enhancement failed\. You were not charged\.$/, newKey, false],
      ["rejected", () => fail(400, "This prompt could not be enhanced. You were not charged.", "CONTENT_REJECTED"), /^This prompt could not be enhanced\. You were not charged\.$/, newKey, false],
      ["unavailable", () => fail(503, "prompt enhancement is unavailable", "ENHANCEMENT_UNAVAILABLE"), /^prompt enhancement is unavailable\.?$/, /^This call was not charged.*same idempotencyKey/, false],
      ["409", () => fail(409, "request does not match the saved operation", "CONFLICT"), /^a rewrite with this idempotencyKey is still running, or it failed without a charge$/, /^Wait two minutes.*same idempotencyKey.*Only if that call gets this answer again/, true],
      ["413", () => fail(413, "request body too large"), /^request body too large$/, /Do not repeat this call unchanged/, false],
      ["connection lost", () => { throw new TypeError("fetch failed"); }, /^[^.]+\.?$/, lost, true],
      ["408", () => fail(408, "request timeout"), /^request timeout\.?$/, lost, true],
      ["other 5xx", () => fail(503, "could not settle prompt enhancement"), /^could not settle prompt enhancement\.?$/, lost, true],
      ["unreadable success", () => new Response("<html>", { status: 200 }), /./, lost, true],
      ["402", () => fail(402, "insufficient balance to enhance prompt", undefined, 40201), /^insufficient balance to enhance prompt\.?$/, /^The USD balance is too low.*same idempotencyKey/, false],
      ["400", () => fail(400, "unsupported look"), /^unsupported look\.?$/, /^This call was refused and not charged\. Correct what the error names/, false],
    ] as const) {
      state.answer = answer;
      state.sent = 0;
      const result = await connection.call(ENHANCE, { prompt: "sun", idempotencyKey: "key_rewrite" });
      assert.match(String(result.error), error, name);
      assert.match(String(result.action), action, name);
      assert.equal(result.idempotencyKey, "key_rewrite", name);
      assert.equal(result.outcomeUnknown, unknown ? true : undefined, name);
      assert.equal(result.nextSteps, undefined, name);
      assert.equal(state.sent, 1, `${name}: a rewrite is sent once`);

      // It is not a generation task, and the SDK's own advice is not repeated.
      const body = JSON.stringify(result);
      assert.doesNotMatch(body, /sparkray_task|taskMayExist|taskId|[Tt]he task/, name);
      assert.doesNotMatch(String(result.error), /key_rewrite|[Ss]end the same request|new idempotency key/, name);
      if (action === lost) {
        assert.match(String(result.action), sameKey, name);
        assert.doesNotMatch(body, /not charged|[Nn]othing was charged|a new one/, name);
      }
      if (action === newKey) assert.doesNotMatch(body, /same idempotencyKey|may already/, name);
    }

    // The same status, but the key holds a finished rewrite of something else.
    state.answer = () => fail(409, "use a new idempotency key for a different request", "IDEMPOTENCY_CONFLICT");
    state.sent = 0;
    const other = await connection.call(ENHANCE, { prompt: "sun", idempotencyKey: "key_rewrite" });
    assert.equal(other.reason, "IDEMPOTENCY_CONFLICT");
    assert.equal(other.outcomeUnknown, undefined);
    assert.match(String(other.action), /different rewrite.*Do not repeat it with this key.*without idempotencyKey, or with a new one\.$/);
    assert.doesNotMatch(String(other.action), /Wait two minutes|same idempotencyKey/);
    assert.equal(state.sent, 1);
  } finally {
    await connection.close();
  }
});

void test("following the instructions after a lost or running rewrite never pays twice", async () => {
  const { rewrites, state, client } = rewriteBackend();
  const connection = await direct(backend(), { client }, true);
  try {
    state.lose = true;
    const lost = await connection.call(ENHANCE, { prompt: "sun" });
    assert.equal(lost.outcomeUnknown, true);
    state.lose = false;
    const args = { prompt: "sun", idempotencyKey: lost.idempotencyKey };
    rewrites.set(String(lost.idempotencyKey), "running");
    assert.match(String((await connection.call(ENHANCE, args)).action), /^Wait two minutes/);
    rewrites.set(String(lost.idempotencyKey), "done");
    const found = await connection.call(ENHANCE, args);
    assert.equal(found.prompt, "Sunrise");
    assert.equal(found.replayed, true);
    assert.equal(state.charges, 1);
  } finally {
    await connection.close();
  }
});

void test("the recovery advice a newer SDK adds to a failed rewrite is left out of the error", async () => {
  const { client } = rewriteBackend();
  const connection = await direct(backend(), { client }, true);
  const conflict = new SparkRayApiError(
    "request does not match the saved operation. A rewrite with idempotency key key_sdk is still running, or it failed without a charge. If it failed, use a new key to try again.",
    { status: 409, code: 409, reason: "CONFLICT" },
  );
  const failed = new SparkRayApiError(
    "Prompt enhancement failed. You were not charged. Use a new idempotency key to try again.",
    { status: 503, code: 50302, reason: "ENHANCEMENT_FAILED" },
  );
  const lost = new SparkRayTransportError(
    "network request failed. The rewrite may already be done and charged. Send the same request again with idempotency key key_sdk: a finished rewrite is returned without a second charge, and a 409 means it is still running or it failed without a charge.",
  );
  try {
    for (const [error, outcomeUnknown, expected] of [
      [conflict, true, "a rewrite with this idempotencyKey is still running, or it failed without a charge"],
      [conflict, false, "a rewrite with this idempotencyKey is still running, or it failed without a charge"],
      [failed, false, "Prompt enhancement failed. You were not charged."],
      [lost, true, "network request failed."],
    ] as const) {
      client.enhancePrompt = () =>
        Promise.reject(Object.assign(error, { idempotencyKey: "key_sdk", outcomeUnknown }));
      const result = await connection.call(ENHANCE, { prompt: "sun", idempotencyKey: "key_sdk" });
      assert.equal(result.error, expected);
      assert.equal(result.outcomeUnknown, error === failed ? undefined : true);
    }
  } finally {
    await connection.close();
  }
});

void test("account restrictions and a low balance are not reported as a key permission problem", async () => {
  const api = backend();
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4030",
    fetch: api.fetch,
    retryBaseDelayMs: 1,
  });
  const connection = await direct(api, { client });
  const args = { ...ARGS, maxCostUsd: "5" };
  const email = "Please verify your email address before uploading files.";
  const unavailable = "This model isn't available on this account.";
  try {
    for (const [answer, type, message, action] of [
      [Response.json({ code: 40310, msg: email, data: null }, { status: 403 }), "SparkRayEmailNotVerifiedError", email, /email address is not verified/],
      [unifiedError(403, "forbidden", unavailable), "SparkRayModelUnavailableError", unavailable, /not available on this account/],
      [Response.json({ code: 40303, msg: unavailable, data: null }, { status: 403 }), "SparkRayModelUnavailableError", unavailable, /not available on this account/],
    ] as const) {
      api.state.creates = 0;
      api.state.createAnswers = [answer];
      const result = await connection.call(CREATE, args);
      assert.equal(result.type, NEWER_SDK ? type : "SparkRayPermissionError");
      assert.equal(result.error, message);
      assert.match(String(result.action), action);
      assert.doesNotMatch(String(result.action), /lacks the permission|create a key/);
      assert.equal(api.state.creates, 1, "403 is not retried");
    }

    api.state.createAnswers = [unifiedError(403, "forbidden", "operation not available to this API key")];
    const permission = await connection.call(CREATE, args);
    assert.match(String(permission.action), /lacks the permission for this tool/);

    api.state.creates = 0;
    api.state.createAnswers = [
      unifiedError(402, "insufficient_balance", "Your balance is too low for this request."),
    ];
    const balance = await connection.call(CREATE, args);
    assert.match(String(balance.action), /top up their balance/);
    assert.equal(api.state.creates, 1, "402 is not retried");
  } finally {
    await connection.close();
  }
});
