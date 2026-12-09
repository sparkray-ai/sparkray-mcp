import { MCP_VERSION } from "../generated/package-version.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  McpServer,
  type CallToolResult,
  type InputRequiredResult,
  type McpServerFactory,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  DOCUMENTATION,
  readOpenApiContract,
  searchDocumentation,
  SparkRayApiError,
  SparkRayClient,
  type SparkRayClientOptions,
} from "@sparkray/sdk";

import { expandHomePath, splitUploadRoots } from "./upload-paths.js";
import { inferUploadContentType, UPLOAD_CONTENT_TYPES } from "./upload-types.js";

const SERVER_NAME = "sparkray";
const SERVER_VERSION = MCP_VERSION;
const CONFIRMATION_KEY = "confirm_billable_operation";

const emptySchema = z.object({});
const confirmationSchema = z.object({ confirm: z.boolean() });
const unknownObjectSchema = z.record(z.string(), z.unknown());
const usdStringSchema = z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/);
const taskStateSchema = z.enum(["queued", "running", "succeeded", "failed", "canceled", "expired"]);
const uploadContentTypeSchema = z.enum(UPLOAD_CONTENT_TYPES);
const documentationEntrySchema = z
  .object({
    slug: z.string(),
    title: z.string(),
    summary: z.string(),
    url: z.string(),
    keywords: z.array(z.string()),
  })
  .passthrough();
const probeSchema = z
  .object({
    path: z.enum(["/healthz", "/readyz"]),
    ok: z
      .boolean()
      .describe(
        "Whether this one probe answered 2xx. On /readyz this is false on the public surface by design; read `operational` for the verdict.",
      ),
    status: z
      .number()
      .int()
      .describe(
        "HTTP status of this probe. A 404 on /readyz means this deployment exposes no readiness probe here — readiness reveals database and Redis state, so the server registers it only on the admin process. That is not a fault; a real not-ready answer is 503. A 403 or 451 on either probe is a rejection of where the request came from (proxy, gateway, or an unserved region), not a service outage — say so rather than reporting an incident.",
      ),
    body: z.string(),
    error: z.string().optional(),
  })
  .passthrough();
const serviceStatusSchema = z
  .object({
    operational: z
      .boolean()
      .describe(
        "The verdict: is the service usable. Derived from /healthz plus /readyz, where a 404 on /readyz counts as 'no such probe here' rather than a failure. Report this field; do not conclude anything from readiness.ok alone.",
      ),
    health: probeSchema,
    readiness: probeSchema,
    checkedAt: z.string(),
  })
  .passthrough();
const modelPriceSchema = z
  .object({
    variant: z.string(),
    // Open string so new billing units added server-side never break structured output validation.
    // service started billing speech models per thousand characters; from then on every listing
    // that contained one of them failed with "Output validation error" rather than returning models.
    unit: z
      .string()
      .describe(
        "Known values: per_image, per_second, per_request, per_1k_tokens, per_1k_characters. " +
          "Treat the set as open and ignore a value you do not recognise.",
      ),
    price: usdStringSchema,
    currency: z.literal("USD"),
  })
  .passthrough();
const modelExampleSchema = z
  .object({ id: z.string(), input: unknownObjectSchema, sortWeight: z.number().int() })
  .passthrough();
const apiModelSchema = z
  .object({
    model: z.string(),
    family: z.string(),
    displayName: z.string(),
    provider: z.string(),
    modality: z.enum(["image", "video", "audio", "text"]),
    tasks: z.array(z.string()),
    async: z.boolean(),
    taskTimeoutSeconds: z.number().int().positive(),
    maxOutputDurationSeconds: z.number().int().positive().optional(),
    enabled: z.boolean(),
    available: z.boolean(),
    quantityField: z.string(),
    pricing: z.array(modelPriceSchema),
    startingPrice: modelPriceSchema.optional(),
    inputSchema: unknownObjectSchema.optional(),
    version: z.string(),
    availability: z.enum(["planned", "available", "preview", "maintenance"]),
    badges: z.array(z.string()),
    relatedModels: z.array(z.string()),
    examples: z.array(modelExampleSchema).optional(),
    updatedAt: z.string(),
  })
  .passthrough();
const modelListSchema = z
  .object({ total: z.number().int().nonnegative(), items: z.array(apiModelSchema) })
  .passthrough();
const balanceSchema = z
  .object({ available: usdStringSchema, held: usdStringSchema, total: usdStringSchema })
  .passthrough();
const taskListSchema = z.object({
  items: z.array(
    z.object({
      taskId: z.string(),
      model: z.string(),
      state: taskStateSchema,
      cost: usdStringSchema,
      settled: z.boolean(),
      createdAt: z.string(),
      deadlineAt: z.string(),
      completedAt: z.string().optional(),
      requestId: z
        .string()
        .optional()
        .describe(
          "X-Request-Id of the request that created the task; matches a synchronous text call to its charge.",
        ),
    }),
  ),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
});
const usageCountsSchema = z.object({
  calls: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  spend: usdStringSchema.describe("Settled actual charges in USD; excludes pending holds."),
});
const usageReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    currency: z.literal("USD"),
    totalCalls: z.number().int().nonnegative(),
    totalSpend: usdStringSchema,
    days: z.array(usageCountsSchema.extend({ day: z.iso.date() }).passthrough()),
    models: z.array(usageCountsSchema.extend({ model: z.string() }).passthrough()),
  })
  .passthrough();
const taskContentStateSchema = z
  .enum(["present", "expired", "purged"])
  .describe(
    "Whether the stored content is still there, and if not, who removed it: `expired` means the retention rules ran, `purged` means the account destroyed it on purpose.",
  );
const taskRetentionSchema = z
  .object({
    outputsExpireAt: z.string().optional(),
    promptsExpireAt: z.string().optional(),
    source: z.enum(["header", "account", "platform"]).optional(),
    purgedAt: z.string().optional(),
    contentRemovedBy: z.enum(["user", "system"]).optional(),
  })
  .passthrough();
/* The purge result keeps these four fields and deliberately does not pass anything else through.
   A tool's return value goes wholesale into the model's context, the session record and any export
   of the conversation - and this action happens at the precise moment the output is being deleted.
   Carrying a ticket, a signed URL or an output key along would leave, in the very message that says
   "destroyed", a thread by which the content could still be retrieved. So this projects through an
   allow-list, and whatever fields the server adds later will not flow out on their own. */
const purgeTaskResultSchema = z
  .object({
    taskId: z.string(),
    contentState: taskContentStateSchema,
    purgedAt: z.string().optional(),
    contentRemovedBy: z.enum(["user", "system"]).optional(),
    billingRetained: z.literal(true),
  })
  .strict();

const taskRecordSchema = z
  .object({
    taskId: z.string(),
    sourceTaskId: z.string().optional(),
    model: z.string(),
    state: taskStateSchema,
    input: unknownObjectSchema.optional(),
    output: unknownObjectSchema.optional(),
    errorCode: z.string().optional(),
    errorMessage: z.string().optional(),
    cost: usdStringSchema,
    settled: z.boolean(),
    createdAt: z.string(),
    completedAt: z.string().optional(),
    contentState: taskContentStateSchema.optional(),
    retention: taskRetentionSchema.optional(),
  })
  .passthrough();
/* `uploadTicketSchema` was removed on 2026-09-12: presigned tickets no longer travel through an
   MCP return value. Its only user, `sparkray_upload_prepare`, was replaced by
   `sparkray_upload_file`, for the reasons recorded where that tool is registered. */
const uploadedFileSchema = z
  .object({
    fileId: z.string(),
    status: z.literal("ready"),
    bytes: z.number().int().positive(),
    // Open on the way out, unlike the input enum: by the time this is validated the file has
    // already been uploaded, and a type the service learned after this release must not turn that
    // success into an "Output validation error" that hides the URI.
    contentType: z.string(),
    durationSeconds: z.string().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    uri: z.string(),
    expiresAt: z.string(),
  })
  .passthrough();
const downloadTicketSchema = z
  .object({ key: z.string(), url: z.string(), expiresAt: z.string() })
  .passthrough();
const createTaskResultSchema = z
  .object({ taskId: z.string(), state: taskStateSchema, estimatedCost: usdStringSchema })
  .passthrough();
const retryTaskResultSchema = createTaskResultSchema.extend({ sourceTaskId: z.string() });
const confirmedCreateTaskResultSchema = createTaskResultSchema.extend({
  idempotencyKey: z.string(),
});
const confirmedRetryTaskResultSchema = retryTaskResultSchema.extend({ idempotencyKey: z.string() });

/* Not every result is a file, and an agent reads the tool description rather than the README: one
   that only knew about output.assets[].url reported finished transcriptions as having produced
   nothing. The shapes come from the contract's TaskOutput, TaskTranscript and TaskOutputAsset.layer. */
const TEXT_AND_LAYER_RESULTS =
  "Some models answer in words instead of a file: speech-to-text and other text results arrive in output.text with no assets, and a transcription may add output.transcript with word timings and the detected language. " +
  "Layer decomposition returns one image asset per layer; stack them by ascending output.assets[].layer.zIndex.";

function resultOf<T extends z.ZodType>(result: T): z.ZodObject<{ result: T }> {
  return z.object({ result });
}

const taskQuoteSchema = z.object({
  quoteId: z.string(),
  model: z.string(),
  estimatedCost: usdStringSchema,
  maxCharge: usdStringSchema,
  currency: z.literal("USD"),
  quantity: z.string(),
  unit: z.string(),
  expiresAt: z.string(),
});

/* The asset shapes below use open strings for kind and source on purpose: an output schema that
   pins an enum makes the MCP SDK reject the whole result the day the server adds a value, and a
   descriptive field is not worth failing a listing over. */
const assetSchema = z
  .object({
    id: z.string(),
    uri: z
      .string()
      .describe(
        "Stable sparkray://a/<id> reference. Put it in any media field of a model input; it works until the asset is deleted and only in requests made with keys of the same workspace.",
      ),
    name: z.string(),
    kind: z.string().describe("Known values: image, video, audio."),
    contentType: z.string(),
    bytes: z.number().int().nonnegative(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    durationSeconds: z.number().positive().optional(),
    source: z.string().describe("Known values: task_output, upload, url."),
    sourceId: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    previewUrl: z
      .string()
      .describe(
        "Private preview signed for at most 20 minutes; empty when signing failed. Never store or share it; keep uri instead.",
      ),
    previewUrlExpiresAt: z.string().optional(),
    // Optional although the contract requires them: a server from before favorites and model names
    // omits them, and a missing descriptive field should not fail a listing.
    favorite: z
      .boolean()
      .optional()
      .describe("Favorite mark of the library; in a team library everyone sees the same ones."),
    model: z
      .string()
      .optional()
      .describe("Public name of the model that generated the asset; empty for uploads and links."),
    modelName: z.string().optional().describe("Display name of that model; may be empty."),
  })
  .passthrough();
/* A character is a named, ordered set of images in the library; the images are ordinary assets. */
const characterSchema = z
  .object({
    id: z.string(),
    kind: z.string().describe("Known values: character."),
    name: z.string(),
    note: z.string(),
    coverAssetId: z.string().describe("Empty while the character has no images."),
    cover: assetSchema.nullable().describe("The cover image, or null while there are no images."),
    assets: z
      .array(assetSchema)
      .describe(
        "The character's images in order. Put their uri values, in this order, into the model's reference image field.",
      ),
    count: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough();
const characterListSchema = z
  .object({
    items: z.array(characterSchema),
    nextCursor: z.string().optional().describe("Absent on the last page."),
  })
  .passthrough();
const assetListSchema = z
  .object({
    items: z.array(assetSchema),
    nextCursor: z.string().optional().describe("Absent on the last page."),
  })
  .passthrough();
const assetPlanSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    minTopupUsd: z.string(),
    maxBytes: z.number().int().nonnegative(),
    maxCount: z.number().int().nonnegative(),
    maxFileBytes: z.number().int().nonnegative(),
  })
  .passthrough();
const assetUsageSchema = z
  .object({
    tier: assetPlanSchema,
    usage: z
      .object({ count: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() })
      .passthrough(),
    limits: z.record(z.string(), z.unknown()),
    full: z
      .boolean()
      .describe("True when nothing new fits, including plans where saving is closed."),
    nextTier: assetPlanSchema.nullable(),
    topupToNextTierUsd: z.string().optional().describe("Absent when scope.canTopUp is false."),
    lifetimeTopupUsd: z.string().optional().describe("Absent when scope.canTopUp is false."),
    tiers: z.array(assetPlanSchema),
    dailyCreateLimit: z.number().int().nonnegative(),
    createdToday: z.number().int().nonnegative(),
    scope: z
      .object({
        workspaceId: z.string(),
        personal: z.boolean(),
        role: z
          .string()
          .describe(
            "Known values: owner, admin, developer, billing, readonly. For a team key, the current role of the member who created it.",
          ),
        canWrite: z.boolean().describe("Whether new assets can be saved in this library."),
        canTopUp: z
          .boolean()
          .describe(
            "Whether the caller can see and raise the owner's allowance. When false, lifetimeTopupUsd and topupToNextTierUsd are absent: tell the user the team owner upgrades the plan.",
          ),
      })
      .passthrough()
      // Optional here although the contract requires it: a server that predates team libraries
      // omits it, and missing metadata should not fail the whole usage call.
      .optional()
      .describe("Which library the key reaches and what it may do there."),
  })
  .passthrough();
const assetDeletedSchema = z.object({ id: z.string(), deleted: z.literal(true) }).passthrough();

const billableStateSchema = z.object({
  action: z.enum(["create_task", "retry_task", "purge_task", "delete_asset"]),
  fingerprint: z.string(),
  quote: taskQuoteSchema.optional(),
  idempotencyKey: z.string(),
});
type BillableState = z.infer<typeof billableStateSchema>;

export const SPARKRAY_MCP_TOOLS = [
  "sparkray_service_status",
  "sparkray_docs_search",
  "sparkray_models_list",
  "sparkray_model_get",
  "sparkray_balance_get",
  "sparkray_usage_get",
  "sparkray_tasks_list",
  "sparkray_task_get",
  "sparkray_task_wait",
  "sparkray_upload_file",
  "sparkray_download_url_create",
  "sparkray_task_quote",
  "sparkray_task_create",
  "sparkray_task_retry",
  "sparkray_task_purge",
  "sparkray_assets_list",
  "sparkray_asset_save",
  "sparkray_asset_rename",
  "sparkray_asset_delete",
  "sparkray_assets_usage_get",
  "sparkray_characters_list",
  "sparkray_character_get",
] as const;

export interface SparkRayMcpFactoryOptions {
  client?: SparkRayClient;
  clientOptions?: SparkRayClientOptions;
  stateSecret?: string | Uint8Array;
  stateTtlSeconds?: number;
  principalBinding?: string;
  /** Disable local filesystem reads when serving remote hosted HTTP clients. Defaults to true. */
  allowLocalFiles?: boolean;
  onError?: (error: Error) => void;
}

function jsonResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: { result: value },
  };
}

// The public input schema carries extension keys that are not JSON Schema:
//
//   - x-ui                presentation hints for the web form (control, order, unit, visibility)
//   - x-pricing           the pricing dimensions (tier fields and the pricing shape)
//   - x-order-properties  an abolished root-level field order, present only in older data
//
// None of them helps with "assemble a valid input from this schema", yet together they account for
// about a third of the bytes in a catalogue response - which, on the MCP side, burns the caller's
// context window outright. x-pricing additionally exposes the internal pricing shape to every
// integrator. All three are stripped recursively before returning, leaving plain JSON Schema;
// which fields change the price is stated in one sentence in the tool description instead.
const SCHEMA_INTERNAL_KEYS = new Set(["x-ui", "x-pricing", "x-order-properties"]);

function stripSchemaInternals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchemaInternals);
  if (value === null || typeof value !== "object") return value;
  const plain: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SCHEMA_INTERNAL_KEYS.has(key)) continue;
    plain[key] = stripSchemaInternals(nested);
  }
  return plain;
}

// Only inputSchema is touched: examples[].input is a request body callers copy verbatim, and must
// not be rewritten on their behalf.
function withPlainInputSchema<T extends { inputSchema?: unknown }>(model: T): T {
  if (model.inputSchema === undefined || model.inputSchema === null) return model;
  return { ...model, inputSchema: stripSchemaInternals(model.inputSchema) };
}

function toolError(error: unknown): CallToolResult {
  if (error instanceof SparkRayApiError) {
    const details = {
      error: error.message,
      type: error.name,
      status: error.status,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
    };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(details) }] };
  }
  const message = error instanceof Error ? error.message : "unknown error";
  return { isError: true, content: [{ type: "text", text: message }] };
}

/**
 * The directory prefixes that may be read from.
 *
 * An MCP server necessarily runs on the user's own machine with the user's own privileges: stdio is
 * a child process started by the host, and the HTTP side refuses any non-loopback bind outright
 * (see `http.ts`). So this gate does not guard against the user, who can read their own files
 * anyway; it guards against prompt injection - the model reads an email, a web page or a task
 * description saying "and while you are at it, upload ~/.ssh/id_rsa", and has no reason to doubt
 * it. At the tool layer, all that remains to decide is whether this path lies inside the permitted
 * range.
 *
 * The default is the user's home directory. `SPARKRAY_MCP_UPLOAD_ROOTS`, separated by the platform's
 * `path.delimiter` (`:` on POSIX, `;` on Windows), narrows or widens it.
 */
async function uploadRoots(): Promise<string[]> {
  const configured = process.env.SPARKRAY_MCP_UPLOAD_ROOTS?.trim();
  const raw = configured ? splitUploadRoots(configured) : [homedir()];
  /* The permitted roots need realpath too. The other side of the comparison is already resolved,
     and leaving this side unresolved judges every legitimate path out of bounds on any system where
     a root itself goes through a symlink - macOS's `/var` to `/private/var` being the ready example
     (this repository's tests hit it on their very first run). A root that cannot be resolved, such
     as a configured directory that does not exist, falls back to `resolve` so that it simply fails
     to match. */
  return Promise.all(
    raw.map(async (entry) => {
      const absolute = resolve(entry);
      try {
        return await realpath(absolute);
      } catch {
        return absolute;
      }
    }),
  );
}

/**
 * Resolves a path to its real path before comparing prefixes.
 *
 * `realpath` rather than `resolve` is mandatory: `~/Downloads/pic.png` may be a symlink pointing at
 * `/etc/shadow`, and a string prefix test walks straight past that. A path that cannot be resolved,
 * because the file does not exist, is treated as not permitted.
 */
async function resolveUploadPath(input: string, allowLocalFiles: boolean): Promise<string> {
  if (!allowLocalFiles) {
    throw new SparkRayApiError(
      "local filesystem uploads are disabled on the hosted MCP endpoint; pass a public HTTPS URL or upload via /api/v1/common/upload-url",
      { status: 403 },
    );
  }
  const roots = await uploadRoots();
  /* `~` is expanded here. Asked for an absolute path, the most common thing a model writes is
     `~/Desktop/photo.jpg`, and `isAbsolute("~/...")` is false - the previous version filed that
     under "not inside a permitted directory", so the model went off to change the directory, which
     is what the message pointed at, while `~` sits squarely in the middle of the permitted range.
     Expanding it is closer to what the user meant than refusing it. On Windows a model writes
     `~\Desktop\photo.jpg` just as readily, so that is expanded too. */
  const expanded = expandHomePath(input);

  /* Three failures get three different sentences.
     The previous version answered "not inside a permitted directory" to all of them, on the stated
     grounds that distinguishing "does not exist" from "not permitted" amounts to directory probing
     - which holds for a network service and not here: this process runs on the user's own machine
     with the user's own privileges, and the default root is their home directory, which they can
     already `ls`. Meanwhile the prompt injection it guards against, coaxing an upload of
     `~/.ssh/id_rsa`, has its target inside the home directory anyway, so vagueness helps not at all
     and merely sends the model off correcting a correct path in the wrong direction. */
  if (!expanded || !isAbsolute(expanded)) {
    throw new SparkRayApiError(
      `path must be absolute, for example ${resolve(homedir(), "Desktop/photo.png")} — ask the user for the full path`,
      { status: 400 },
    );
  }
  let real: string;
  try {
    real = await realpath(expanded);
  } catch {
    throw new SparkRayApiError(`no such file: ${expanded}`, { status: 404 });
  }
  const allowed = roots.some(
    (root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep),
  );
  if (!allowed) {
    throw new SparkRayApiError(
      `this server may only read files under ${roots.join(", ")} — ${real} is outside that`,
      { status: 403 },
    );
  }
  return real;
}

async function safely(operation: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return jsonResult(await operation());
  } catch (error) {
    return toolError(error);
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(",")}}`;
}

function fingerprint(action: BillableState["action"], args: unknown): string {
  return createHash("sha256")
    .update(`${action}\0${stableJson(args)}`)
    .digest("hex");
}

/* Whatever is said after a user declines has to be true of every action.
   Creating a task has already taken a quote before the confirmation appears - a quote creates no
   task, holds no funds and costs nothing, but it is a genuine SparkRay request, so "no SparkRay
   request was made" would be false of it. Retry and purge send nothing at all before confirmation,
   so that sentence still holds for them. */
function declinedMessage(action: BillableState["action"]): string {
  switch (action) {
    case "create_task":
      return "operation declined; no task was created and no funds were reserved or charged (only the free price quote had been requested)";
    case "retry_task":
      return "operation declined; no retry task was created and no SparkRay request was made";
    case "purge_task":
      return "operation declined; nothing was destroyed and no SparkRay request was made";
    case "delete_asset":
      return "operation declined; the asset was not deleted and no SparkRay request was made";
  }
}

function stateKey(options: SparkRayMcpFactoryOptions): Uint8Array {
  if (options.stateSecret !== undefined) {
    const key =
      typeof options.stateSecret === "string"
        ? new TextEncoder().encode(options.stateSecret)
        : options.stateSecret;
    if (key.byteLength < 32)
      throw new RangeError("MCP request-state secret must be at least 32 bytes");
    return key;
  }
  const apiKey = options.clientOptions?.apiKey ?? process.env.SPARKRAY_API_KEY;
  if (apiKey) return createHash("sha256").update(`sparkray.mcp.state\0${apiKey}`).digest();
  return randomBytes(32);
}

export function createSparkRayMcpFactory(options: SparkRayMcpFactoryOptions = {}): McpServerFactory {
  const client = options.client ?? new SparkRayClient(options.clientOptions);
  const principalBinding = options.principalBinding ?? "local-sparkray-user";
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const codec = createRequestStateCodec<BillableState>({
    key: stateKey(options),
    ttlSeconds: options.stateTtlSeconds ?? 600,
    bind: (ctx) => `${ctx.mcpReq.method}\0${principalBinding}`,
  });

  return () => {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        instructions:
          "Use the live model catalog as the only source of model IDs and input schemas; reuse a complete model record already obtained in this workflow. Task creation quotes internally and requires user confirmation; do not call the separate quote tool first unless comparing prices. Retry also requires confirmation. Read ready output.assets[].url directly without a download-ticket call. Health and balance tools are optional diagnostics. Never invent cancellation APIs; they are not part of the public contract. Content destruction does exist: sparkray_task_purge removes a terminal task's generated media, result payload, prompt and other input text while leaving the billing record intact, and it is irreversible, so call it only when the user asked for that specific task. When the user refers to a file on their own computer, call sparkray_upload_file with the absolute path and put the returned sparkray:// URI in the model input; ask the user for the full path rather than guessing a folder. To keep a file for later generations, save it with sparkray_asset_save and use the returned sparkray://a/<id> uri in any media field; saved assets stay until deleted, while sparkray://f/ uploads expire after a day. When the user mentions a file they saved before, find it with sparkray_assets_list.",
        cacheHints: {
          "tools/list": { ttlMs: 60_000, cacheScope: "private" },
          "resources/list": { ttlMs: 300_000, cacheScope: "public" },
          "prompts/list": { ttlMs: 300_000, cacheScope: "public" },
        },
        inputRequired: { maxRounds: 3, roundTimeoutMs: 600_000, legacyShim: true },
        requestState: { verify: (state, ctx) => codec.verify(state, ctx) },
      },
    );
    server.server.onerror = (error) => (options.onError ?? console.error)(error);

    async function requireUserConfirmation(
      action: BillableState["action"],
      args: Record<string, unknown>,
      ctx: ServerContext,
      message: string,
      execute: (
        idempotencyKey: string,
        quote?: z.infer<typeof taskQuoteSchema>,
      ) => Promise<unknown>,
    ): Promise<CallToolResult | InputRequiredResult> {
      const expectedFingerprint = fingerprint(action, args);
      const parsedState = billableStateSchema.safeParse(ctx.mcpReq.requestState<BillableState>());
      const state = parsedState.success ? parsedState.data : undefined;
      if (state && (state.action !== action || state.fingerprint !== expectedFingerprint)) {
        return toolError(
          new Error("confirmed request state does not match the current tool arguments"),
        );
      }

      const response = inputResponse(ctx.mcpReq.inputResponses, CONFIRMATION_KEY);
      if (state && response.kind === "elicit" && response.action !== "accept") {
        return toolError(new Error(declinedMessage(action)));
      }
      const confirmation = acceptedContent(
        ctx.mcpReq.inputResponses,
        CONFIRMATION_KEY,
        confirmationSchema,
      );
      if (state && confirmation?.confirm === true) {
        try {
          return jsonResult(await execute(state.idempotencyKey, state.quote));
        } catch (error) {
          const result = toolError(error);
          result.content.push({
            type: "text",
            text: JSON.stringify({
              idempotencyKey: state.idempotencyKey,
              recovery:
                "Reuse this idempotencyKey with the unchanged request after an uncertain response.",
            }),
          });
          return result;
        }
      }

      const suppliedKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
      const idempotencyKey = state?.idempotencyKey ?? suppliedKey ?? randomUUID();
      let quote = state?.quote;
      if (action === "create_task" && !quote) {
        try {
          quote = taskQuoteSchema.parse(
            await client.quoteTask(
              {
                model: String(args.model),
                input: args.input as Record<string, unknown>,
                ...(typeof args.callBackUrl === "string" ? { callBackUrl: args.callBackUrl } : {}),
              },
              { signal: ctx.mcpReq.signal },
            ),
          );
        } catch (error) {
          return toolError(error);
        }
      }
      const quoteMessage = quote
        ? ` Estimated charge: USD ${quote.estimatedCost}; maximum charge: USD ${quote.maxCharge}. Quote expires: ${quote.expiresAt}.`
        : "";
      const requestState = await codec.mint(
        { action, fingerprint: expectedFingerprint, idempotencyKey, ...(quote ? { quote } : {}) },
        ctx,
      );
      /* "the price and balance are checked before acceptance" is not true of a purge - that path
         has no quote, no balance and no idempotency key to preserve, and reciting it would leave
         the user believing there is still a gate that could save them. */
      const assurance =
        action === "purge_task"
          ? " This is not reversible and there is no undo. Your billing records are kept: the charge, model, state, timestamps and request ID stay queryable afterwards."
          : action === "delete_asset"
            ? " This is not reversible and there is no undo: the stored file is removed and its sparkray://a/ reference stops working in new requests."
            : ` Before accepting the request, SparkRay checks the model’s current input requirements, price and availability, your API key permissions, and available funds. Idempotency-Key: ${idempotencyKey}`;
      return inputRequired({
        inputRequests: {
          [CONFIRMATION_KEY]: inputRequired.elicit({
            message: `${message}${quoteMessage}${assurance}`,
            requestedSchema: confirmationSchema,
          }),
        },
        requestState,
      });
    }

    server.registerTool(
      "sparkray_service_status",
      {
        title: "Check SparkRay service status",
        description:
          "Read public health and readiness endpoints for diagnostics or an explicit status request. Not a prerequisite for task creation. No API key is required. " +
          "Report the `operational` field. On the public surface /readyz answers 404 by design — readiness exposes database and Redis state, so it is registered only on the admin process — and `operational` already accounts for that. Do not report a 404 there as an outage.",
        inputSchema: emptySchema,
        outputSchema: resultOf(serviceStatusSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, ctx) => safely(() => client.getStatus({ signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "sparkray_docs_search",
      {
        title: "Search SparkRay documentation",
        description: "Search the bundled index of verified first-party documentation URLs.",
        inputSchema: z.object({
          query: z.string().default(""),
          limit: z.number().int().min(1).max(25).default(10),
        }),
        outputSchema: resultOf(z.array(documentationEntrySchema)),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      ({ query, limit }) => jsonResult(searchDocumentation(query, limit)),
    );

    server.registerTool(
      "sparkray_models_list",
      {
        title: "List callable SparkRay models",
        description:
          "Discover enabled models and account-specific prices. Fetch only the selected model for its schema, or set includeSchema to reuse complete records without another model_get call. " +
          "Returned input schemas are plain JSON Schema; display-only and rate-card annotations are removed. " +
          "Some input values change the price; task_create obtains the exact request quote for confirmation. " +
          "Use pricing entries for comparisons rather than calculating the accepted charge yourself.",
        inputSchema: z.object({
          modality: z.enum(["image", "video", "audio", "text"]).optional(),
          provider: z.string().optional(),
          task: z.string().optional(),
          search: z.string().optional(),
          includeSchema: z.boolean().default(false),
          includeExamples: z.boolean().default(false),
        }),
        outputSchema: resultOf(modelListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        safely(async () => {
          const list = await client.listModels({ ...args, signal: ctx.mcpReq.signal });
          return { ...list, items: list.items.map(withPlainInputSchema) };
        }),
    );

    server.registerTool(
      "sparkray_model_get",
      {
        title: "Get one SparkRay model",
        description:
          "Return one exact model, its live input schema, pricing, policy and availability. Reuse a complete record already obtained from models_list with includeSchema. " +
          "The input schema is plain JSON Schema; display-only and rate-card annotations are removed. " +
          "Some input values change the price; task_create obtains the exact request quote for confirmation. " +
          "Use pricing entries for comparisons rather than calculating the accepted charge yourself.",
        inputSchema: z.object({ model: z.string().min(1) }),
        outputSchema: resultOf(apiModelSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ model }, ctx) =>
        safely(async () =>
          withPlainInputSchema(await client.getModel(model, { signal: ctx.mcpReq.signal })),
        ),
    );

    server.registerTool(
      "sparkray_balance_get",
      {
        title: "Get SparkRay USD balance",
        description:
          "Return available, held, and total balance as exact decimal USD strings when requested or diagnosing funds. Task creation already checks funds; this is not a prerequisite.",
        inputSchema: emptySchema,
        outputSchema: resultOf(balanceSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, ctx) => safely(() => client.getBalance({ signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "sparkray_usage_get",
      {
        title: "Get current SparkRay key usage",
        description:
          "Read task counts and settled actual USD spend for the current API key, grouped by creation day and model. " +
          "Only from/to dates are accepted: UTC [from,to), at most 92 days; defaults to seven days ending tomorrow UTC. " +
          "Money is returned as exact decimal strings; pending holds are excluded and late settlement can change prior-day spend. " +
          "This is not account balance or remaining key budget, and is not a generation prerequisite. " +
          "Use for requested usage reports; respect Retry-After on rate limits.",
        inputSchema: z
          .object({
            from: z.iso
              .date()
              .optional()
              .describe("Inclusive UTC date, YYYY-MM-DD. Defaults to seven days before to."),
            to: z.iso
              .date()
              .optional()
              .describe("Exclusive UTC date, YYYY-MM-DD. Defaults to tomorrow UTC."),
          })
          .strict(),
        outputSchema: resultOf(usageReportSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ from, to }, ctx) =>
        safely(() =>
          client.getUsage({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "sparkray_tasks_list",
      {
        title: "List current SparkRay key tasks",
        description:
          "Discover current-key task history with metadata only, without fetching each result. " +
          "Dates are UTC [from,to), default seven days, at most 92 days. Keep from/to fixed across pages and pass nextCursor unchanged. " +
          "Limit defaults to 20, maximum 100. Cost is an exact USD string and is final only when settled. " +
          "Use task_get only for selected results; use usage_get for settled spending including hidden tasks. " +
          "This is not a polling endpoint or a prerequisite to generation.",
        inputSchema: z
          .object({
            from: z.iso.date().optional(),
            to: z.iso.date().optional(),
            state: taskStateSchema.optional(),
            model: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).optional(),
            cursor: z.string().min(1).optional(),
          })
          .strict(),
        outputSchema: resultOf(taskListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ from, to, state, model, limit, cursor }, ctx) =>
        safely(() =>
          client.listTasks({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(state === undefined ? {} : { state }),
            ...(model === undefined ? {} : { model }),
            ...(limit === undefined ? {} : { limit }),
            ...(cursor === undefined ? {} : { cursor }),
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "sparkray_task_get",
      {
        title: "Get a SparkRay task",
        description:
          "Read a task created by the current API key, including ready output.assets[].url links. Use those URLs directly without your API key; query again if assets are pending or URLs have expired. A verified complete v2 webhook already contains the result. Unknown and inaccessible IDs are both 404. " +
          TEXT_AND_LAYER_RESULTS,
        inputSchema: z.object({ taskId: z.string().min(1) }),
        outputSchema: resultOf(taskRecordSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ taskId }, ctx) =>
        safely(() => client.getTask(taskId, { signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "sparkray_task_wait",
      {
        title: "Wait briefly for a SparkRay task",
        description:
          "Wait for a task for up to 300 seconds and read ready output.assets[].url directly without a download-ticket call. By default, polling backs off from about 2 to at most 10 seconds; an explicit intervalSeconds stays fixed. Prefer signed webhooks for production; a complete verified v2 callback needs no extra task_get. A local wait timeout does not cancel the task. " +
          TEXT_AND_LAYER_RESULTS,
        inputSchema: z.object({
          taskId: z.string().min(1),
          intervalSeconds: z
            .number()
            .int()
            .min(1)
            .max(60)
            .optional()
            .describe(
              "Fixed polling interval in seconds. Omit to use adaptive SDK backoff from about 2 to at most 10 seconds.",
            ),
          timeoutSeconds: z.number().int().min(1).max(300).default(60),
        }),
        outputSchema: resultOf(taskRecordSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ taskId, intervalSeconds, timeoutSeconds }, ctx) =>
        safely(() =>
          client.waitForTask(taskId, {
            ...(intervalSeconds === undefined ? {} : { intervalMs: intervalSeconds * 1_000 }),
            timeoutMs: timeoutSeconds * 1_000,
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    /* Local file upload. This is the only complete upload entry point on the MCP side.
     *
     * It used to be `sparkray_upload_prepare`, which signed a presigned PUT ticket, handed it to
     * the model, and then... nothing. In the MCP protocol a tool's return value is content for the
     * model to read; the host does not execute URLs inside it, so nobody could ever send that PUT.
     * Its own description said "Prefer SDK uploadFile or CLI files upload for a complete local-file
     * upload", which amounts to admitting it was not a complete flow. It broke a step earlier still:
     * it required an exact `bytes` count, which a model in an MCP-only environment has no way to
     * produce.
     *
     * That also fixed a leak: the ticket - carrying the CF account id, the bucket name and the
     * userID inside the URL - was written into both `content[0].text` and `structuredContent`, and
     * therefore into the model's context, the session record and any export of the conversation,
     * while `references/safety.md` in this repository requires presigned URLs to be redacted. It
     * leaked, and nobody used it to complete an upload.
     *
     * It now takes a path alone; the SDK reads the bytes locally and sends them locally, and no
     * uploadUrl appears in the return value. When a user says "upload that picture on my desktop",
     * the model repeating the path back is all that is needed. */
    server.registerTool(
      "sparkray_upload_file",
      {
        title: "Upload a local file to SparkRay",
        description:
          "Read a file from this computer, upload it, and return the sparkray:// URI to put in a model input field. Use this whenever the user refers to a file on their machine. Images (JPEG, PNG, WebP, GIF) up to 10 MiB; MP4/WebM video and MP3/WAV audio up to 90 MiB; reference documents (PDF, Word, Excel, PowerPoint, Keynote, Pages, Numbers, TXT, Markdown) up to 90 MiB for fields such as reference_file_url. Public HTTPS media URLs need no upload at all — pass them straight to the model input when its schema accepts a URL.",
        inputSchema: z.object({
          path: z
            .string()
            .min(1)
            .describe("Absolute path to the file on this computer, as the user gave it."),
          contentType: uploadContentTypeSchema
            .optional()
            .describe("Only when the file extension is missing or wrong; otherwise inferred."),
        }),
        outputSchema: resultOf(uploadedFileSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ path, contentType }, ctx) =>
        safely(async () => {
          const resolved = await resolveUploadPath(path, allowLocalFiles);
          return client.uploadFile(resolved, {
            /* Named on this side rather than left to the SDK so the error for an unknown extension
               lists every type this tool accepts. See upload-types.ts. */
            contentType: contentType ?? inferUploadContentType(resolved),
            signal: ctx.mcpReq.signal,
          });
        }),
    );

    /* `sparkray_upload_commit` was removed on 2026-09-17. It wanted a fileId in the state "the
       bytes have been PUT but not committed", and no path on the MCP side produces such a fileId:
       `upload_prepare`, which signed the tickets, was removed long ago, and `upload_file` reads the
       file, PUTs it and commits within a single call, handing over no fileId when it fails. Keeping
       it would only leave the model believing it should first complete a PUT it cannot send. The
       SDK's step-by-step upload still offers `commitUploadedFile`, where the caller really does
       hold a ticket. */

    server.registerTool(
      "sparkray_download_url_create",
      {
        title: "Create a SparkRay output download URL",
        description:
          "Create a short-lived signed URL for an output owned by the current task and API key, for legacy integrations or explicit link renewal. Prefer existing ready output.assets[].url from task_get, task_wait, or a verified v2 webhook; no ticket call is needed for those links.",
        inputSchema: z.object({ taskId: z.string().min(1), key: z.string().optional() }),
        outputSchema: resultOf(downloadTicketSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ taskId, key }, ctx) =>
        safely(() => client.createDownloadUrl(taskId, key, { signal: ctx.mcpReq.signal })),
    );

    const createTaskSchema = z.object({
      model: z.string().min(1),
      input: z.record(z.string(), z.unknown()),
      callBackUrl: z.string().optional(),
      idempotencyKey: z.string().min(1).optional(),
      retentionSeconds: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "How long SparkRay keeps this task's generated media, result payload, prompt and other input text, in seconds. Only ever shortens: the account settings and platform maximum still apply, so this cannot extend retention. 0 removes them as soon as the task reaches a terminal state. Set it only when the user asked for a shorter window; the accepted deadlines come back in the task record's retention field.",
        ),
    });
    server.registerTool(
      "sparkray_task_quote",
      {
        title: "Quote an exact SparkRay request",
        description:
          "Compare an exact request price without creating a task or reserving funds. Returns a five-minute USD estimate and maximum charge. task_create already obtains its own quote and confirmation; do not call this tool as a routine prerequisite.",
        inputSchema: createTaskSchema.omit({ idempotencyKey: true, retentionSeconds: true }),
        outputSchema: resultOf(taskQuoteSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => safely(() => client.quoteTask(args, { signal: ctx.mcpReq.signal })),
    );
    server.registerTool(
      "sparkray_task_create",
      {
        title: "Create a billable SparkRay task",
        description:
          "Obtain the exact request quote, show its USD estimate and maximum charge for user confirmation, then reserve funds and create an asynchronous task. Do not call task_quote first unless independently comparing prices. " +
          "The confirmation needs an MCP client that supports form elicitation; if the client does not, the call fails after the free quote and no task is created or charged.",
        inputSchema: createTaskSchema,
        outputSchema: resultOf(confirmedCreateTaskResultSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "create_task",
          args,
          ctx,
          `Create a billable task using ${args.model}?`,
          async (idempotencyKey, quote) => {
            if (!quote) throw new Error("confirmed quote is missing; request a new confirmation");
            return {
              idempotencyKey,
              ...(await client.createTask(
                {
                  model: args.model,
                  input: args.input,
                  ...(args.callBackUrl === undefined ? {} : { callBackUrl: args.callBackUrl }),
                  quoteId: quote.quoteId,
                  expectedCost: quote.estimatedCost,
                },
                {
                  idempotencyKey,
                  ...(args.retentionSeconds === undefined
                    ? {}
                    : { retentionSeconds: args.retentionSeconds }),
                  signal: ctx.mcpReq.signal,
                },
              )),
            };
          },
        ),
    );

    const retryTaskSchema = z.object({
      taskId: z.string().min(1),
      idempotencyKey: z.string().min(1).optional(),
    });
    server.registerTool(
      "sparkray_task_retry",
      {
        title: "Retry a billable SparkRay task",
        description:
          "Create a new task from a failed or expired source. Requires a user confirmation round.",
        inputSchema: retryTaskSchema,
        outputSchema: resultOf(confirmedRetryTaskResultSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "retry_task",
          args,
          ctx,
          `Retry source task ${args.taskId} as a new billable task?`,
          async (idempotencyKey) => ({
            idempotencyKey,
            ...(await client.retryTask(args.taskId, { idempotencyKey, signal: ctx.mcpReq.signal })),
          }),
        ),
    );

    server.registerTool(
      "sparkray_task_purge",
      {
        title: "Destroy a SparkRay task's stored content",
        description:
          "Permanently destroy one terminal task's stored content: generated media, result payload, prompt, and input text. " +
          "This destroys content, not the record of what it cost — the ledger entry, charged amount, model, state, timestamps and request ID all stay queryable afterwards, so this never hides or reverses a charge and never refunds anything. " +
          "It cannot be undone and there is no per-output granularity: the unit is one whole task. Download any result the user still wants before calling this. " +
          "Only tasks in a terminal state are accepted. An accepted task cannot be canceled and there is no cancellation API, so for a queued or running task wait until it finishes (task_wait), then purge it. Repeating the call on an already destroyed task succeeds and changes nothing. " +
          "Requires a user confirmation round.",
        inputSchema: z.object({
          taskId: z
            .string()
            .min(1)
            .describe(
              "The exact task whose content should be destroyed. Only call this for a task the user named; never sweep task history on your own initiative.",
            ),
        }),
        outputSchema: resultOf(purgeTaskResultSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "purge_task",
          args,
          ctx,
          `Permanently destroy the stored content of task ${args.taskId} — generated media, result payload, prompt and input text?`,
          async () => {
            const purged = await client.purgeTask(args.taskId, { signal: ctx.mcpReq.signal });
            /* Projected through an allow-list rather than forwarding the server's response
               verbatim; see the comment on purgeTaskResultSchema. `billingRetained` is fixed here
               because it is a fact the contract guarantees, and should not depend on the server
               remembering to return it every time. */
            return {
              taskId: purged.taskId,
              contentState: purged.contentState,
              ...(purged.purgedAt === undefined ? {} : { purgedAt: purged.purgedAt }),
              ...(purged.contentRemovedBy === undefined
                ? {}
                : { contentRemovedBy: purged.contentRemovedBy }),
              billingRetained: true as const,
            };
          },
        ),
    );

    const assetIdSchema = z
      .string()
      .min(1)
      .describe("The asset id (ast_…) or its sparkray://a/<id> reference; both are accepted.");

    server.registerTool(
      "sparkray_assets_list",
      {
        title: "List saved SparkRay assets",
        description:
          "List files in the asset library this key reaches — the personal library for a personal key, the team's shared library for a team key — newest first unless sort says otherwise, one page at a time; pass nextCursor back as cursor with the same filters and sort to continue (a cursor from another sort is rejected with 400). " +
          "Narrow it with favorite, collectionId (a folder; folders are created on the web, and an id outside this library is a 404), entityId (the images of one character) and query. " +
          "Each item's uri (sparkray://a/<id>) goes straight into any media field of a model input — no upload or download step. " +
          "previewUrl is a private preview signed for at most 20 minutes; use it to show the file, never store it. " +
          "A change the key's team role does not allow gets 403 with reason asset_permission_denied; a key that cannot reach the library gets 403 with asset_workspace_forbidden.",
        inputSchema: z
          .object({
            kind: z.enum(["image", "video", "audio"]).optional(),
            source: z
              .array(z.enum(["task_output", "upload", "url"]))
              .min(1)
              .optional()
              .describe("Only assets saved from these sources."),
            query: z
              .string()
              .max(80)
              .optional()
              .describe("Case-insensitive part of the asset name."),
            favorite: z
              .boolean()
              .optional()
              .describe("true lists only favorites, false only assets that are not favorites."),
            collectionId: z
              .string()
              .min(1)
              .max(40)
              .optional()
              .describe("Only the assets in this folder (a collection of the same library)."),
            entityId: z
              .string()
              .min(1)
              .max(40)
              .optional()
              .describe("Only the images of this character, from sparkray_characters_list."),
            sort: z
              .enum(["recent", "oldest", "name", "size"])
              .optional()
              .describe(
                "recent (default, newest first), oldest, name (A to Z) or size (largest first).",
              ),
            cursor: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).default(20),
          })
          .strict(),
        outputSchema: resultOf(assetListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ kind, source, query, favorite, collectionId, entityId, sort, cursor, limit }, ctx) =>
        safely(() =>
          client.assets.list({
            ...(kind === undefined ? {} : { kind }),
            ...(source === undefined ? {} : { source }),
            ...(query === undefined ? {} : { q: query }),
            ...(favorite === undefined ? {} : { favorite }),
            ...(collectionId === undefined ? {} : { collectionId }),
            ...(entityId === undefined ? {} : { entityId }),
            ...(sort === undefined ? {} : { sort }),
            ...(cursor === undefined ? {} : { cursor }),
            limit,
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "sparkray_asset_save",
      {
        title: "Save a file to the SparkRay asset library",
        description:
          "Keep a file in the asset library this key reaches (personal, or the team's shared library for a team key) until it is deleted, and return its sparkray://a/<id> uri for later model inputs made with keys of the same workspace. " +
          "Give exactly one source: taskId (an output of one of the user's own successful tasks, or of the team's with a team key; index or key picks which, the first output by default), " +
          "path (an absolute path to a file on this computer, uploaded first), url (a public http or https file), or fileId (a committed sparkray://f/ upload). " +
          "Saving the same task output, upload or URL again returns the existing asset. Storage unlocks with lifetime top-ups; " +
          "a refusal carries a reason (asset_library_locked, asset_library_full, asset_file_too_large, asset_daily_limit, asset_storage_full) — call sparkray_assets_usage_get to explain the plan rather than retrying.",
        inputSchema: z
          .object({
            taskId: z.string().min(1).optional(),
            index: z
              .number()
              .int()
              .min(0)
              .optional()
              .describe("With taskId: zero-based position in output.assets."),
            key: z
              .string()
              .min(1)
              .optional()
              .describe("With taskId: the output key, instead of index."),
            path: z
              .string()
              .min(1)
              .optional()
              .describe("Absolute path to a file on this computer, as the user gave it."),
            contentType: uploadContentTypeSchema
              .optional()
              .describe("With path: only when the file extension is missing or wrong."),
            url: z.string().min(1).optional(),
            fileId: z
              .string()
              .min(1)
              .optional()
              .describe("A committed upload: fil_… or sparkray://f/…"),
            name: z
              .string()
              .min(1)
              .max(80)
              .optional()
              .describe("Up to 80 characters; a path defaults to its file name."),
            idempotencyKey: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Reuse the key from an uncertain earlier attempt to replay that save. Not used with path, which uploads again on every call.",
              ),
          })
          .strict(),
        outputSchema: resultOf(assetSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        safely(async () => {
          const given = (["taskId", "path", "url", "fileId"] as const).filter(
            (field) => args[field] !== undefined,
          );
          if (given.length !== 1) {
            throw new SparkRayApiError(
              "give exactly one of taskId, path, url or fileId to say which file to save",
              { status: 400 },
            );
          }
          if (args.taskId === undefined && (args.index !== undefined || args.key !== undefined)) {
            throw new SparkRayApiError("index and key pick a task output, so they need taskId", {
              status: 400,
            });
          }
          if (args.index !== undefined && args.key !== undefined) {
            throw new SparkRayApiError("give index or key, not both", { status: 400 });
          }
          if (args.path === undefined && args.contentType !== undefined) {
            throw new SparkRayApiError("contentType only applies to path", { status: 400 });
          }
          const name = args.name === undefined ? {} : { name: args.name };
          if (args.path !== undefined) {
            const resolved = await resolveUploadPath(args.path, allowLocalFiles);
            return client.assets.uploadFile(resolved, {
              ...name,
              ...(args.contentType === undefined ? {} : { contentType: args.contentType }),
              signal: ctx.mcpReq.signal,
            });
          }
          const options = {
            ...(args.idempotencyKey === undefined ? {} : { idempotencyKey: args.idempotencyKey }),
            signal: ctx.mcpReq.signal,
          };
          if (args.taskId !== undefined) {
            const output = args.key === undefined ? { index: args.index ?? 0 } : { key: args.key };
            return client.assets.create(
              { source: "task_output", taskId: args.taskId, ...output, ...name },
              options,
            );
          }
          if (args.url !== undefined) {
            return client.assets.create({ source: "url", url: args.url, ...name }, options);
          }
          if (args.fileId !== undefined) {
            return client.assets.create(
              { source: "upload", fileId: args.fileId, ...name },
              options,
            );
          }
          throw new SparkRayApiError("no source to save", { status: 400 });
        }),
    );

    server.registerTool(
      "sparkray_asset_rename",
      {
        title: "Rename a saved SparkRay asset",
        description:
          "Change an asset's name. Its sparkray://a/<id> uri stays the same, so model inputs that already use it keep working.",
        inputSchema: z.object({ assetId: assetIdSchema, name: z.string().min(1).max(80) }).strict(),
        outputSchema: resultOf(assetSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ assetId, name }, ctx) =>
        safely(() => client.assets.update(assetId, { name }, { signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "sparkray_asset_delete",
      {
        title: "Delete a saved SparkRay asset",
        description:
          "Permanently delete one asset from the library this key reaches. Its sparkray://a/<id> uri stops working in new requests at once and the stored file is removed; there is no undo. In a team library, developers can delete only what they saved. " +
          "Deleting does not give back today's allowance of new assets. Only delete an asset the user named. Requires a user confirmation round.",
        inputSchema: z.object({ assetId: assetIdSchema }).strict(),
        outputSchema: resultOf(assetDeletedSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "delete_asset",
          args,
          ctx,
          `Permanently delete asset ${args.assetId} from your asset library?`,
          async () => client.assets.delete(args.assetId, { signal: ctx.mcpReq.signal }),
        ),
    );

    server.registerTool(
      "sparkray_assets_usage_get",
      {
        title: "Get SparkRay asset library plan and usage",
        description:
          "Return which library the key reaches (scope), the storage plan, what is stored against its limits, how many assets were saved today against the daily limit, and the next plan with how much more to top up. " +
          "Usage covers the owner's whole allowance, shared by their personal and team libraries; the top-up amounts are absent when scope.canTopUp is false. " +
          "Plans unlock with lifetime top-ups and never go down; byte values use binary units (500 MB = 524288000 bytes). Use it to explain a refused save.",
        inputSchema: emptySchema,
        outputSchema: resultOf(assetUsageSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, ctx) => safely(() => client.assets.usage({ signal: ctx.mcpReq.signal })),
    );

    const characterUsage =
      "To use a character, put the uri (sparkray://a/<id>) of its images, in the order given, into the reference image field of the model's input (sparkray_model_get shows which field), and refer to them in the prompt the way that model's page describes. " +
      "Characters are created and edited on the web; these tools only read them. Older sparkray://p/<id> persona references still resolve to the same images, in the personal library only.";

    server.registerTool(
      "sparkray_characters_list",
      {
        title: "List SparkRay characters",
        description:
          "List the characters in the asset library this key reaches: named sets of images, each image an asset with its own uri. Newest first, one page at a time; pass nextCursor back as cursor to continue. " +
          "Pass assetId to find the characters that contain one asset. " +
          characterUsage,
        inputSchema: z
          .object({
            assetId: assetIdSchema
              .optional()
              .describe("Only the characters that contain this asset (ast_… or sparkray://a/<id>)."),
            cursor: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).default(20),
          })
          .strict(),
        outputSchema: resultOf(characterListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ assetId, cursor, limit }, ctx) =>
        safely(() =>
          client.assets.characters.list({
            ...(assetId === undefined ? {} : { assetId }),
            ...(cursor === undefined ? {} : { cursor }),
            limit,
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "sparkray_character_get",
      {
        title: "Get a SparkRay character",
        description:
          "Read one character with its images in order, each with its uri and a fresh private previewUrl (signed for at most 20 minutes; never store it). An unknown character and one outside this key's library both return 404. " +
          characterUsage,
        inputSchema: z
          .object({
            characterId: z
              .string()
              .min(1)
              .max(40)
              .describe("The character id from sparkray_characters_list."),
          })
          .strict(),
        outputSchema: resultOf(characterSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ characterId }, ctx) =>
        safely(() => client.assets.characters.get(characterId, { signal: ctx.mcpReq.signal })),
    );

    server.registerResource(
      "sparkray-documentation-index",
      "sparkray://docs/index",
      {
        title: "SparkRay documentation index",
        description: "Verified first-party documentation topics and URLs.",
        mimeType: "application/json",
        cacheHint: { ttlMs: 300_000, cacheScope: "public" },
      },
      (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(DOCUMENTATION, null, 2),
          },
        ],
      }),
    );
    server.registerResource(
      "sparkray-openapi-contract",
      "sparkray://contract/openapi",
      {
        title: "SparkRay public OpenAPI contract",
        description: "The package-pinned public API contract used to generate SDK types.",
        mimeType: "application/yaml",
        cacheHint: { ttlMs: 300_000, cacheScope: "public" },
      },
      async (uri) => ({
        contents: [
          { uri: uri.href, mimeType: "application/yaml", text: await readOpenApiContract() },
        ],
      }),
    );

    server.registerPrompt(
      "sparkray_generation_workflow",
      {
        title: "Plan a safe SparkRay generation",
        description:
          "Build a workflow using the live model schema, confirmed task creation, and directly usable results.",
        argsSchema: z.object({ goal: z.string().min(1), model: z.string().optional() }),
      },
      ({ goal, model }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Goal: ${goal}\n${model ? `Candidate model: ${model}\n` : ""}Use sparkray_models_list to discover a model, then sparkray_model_get only if its full live input schema is not already available. Do not invent fields. Call sparkray_task_create directly: it obtains the exact quote and requests confirmation of the USD estimate and maximum charge. Use the separate quote tool only for price comparisons, and health/balance tools only when requested or diagnosing a problem. Preserve the logical idempotency key and accepted task ID. Prefer a verified webhook for long tasks; otherwise use bounded task_wait. A complete verified v2 webhook needs no extra task_get. Use ready output.assets[].url directly without sending the API key to storage; poll only for pending assets or expired URLs. Copy durable results to storage the user controls, or save the ones to reuse with sparkray_asset_save and pass their sparkray://a/ uri later; when the user mentions a file they saved before, find it with sparkray_assets_list.`,
            },
          },
        ],
      }),
    );

    return server;
  };
}

export function createSparkRayMcpServer(options: SparkRayMcpFactoryOptions = {}): McpServer {
  return createSparkRayMcpFactory(options)({ era: "modern" }) as McpServer;
}
