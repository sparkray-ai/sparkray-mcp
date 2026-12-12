import { MCP_VERSION } from "../generated/package-version.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  McpServer,
  type CallToolResult,
  type InputRequiredResult,
  type McpServerFactory,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  collectOutputFiles,
  DOCUMENTATION,
  evaluateQuote,
  isReviewPending,
  isTerminal,
  normalizeMaxCost,
  readOpenApiContract,
  searchDocumentation,
  SparkRayApiError,
  SparkRayAuthenticationError,
  SparkRayBudgetExceededError,
  SparkRayClient,
  SparkRayConcurrencyLimitError,
  SparkRayConflictError,
  SparkRayError,
  SparkRayGoneError,
  SparkRayIdempotencyConflictError,
  SparkRayInsufficientBalanceError,
  SparkRayInvalidRequestError,
  SparkRayNotFoundError,
  SparkRayPaymentRequiredError,
  SparkRayPermissionError,
  SparkRayPriceChangedError,
  SparkRayPricingUnavailableError,
  SparkRayQuoteUnusableError,
  SparkRayRateLimitError,
  SparkRayServerError,
  SparkRaySpendCapExceededError,
  SparkRayTimeoutError,
  SparkRayTransportError,
  SparkRayWaitTimeoutError,
  type CreatedTask,
  type QuoteCheck,
  type SparkRayClientOptions,
  type TaskQuote,
  type TaskRecord,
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
/* A positive decimal USD ceiling the user approved, e.g. "0.25". Plain digits only: no sign, no
   exponent, at most 9 decimals - the SDK's normalizeMaxCost re-checks it before any request. */
const maxCostUsdSchema = z
  .string()
  .regex(/^[0-9]+(?:\.[0-9]{1,9})?$/)
  .describe(
    "The highest USD amount the user explicitly approved for this one request, as a decimal string such as \"0.25\". " +
      "Take it from the user, never invent or raise it yourself. The request is refused, and nothing is created, when the fresh quote's worst case is above it.",
  );
const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "Reuse the idempotencyKey returned by an earlier attempt of this exact request (after a timeout or transport error) so the server returns that task instead of creating and charging a second one. Omit for a new request.",
  );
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
/* Catalog rows are model-specific and the SDK types them loosely on purpose; the output schema
   names the fields an agent reads and lets everything else through, so a new catalog field never
   turns a listing into an "Output validation error". */
const apiModelSchema = z
  .object({
    model: z.string().optional(),
    displayName: z.string().optional(),
    modality: z.string().optional(),
    inputSchema: unknownObjectSchema.optional(),
    pricing: z
      .array(
        z
          .object({
            // Open string so a billing unit added server-side never breaks output validation.
            unit: z
              .string()
              .optional()
              .describe(
                "Known values: per_image, per_second, per_request, per_1k_tokens, per_1k_characters. Treat the set as open and ignore a value you do not recognise.",
              ),
            price: z.string().optional(),
          })
          .passthrough(),
      )
      .optional()
      .describe("Catalog list prices, for comparison only - not the price of a request."),
  })
  .passthrough();
const modelListSchema = z.object({ items: z.array(apiModelSchema) }).passthrough();
const balanceSchema = z
  .object({
    balance: usdStringSchema.describe("USD balance available for new tasks; same as available."),
    available: usdStringSchema,
    held: usdStringSchema.describe("USD reserved by tasks that have not settled yet."),
    currency: z.string(),
  })
  .passthrough();
const usageReportSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    timeZone: z.string().optional(),
    totalCalls: z.number().int().nonnegative(),
    totalSpend: usdStringSchema.describe("Settled final charges in USD for the period."),
    pendingCalls: z.number().int().nonnegative().optional(),
    heldUsd: usdStringSchema
      .optional()
      .describe("USD still reserved by unsettled tasks; not yet charged."),
    days: z.array(unknownObjectSchema).optional(),
    models: z.array(unknownObjectSchema).optional(),
    origins: z.array(unknownObjectSchema).optional(),
    keys: z.array(unknownObjectSchema).optional(),
  })
  .passthrough();
const taskStateFilterSchema = z.union([taskStateSchema, z.array(taskStateSchema).min(1).max(6)]);
const taskContentStateSchema = z
  .enum(["present", "expired", "purged"])
  .describe(
    "Whether the stored content is still there: `expired` means the retention rules removed it, `purged` means the account destroyed it on purpose.",
  );
/* The purge result keeps these fields and deliberately does not pass anything else through.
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
    contentRemovedBy: z.string().optional(),
    billingRetained: z.literal(true),
  })
  .strict();

const costStatusSchema = z
  .enum(["reservation", "final_charge"])
  .describe(
    "How to read cost: `reservation` = USD held while the task is unsettled (not the final charge); `final_charge` = the settled amount charged.",
  );
const outputFileSchema = z
  .object({
    key: z.string().optional(),
    url: z.string().optional(),
    mime: z.string().optional(),
    role: z.string().optional(),
    pending: z.boolean().optional(),
    unavailable: z.boolean().optional(),
  })
  .passthrough();
const taskRecordSchema = z
  .object({
    taskId: z.string(),
    sourceTaskId: z.string().optional(),
    model: z.string(),
    state: taskStateSchema,
    terminal: z.boolean(),
    cost: usdStringSchema.optional(),
    settled: z.boolean().optional(),
    costStatus: costStatusSchema.optional(),
    reviewPending: z
      .boolean()
      .describe(
        "True while the submission is being verified: the task exists and is not a failure. Keep polling this taskId; never create it again.",
      ),
    input: unknownObjectSchema.optional(),
    output: z.unknown().optional(),
    outputFiles: z
      .array(outputFileSchema)
      .optional()
      .describe(
        "Files found in output. URLs are short-lived: use them now, never store them; renew with sparkray_download_url_create and the file key.",
      ),
    errorCode: z.string().optional(),
    errorMessage: z.string().optional(),
    createdAt: z.string().optional(),
    deadlineAt: z.string().optional(),
    completedAt: z.string().optional(),
    contentState: taskContentStateSchema.optional(),
    retention: unknownObjectSchema.optional(),
    purgedAt: z.string().optional(),
    contentRemovedBy: z.string().optional(),
    note: z.string().optional(),
  })
  .passthrough();
const taskListSchema = z.object({
  items: z.array(taskRecordSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
});
/* `uploadTicketSchema` was removed on 2026-09-12: presigned tickets no longer travel through an
   MCP return value. Its only user, `sparkray_upload_prepare`, was replaced by
   `sparkray_upload_file`, for the reasons recorded where that tool is registered. */
const uploadedFileSchema = z
  .object({
    fileId: z.string(),
    status: z.string(),
    bytes: z.number().int().nonnegative(),
    // Open on the way out, unlike the input enum: by the time this is validated the file has
    // already been uploaded, and a type the service learned after this release must not turn that
    // success into an "Output validation error" that hides the URI.
    contentType: z.string(),
    sha256: z.string().optional(),
    uri: z.string(),
    expiresAt: z.string().optional(),
  })
  .passthrough();
const downloadTicketSchema = z
  .object({
    key: z.string(),
    url: z.string().describe("Short-lived signed URL. Use it now; never store, log or share it."),
    expiresAt: z.string(),
  })
  .passthrough();

const TASK_OUTPUT_NOTE =
  "output is model-specific JSON: do not assume one shape. Result files commonly appear under assets, images, videos, audios, outputs, files, resultUrls, urls or data, and outputFiles lists the ones found; text results arrive as text fields. " +
  "Terminal and downloadable are separate facts: check contentState (present / expired / purged).";

function resultOf<T extends z.ZodType>(result: T): z.ZodObject<{ result: T }> {
  return z.object({ result });
}

/* The real quote (CONTRACT §3). It is an estimate, not a locked price, and it reserves nothing. */
const taskQuoteSchema = z
  .object({
    model: z.string().optional(),
    amountUsd: z.string().optional(),
    amount: z.string().optional(),
    currency: z.string().optional(),
    unit: z.string().optional(),
    quantity: z.string().optional(),
    priceType: z.string().optional(),
    expectedAmountUsd: z.string().optional(),
    maxAmountUsd: z.string().optional(),
    regularAmountUsd: z.string().optional(),
    serverTime: z.string().optional(),
  })
  .passthrough();
const quoteResultSchema = z.object({
  priceKind: z.literal("quote"),
  model: z.string(),
  amountUsd: usdStringSchema.describe(
    "USD that would be reserved for this exact input. An estimate: nothing is reserved or created by quoting.",
  ),
  worstCaseUsd: usdStringSchema.describe(
    "The highest USD amount this request may reserve. Show this to the user before asking to approve a spend.",
  ),
  maxCostUsd: usdStringSchema
    .optional()
    .describe("The ceiling that was checked, when one was given."),
  quote: taskQuoteSchema,
  note: z.string(),
});
const createdTaskSchema = z
  .object({
    taskId: z.string(),
    state: taskStateSchema,
    model: z.string().optional(),
    sourceTaskId: z.string().optional(),
    estimatedCost: usdStringSchema
      .optional()
      .describe("USD reserved (held) for this task. Not the final charge."),
    costStatus: z.literal("reservation"),
    quotedAmountUsd: usdStringSchema.describe("The quoted amount sent as expectedCost."),
    worstCaseUsd: usdStringSchema,
    maxCostUsd: usdStringSchema.optional(),
    confirmedBy: z
      .enum(["user_confirmation", "max_cost_usd"])
      .describe(
        "How the spend was approved: an explicit confirmation shown to the user, or the maxCostUsd ceiling the user gave.",
      ),
    pendingVerification: z.boolean(),
    idempotencyKey: z
      .string()
      .describe("The Idempotency-Key that was sent. Reuse it with the unchanged request to replay safely."),
    createdAt: z.string().optional(),
    requestId: z.string().optional(),
    note: z.string(),
  })
  .passthrough();

/* Asset shapes use open strings for kind and source on purpose: an output schema that pins an enum
   makes the MCP SDK reject the whole result the day the server adds a value. */
const assetSchema = z
  .object({
    id: z.string(),
    uri: z
      .string()
      .describe(
        "Stable sparkray://a/<id> reference. Put it in any media field of a model input; it works until the asset is deleted.",
      ),
    name: z.string(),
    kind: z.string().describe("Known values: image, video, audio."),
    contentType: z.string(),
    bytes: z.number().int().nonnegative(),
    source: z.string().describe("Known values: task_output, upload."),
    sourceId: z.string().optional(),
    url: z
      .string()
      .optional()
      .describe("Short-lived signed preview URL; empty when signing failed. Never store or share it; keep uri instead."),
    favorite: z.boolean().optional(),
    tags: z.array(z.string()).optional(),
    model: z.string().optional(),
    createdAt: z.string().optional(),
  })
  .passthrough();
const assetListSchema = z
  .object({
    items: z.array(assetSchema),
    usage: unknownObjectSchema.optional(),
    limits: unknownObjectSchema.optional(),
  })
  .passthrough();
const assetDeletedSchema = z.object({ id: z.string(), deleted: z.literal(true) }).passthrough();

/* What a confirmation round carries between the two MCP round trips. The quoted amount and worst
   case travel inside the signed, TTL-bound request state, so the create that follows an "accept"
   sends exactly the amount the user was shown as expectedCost. */
const billableStateSchema = z.object({
  action: z.enum(["create_task", "retry_task", "purge_task", "delete_asset"]),
  fingerprint: z.string(),
  idempotencyKey: z.string(),
  amountUsd: z.string().optional(),
  worstCaseUsd: z.string().optional(),
  maxCostUsd: z.string().optional(),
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
] as const;

export interface SparkRayMcpFactoryOptions {
  client?: SparkRayClient;
  clientOptions?: SparkRayClientOptions;
  stateSecret?: string | Uint8Array;
  stateTtlSeconds?: number;
  principalBinding?: string;
  /** Disable local filesystem reads when serving remote HTTP clients. Defaults to true. */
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
function withPlainInputSchema<T extends Record<string, unknown>>(model: T): T {
  if (model.inputSchema === undefined || model.inputSchema === null) return model;
  return { ...model, inputSchema: stripSchemaInternals(model.inputSchema) };
}

/** What the model should do next for each class of failure (CONTRACT §1, §3, §4). */
function errorAction(error: unknown): string | undefined {
  if (error instanceof SparkRayQuoteUnusableError)
    return "No usable USD price was quoted, so nothing was created. Do not create this task; tell the user the price could not be determined and try again later.";
  if (error instanceof SparkRayBudgetExceededError)
    return `Nothing was created: the quoted worst case USD ${error.worstCaseUsd} is above the approved maximum USD ${error.maxCostUsd}. Show the user the new amount and only retry with a higher maxCostUsd if the user explicitly approves it.`;
  if (error instanceof SparkRayWaitTimeoutError)
    return `Task ${error.taskId} still exists and keeps running (and is billed normally). Resume waiting with sparkray_task_wait or sparkray_task_get for this taskId; never create the task again.`;
  if (error instanceof SparkRayPriceChangedError)
    return "Nothing was created: the price went up after the quote. Quote again, show the user the new USD amount and ask again; never resubmit automatically at a higher price.";
  if (error instanceof SparkRayIdempotencyConflictError)
    return "This idempotency key was already used for a different request. Use a new key for a changed request; reuse a key only with the unchanged request.";
  if (error instanceof SparkRayPricingUnavailableError)
    return "Pricing is temporarily unavailable, so nothing was created. Retry the quote shortly; do not create without a usable quote.";
  if (error instanceof SparkRayInsufficientBalanceError)
    return "The USD balance is too low for this request. The user can top up their balance on sparkray.ai.";
  if (error instanceof SparkRaySpendCapExceededError)
    return "A spend cap on this key or workspace is reached. The account owner can raise it in the SparkRay console.";
  if (error instanceof SparkRayPaymentRequiredError)
    return "The request needs payment that is not available. Check the balance with sparkray_balance_get.";
  if (error instanceof SparkRayPermissionError)
    return error.kind === "missing_capability"
      ? "This API key lacks the permission for this tool. The user can create a key with that permission in the SparkRay console; topping up does not help."
      : "This API key is not allowed to do this (model or client IP restriction). Topping up does not help.";
  if (error instanceof SparkRayAuthenticationError)
    return "The API key is missing, invalid, revoked or expired. Ask the user to check SPARKRAY_API_KEY in the MCP server configuration.";
  if (error instanceof SparkRayConcurrencyLimitError)
    return "Too many tasks are running. Wait for a running task to finish (sparkray_task_wait), then try again.";
  if (error instanceof SparkRayRateLimitError)
    return "Rate limited. Wait before trying again (respect retryAfterSeconds when present).";
  if (error instanceof SparkRayNotFoundError)
    return "Not found. A key only sees tasks it created itself; check the ID.";
  if (error instanceof SparkRayGoneError)
    return "The output is no longer available (retention ended or the content was purged).";
  if (error instanceof SparkRayConflictError)
    return "The request conflicts with the task's current state (for example not settled yet, being verified, or not retryable). Read the task with sparkray_task_get before doing anything else.";
  if (error instanceof SparkRayInvalidRequestError)
    return "The request was rejected as invalid. Fix the parameters (re-read the model's input schema with sparkray_model_get) and try again.";
  if (error instanceof SparkRayServerError)
    return "SparkRay had a temporary problem. Try again shortly.";
  if (error instanceof SparkRayTimeoutError || error instanceof SparkRayTransportError)
    return "The network call did not complete. For a task create or retry, call the tool again with the same idempotencyKey and unchanged arguments - never a new key - so no second task is created.";
  return undefined;
}

function toolError(error: unknown, extra: Record<string, unknown> = {}): CallToolResult {
  const message = error instanceof Error ? error.message : "unknown error";
  const action = errorAction(error);
  const details: Record<string, unknown> = {
    error: message,
    ...(error instanceof SparkRayError ? { type: error.name } : {}),
  };
  if (error instanceof SparkRayApiError) {
    details.status = error.status;
    if (error.code !== undefined) details.code = error.code;
    if (error.reason !== undefined) details.reason = error.reason;
    if (error.requestId !== undefined) details.requestId = error.requestId;
    if (error.retryAfterSeconds !== undefined) details.retryAfterSeconds = error.retryAfterSeconds;
  }
  if (error instanceof SparkRayWaitTimeoutError) {
    details.taskId = error.taskId;
    details.taskStillExists = true;
    if (error.lastTask !== undefined) details.lastState = error.lastTask.state;
  }
  if (error instanceof SparkRayBudgetExceededError) {
    details.worstCaseUsd = error.worstCaseUsd;
    details.maxCostUsd = error.maxCostUsd;
  }
  if (error instanceof SparkRayQuoteUnusableError) details.reason = error.reason;
  Object.assign(details, extra);
  if (action !== undefined) details.action = action;
  return { isError: true, content: [{ type: "text", text: JSON.stringify(details) }] };
}

/** A task record as the model sees it: cost labeled, review state spelled out, files listed. */
function describeTask(task: TaskRecord): Record<string, unknown> {
  const reviewPending = isReviewPending(task);
  const terminal = isTerminal(task);
  const costStatus =
    task.cost === undefined ? undefined : task.settled === true ? "final_charge" : "reservation";
  let note: string | undefined;
  if (reviewPending)
    note =
      "The task exists and its submission is being verified. Keep polling this taskId; do not resubmit or create it again.";
  else if (!terminal)
    note = "Not finished yet. Poll with sparkray_task_wait; do not create the task again.";
  else if (costStatus === "reservation")
    note = "Finished, but the charge is not settled yet: cost is still the reservation, not the final charge.";
  const files = task.output === undefined ? [] : collectOutputFiles(task.output);
  return {
    ...task,
    terminal,
    reviewPending,
    ...(costStatus === undefined ? {} : { costStatus }),
    ...(files.length === 0 ? {} : { outputFiles: files }),
    ...(note === undefined ? {} : { note }),
  };
}

function describeCreated(
  task: CreatedTask,
  check: Pick<QuoteCheck, "amountUsd" | "worstCaseUsd" | "maxCostUsd">,
  confirmedBy: "user_confirmation" | "max_cost_usd",
): Record<string, unknown> {
  return {
    ...task,
    costStatus: "reservation",
    quotedAmountUsd: check.amountUsd,
    worstCaseUsd: check.worstCaseUsd,
    ...(check.maxCostUsd === undefined ? {} : { maxCostUsd: check.maxCostUsd }),
    confirmedBy,
    note: task.pendingVerification
      ? "The task exists and is being verified. Keep this taskId and poll it with sparkray_task_wait; never resubmit."
      : "Accepted. estimatedCost is the USD reserved, not the final charge; the final charge is known once the task is settled. Poll with sparkray_task_wait; never create it again.",
  };
}

function quoteSummary(quote: TaskQuote, check: QuoteCheck): string {
  const worst =
    check.worstCaseUsd === check.amountUsd ? "" : `, at most USD ${check.worstCaseUsd}`;
  const ceiling = check.maxCostUsd === undefined ? "" : ` (your maximum: USD ${check.maxCostUsd})`;
  return `Quoted price: USD ${check.amountUsd}${worst}${ceiling}${quote.unit ? `, billed ${quote.quantity ?? "1"} × ${quote.unit}` : ""}. This is an estimate, not a locked price; if the price goes up before submission the request is refused and nothing is created.`;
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
      "local filesystem uploads are disabled on a remote MCP server; run the MCP server locally (stdio) to upload files from this computer",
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
   Creating or retrying a task has already taken a free quote (and, for a retry, read the source
   task) before the confirmation appears - those create no task, hold no funds and cost nothing, but
   they are genuine SparkRay requests, so "no SparkRay request was made" would be false of them.
   Purge and asset deletion send nothing at all before confirmation. */
function declinedMessage(action: BillableState["action"]): string {
  switch (action) {
    case "create_task":
      return "operation declined; no task was created and no funds were reserved or charged (only the free price quote had been requested)";
    case "retry_task":
      return "operation declined; no retry task was created and no funds were reserved or charged (only the source task and the free price quote had been read)";
    case "purge_task":
      return "operation declined; nothing was destroyed and no SparkRay request was made";
    case "delete_asset":
      return "operation declined; the asset was not deleted and no SparkRay request was made";
  }
}

const SPEND_CONFIRMATION_UNAVAILABLE =
  "This MCP client cannot show a spend confirmation, so nothing was quoted or created. " +
  "Use the two-step flow instead: call sparkray_task_quote with the same model and input, show the user worstCaseUsd, " +
  "and only if the user approves that amount call this tool again with maxCostUsd set to the amount the user approved.";

function confirmationUnavailable(action: "purge_task" | "delete_asset"): string {
  const what = action === "purge_task" ? "destroying task content" : "deleting an asset";
  return `This MCP client cannot show a confirmation, and ${what} is permanent, so nothing was done and no SparkRay request was made. Use an MCP client that supports confirmations (form elicitation), or do it in the SparkRay console.`;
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
          "Use the live model catalog as the only source of model IDs and input schemas. Reading models, quotes, tasks, balance and usage is free. " +
          "Spending money is always quote -> user approval -> create: sparkray_task_create and sparkray_task_retry take a free quote and ask the user to confirm the USD amount when this client supports confirmations; when it does not, call sparkray_task_quote, show the user worstCaseUsd, and pass only the amount the user approved as maxCostUsd. Never choose or raise maxCostUsd yourself. If a quote has no usable USD amount, nothing may be created. " +
          "Keep every taskId and idempotencyKey you get back. After a timeout or transport error on a create, call again with the same idempotencyKey and unchanged arguments; never create under a new key. A task with reviewPending or pendingVerification exists and is being verified: keep polling, never resubmit. A wait timeout does not stop the task: resume waiting with the same taskId. " +
          "A task's cost is a reservation until settled is true, then the final charge. There is no cancel API. sparkray_task_purge permanently deletes a finished task's inputs and outputs (billing records stay); call it only for a task the user named. " +
          "When the user refers to a file on their own computer, call sparkray_upload_file with the absolute path and put the returned sparkray:// URI in the model input; ask the user for the full path rather than guessing a folder. To keep a file for later generations, save it with sparkray_asset_save and use the returned sparkray://a/<id> uri; uploads (sparkray://f/) are temporary.",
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

    /* Whether this client can show a form confirmation. Modern (2026-07-28) requests carry the
       client's capabilities in the per-request envelope; 2025-era connections declared them at
       initialize. A bare `elicitation: {}` means form support. Anything unknown counts as "cannot
       confirm" - the safe direction, because it only ever leads to a refusal. */
    function canConfirm(ctx: ServerContext): boolean {
      const envelope = ctx.mcpReq.envelope as
        | { clientCapabilities?: { elicitation?: { form?: unknown; url?: unknown } } }
        | undefined;
      const capabilities = (envelope?.clientCapabilities ?? server.server.getClientCapabilities()) as
        | { elicitation?: { form?: unknown; url?: unknown } }
        | undefined;
      const elicitation = capabilities?.elicitation;
      if (elicitation === undefined || elicitation === null) return false;
      return elicitation.form !== undefined || elicitation.url === undefined;
    }

    type Confirmation =
      | { kind: "first_round" }
      | { kind: "accepted"; state: BillableState }
      | { kind: "refused"; result: CallToolResult };

    /* Reads the second round of a confirmation. Only an explicit accept with `confirm: true` on a
       state minted for exactly these arguments proceeds; a decline, a cancel, an accept without
       `confirm: true`, a missing answer or a mismatched state all end without any request. */
    function readConfirmation(
      action: BillableState["action"],
      args: Record<string, unknown>,
      ctx: ServerContext,
    ): Confirmation {
      const parsed = billableStateSchema.safeParse(ctx.mcpReq.requestState<BillableState>());
      if (!parsed.success) return { kind: "first_round" };
      const state = parsed.data;
      if (state.action !== action || state.fingerprint !== fingerprint(action, args)) {
        return {
          kind: "refused",
          result: toolError(
            new Error("confirmed request state does not match the current tool arguments; nothing was done"),
          ),
        };
      }
      const confirmation = acceptedContent(
        ctx.mcpReq.inputResponses,
        CONFIRMATION_KEY,
        confirmationSchema,
      );
      if (confirmation?.confirm === true) return { kind: "accepted", state };
      return { kind: "refused", result: toolError(new Error(declinedMessage(action))) };
    }

    async function askToConfirm(
      state: BillableState,
      ctx: ServerContext,
      message: string,
    ): Promise<InputRequiredResult> {
      return inputRequired({
        inputRequests: {
          [CONFIRMATION_KEY]: inputRequired.elicit({ message, requestedSchema: confirmationSchema }),
        },
        requestState: await codec.mint(state, ctx),
      });
    }

    /* The shared first round of create and retry (CONTRACT §3): the quote has already been taken;
       an unusable quote or one over the ceiling has already thrown. With a client that can confirm,
       ask the user about this exact amount. Without one, maxCostUsd is required - checked before
       any request by the caller - and stands in for the confirmation. */
    async function spendRound(
      action: "create_task" | "retry_task",
      args: Record<string, unknown>,
      ctx: ServerContext,
      quote: TaskQuote,
      check: QuoteCheck,
      idempotencyKey: string,
      question: string,
      submit: (expectedCost: string, idempotencyKey: string) => Promise<CreatedTask>,
    ): Promise<CallToolResult | InputRequiredResult> {
      if (!canConfirm(ctx)) {
        try {
          return jsonResult(
            describeCreated(await submit(check.amountUsd, idempotencyKey), check, "max_cost_usd"),
          );
        } catch (error) {
          return toolError(error, { idempotencyKey });
        }
      }
      return askToConfirm(
        {
          action,
          fingerprint: fingerprint(action, args),
          idempotencyKey,
          amountUsd: check.amountUsd,
          worstCaseUsd: check.worstCaseUsd,
          ...(check.maxCostUsd === undefined ? {} : { maxCostUsd: check.maxCostUsd }),
        },
        ctx,
        `${question} ${quoteSummary(quote, check)} Reply confirm=true only if the user approves this amount. Idempotency-Key: ${idempotencyKey}`,
      );
    }

    async function confirmedSpend(
      state: BillableState,
      submit: (expectedCost: string, idempotencyKey: string) => Promise<CreatedTask>,
    ): Promise<CallToolResult> {
      const { amountUsd, worstCaseUsd } = state;
      if (amountUsd === undefined || worstCaseUsd === undefined) {
        return toolError(new Error("the confirmed quote is missing; nothing was created"));
      }
      try {
        return jsonResult(
          describeCreated(
            await submit(amountUsd, state.idempotencyKey),
            {
              amountUsd,
              worstCaseUsd,
              ...(state.maxCostUsd === undefined ? {} : { maxCostUsd: state.maxCostUsd }),
            },
            "user_confirmation",
          ),
        );
      } catch (error) {
        return toolError(error, { idempotencyKey: state.idempotencyKey });
      }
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
          "Discover enabled models with their catalog prices. Free and read-only. Fetch only the selected model for its schema, or set includeSchema to reuse complete records without another model_get call. " +
          "Returned input schemas are plain JSON Schema; display-only and rate-card annotations are removed. " +
          "Catalog prices are list prices for comparison only - never use them as the price of a request: some input values change the price, and only sparkray_task_quote gives the amount for an exact request.",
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
          return { ...list, items: (list.items ?? []).map((item) => withPlainInputSchema(item)) };
        }),
    );

    server.registerTool(
      "sparkray_model_get",
      {
        title: "Get one SparkRay model",
        description:
          "Return one exact model, its live input schema and catalog pricing. Free and read-only. Reuse a complete record already obtained from models_list with includeSchema. " +
          "The input schema is plain JSON Schema; display-only and rate-card annotations are removed. " +
          "Some input values change the price, so catalog prices are for comparison only; sparkray_task_quote gives the amount for an exact request.",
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
          "Return the USD balance available for new tasks and the USD held by unsettled tasks, as exact decimal strings. Free and read-only. Not a prerequisite for task creation. Needs the read_balance permission on the key.",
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
        title: "Get SparkRay usage",
        description:
          "Report task counts and spend for a period. Free and read-only. from and to are UTC dates (YYYY-MM-DD), both inclusive; the default is the last 30 days. " +
          "totalSpend is settled final charges in USD; heldUsd is still reserved by unsettled tasks and not yet charged. " +
          "This is not the balance and not a generation prerequisite. Needs the read_usage permission on the key.",
        inputSchema: z
          .object({
            from: z.iso.date().optional().describe("Inclusive UTC date, YYYY-MM-DD."),
            to: z.iso.date().optional().describe("Inclusive UTC date, YYYY-MM-DD."),
            model: z.string().min(1).optional(),
            state: z.string().min(1).optional(),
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
      async ({ from, to, model, state }, ctx) =>
        safely(() =>
          client.getUsage({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(model === undefined ? {} : { model }),
            ...(state === undefined ? {} : { state }),
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "sparkray_tasks_list",
      {
        title: "List tasks created by this key",
        description:
          "List tasks created by the current API key, newest first, one page at a time. Free and read-only. " +
          "from is inclusive and to is exclusive (RFC 3339 or YYYY-MM-DD, UTC). Keep the filters unchanged across pages and pass nextCursor back as cursor; never build a cursor yourself. limit is 1-100. " +
          "cost is the reservation until settled is true, then the final charge (see costStatus). " +
          "Not a polling endpoint; use sparkray_task_wait for one task. Needs the read_tasks permission.",
        inputSchema: z
          .object({
            from: z.string().min(1).optional(),
            to: z.string().min(1).optional(),
            state: taskStateFilterSchema.optional(),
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
        safely(async () => {
          const page = await client.listTasks({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(state === undefined ? {} : { state }),
            ...(model === undefined ? {} : { model }),
            ...(limit === undefined ? {} : { limit }),
            ...(cursor === undefined ? {} : { cursor }),
            signal: ctx.mcpReq.signal,
          });
          return { ...page, items: page.items.map(describeTask) };
        }),
    );

    server.registerTool(
      "sparkray_task_get",
      {
        title: "Get a SparkRay task",
        description:
          "Read one task created by the current API key. Free and read-only. A task of another key, and an unknown ID, are both 404. " +
          "cost is the reservation until settled is true, then the final charge (see costStatus). " +
          "reviewPending=true means the task exists and is being verified: keep polling, never resubmit. " +
          TASK_OUTPUT_NOTE,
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
        safely(async () => describeTask(await client.getTask(taskId, { signal: ctx.mcpReq.signal }))),
    );

    server.registerTool(
      "sparkray_task_wait",
      {
        title: "Wait for a SparkRay task",
        description:
          "Poll one task until it reaches a terminal state (succeeded, failed, expired, canceled), for up to timeoutSeconds (default 60, at most 300). Free and read-only. " +
          "Polling starts at about 2 seconds and backs off to 5; an explicit intervalSeconds stays fixed. " +
          "If the wait times out, the result is an error that carries the taskId: the task keeps running and is billed normally - call this tool again with the same taskId, never create the task again. " +
          "A failed, expired or canceled task is returned (not thrown) with errorCode and errorMessage. " +
          TASK_OUTPUT_NOTE,
        inputSchema: z.object({
          taskId: z.string().min(1),
          intervalSeconds: z
            .number()
            .int()
            .min(1)
            .max(60)
            .optional()
            .describe("Fixed polling interval in seconds. Omit to use the adaptive backoff."),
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
        safely(async () =>
          describeTask(
            await client.waitForTask(taskId, {
              ...(intervalSeconds === undefined ? {} : { intervalMs: intervalSeconds * 1_000 }),
              timeoutMs: timeoutSeconds * 1_000,
              signal: ctx.mcpReq.signal,
            }),
          ),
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
        title: "Create a fresh download URL for a task output",
        description:
          "Create a short-lived signed URL for one output file of a task created by the current key, when the URL in the task output has expired. Free; reserves and charges nothing. " +
          "Pass the file key from outputFiles. Use the URL right away; never store, log or share it. A 410 means the output is no longer available. Needs the read_tasks permission.",
        inputSchema: z.object({
          taskId: z.string().min(1),
          key: z.string().min(1).optional().describe("The output file key from outputFiles."),
        }),
        outputSchema: resultOf(downloadTicketSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ taskId, key }, ctx) =>
        safely(() => client.createDownloadUrl(taskId, key, { signal: ctx.mcpReq.signal })),
    );

    const quoteTaskSchema = z.object({
      model: z.string().min(1),
      input: z.record(z.string(), z.unknown()),
      maxCostUsd: maxCostUsdSchema
        .optional()
        .describe("Optional: also check the quote against this USD ceiling."),
    });
    const createTaskSchema = z.object({
      model: z.string().min(1),
      input: z.record(z.string(), z.unknown()),
      maxCostUsd: maxCostUsdSchema.optional(),
      webhookUrl: z
        .string()
        .min(1)
        .optional()
        .describe("Optional public HTTPS URL that receives task.succeeded / task.failed."),
      idempotencyKey: idempotencyKeySchema.optional(),
    });

    server.registerTool(
      "sparkray_task_quote",
      {
        title: "Quote an exact SparkRay request (free)",
        description:
          "Get the USD price for an exact model and input without creating anything. Free and read-only: nothing is created, reserved or charged. " +
          "Returns amountUsd (what would be reserved) and worstCaseUsd (the highest amount the request may reserve). A quote is an estimate, not a locked price. " +
          "If no usable USD amount comes back, the result is an error: do not create the task. " +
          "Use this as step one when the client cannot show confirmations: show the user worstCaseUsd, then pass the amount the user approves as maxCostUsd to sparkray_task_create.",
        inputSchema: quoteTaskSchema,
        outputSchema: resultOf(quoteResultSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ model, input, maxCostUsd }, ctx) =>
        safely(async () => {
          const ceiling = normalizeMaxCost(maxCostUsd);
          const quote = await client.quoteTask({ model, input }, { signal: ctx.mcpReq.signal });
          const check = evaluateQuote(quote, ceiling === undefined ? {} : { maxCostUsd: ceiling });
          return {
            priceKind: "quote" as const,
            model,
            amountUsd: check.amountUsd,
            worstCaseUsd: check.worstCaseUsd,
            ...(check.maxCostUsd === undefined ? {} : { maxCostUsd: check.maxCostUsd }),
            quote,
            note: "A free estimate: nothing was created, reserved or charged. Ask the user to approve worstCaseUsd before any paid step.",
          };
        }),
    );

    server.registerTool(
      "sparkray_task_create",
      {
        title: "Create a paid SparkRay task",
        description:
          "Create an asynchronous task. This spends money: the quoted USD amount is reserved now and the final charge is settled when the task ends. " +
          "Every call takes a fresh free quote first and creates nothing when the quote has no usable USD amount, when its worst case is above maxCostUsd, or when the price rose before submission. " +
          "If this MCP client supports confirmations, the user is shown the USD amount and must accept; declining or cancelling creates nothing. " +
          "If it does not, maxCostUsd is required: first call sparkray_task_quote, show the user worstCaseUsd, and pass the amount the user approved as maxCostUsd. Never choose maxCostUsd yourself. " +
          "The result echoes idempotencyKey: after a timeout or transport error, call again with that same key and unchanged arguments so the server returns the same task instead of a second paid one. " +
          "pendingVerification=true means the task exists and is being verified: keep the taskId and poll, never resubmit.",
        inputSchema: createTaskSchema,
        outputSchema: resultOf(createdTaskSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        const submit = (expectedCost: string, idempotencyKey: string): Promise<CreatedTask> =>
          client.createTask(
            {
              model: args.model,
              input: args.input,
              ...(args.webhookUrl === undefined ? {} : { webhookUrl: args.webhookUrl }),
              expectedCost,
            },
            { idempotencyKey, signal: ctx.mcpReq.signal },
          );
        const confirmation = readConfirmation("create_task", args, ctx);
        if (confirmation.kind === "refused") return confirmation.result;
        if (confirmation.kind === "accepted") return confirmedSpend(confirmation.state, submit);

        const idempotencyKey = args.idempotencyKey ?? randomUUID();
        try {
          const ceiling = normalizeMaxCost(args.maxCostUsd);
          if (ceiling === undefined && !canConfirm(ctx)) {
            return toolError(new Error(SPEND_CONFIRMATION_UNAVAILABLE));
          }
          const quote = await client.quoteTask(
            { model: args.model, input: args.input },
            { signal: ctx.mcpReq.signal },
          );
          const check = evaluateQuote(quote, ceiling === undefined ? {} : { maxCostUsd: ceiling });
          return await spendRound(
            "create_task",
            args,
            ctx,
            quote,
            check,
            idempotencyKey,
            `Create a paid task with ${args.model}?`,
            submit,
          );
        } catch (error) {
          return toolError(error);
        }
      },
    );

    const retryTaskSchema = z.object({
      taskId: z.string().min(1).describe("The source task to run again as a new task."),
      maxCostUsd: maxCostUsdSchema.optional(),
      idempotencyKey: idempotencyKeySchema.optional(),
    });
    server.registerTool(
      "sparkray_task_retry",
      {
        title: "Retry a SparkRay task as a new paid task",
        description:
          "Run a finished task's retained request again as a NEW paid task (the source task is unchanged). This spends money. " +
          "The source task is read and its request quoted for free first; nothing is created when its input is no longer retained, when the quote has no usable USD amount, when the worst case is above maxCostUsd, or when the price rose. " +
          "If this MCP client supports confirmations, the user must accept the USD amount; otherwise maxCostUsd is required and must be an amount the user approved (get it from sparkray_task_quote with the source task's model and input). " +
          "Reuse the echoed idempotencyKey after a timeout or transport error. A 409 means the task cannot be retried (being verified, content purged, or part of a batch).",
        inputSchema: retryTaskSchema,
        outputSchema: resultOf(createdTaskSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        const submit = (expectedCost: string, idempotencyKey: string): Promise<CreatedTask> =>
          client.retryTask(args.taskId, { expectedCost, idempotencyKey, signal: ctx.mcpReq.signal });
        const confirmation = readConfirmation("retry_task", args, ctx);
        if (confirmation.kind === "refused") return confirmation.result;
        if (confirmation.kind === "accepted") return confirmedSpend(confirmation.state, submit);

        const idempotencyKey = args.idempotencyKey ?? randomUUID();
        try {
          const ceiling = normalizeMaxCost(args.maxCostUsd);
          if (ceiling === undefined && !canConfirm(ctx)) {
            return toolError(new Error(SPEND_CONFIRMATION_UNAVAILABLE));
          }
          const source = await client.getTask(args.taskId, { signal: ctx.mcpReq.signal });
          if (source.input === undefined) {
            return toolError(
              new Error(
                `the request of task ${args.taskId} is no longer retained, so the retry cannot be priced; nothing was created`,
              ),
            );
          }
          const quote = await client.quoteTask(
            { model: source.model, input: source.input },
            { signal: ctx.mcpReq.signal },
          );
          const check = evaluateQuote(quote, ceiling === undefined ? {} : { maxCostUsd: ceiling });
          return await spendRound(
            "retry_task",
            args,
            ctx,
            quote,
            check,
            idempotencyKey,
            `Retry task ${args.taskId} (${source.model}) as a new paid task?`,
            submit,
          );
        } catch (error) {
          return toolError(error);
        }
      },
    );

    server.registerTool(
      "sparkray_task_purge",
      {
        title: "Permanently delete a task's stored content",
        description:
          "Permanently delete one task's stored content: its inputs (prompt and other input) and its outputs (result payload and generated media). It cannot be undone. " +
          "This is NOT cancel: there is no cancel API, a queued or running task keeps running, and purging it is refused (409) until it has finished and settled - wait with sparkray_task_wait first. " +
          "Billing records stay: the charge, model, state and timestamps remain queryable, and nothing is refunded. Repeating the call on an already purged task changes nothing. " +
          "Download any result the user still wants first. The user must confirm in a confirmation dialog; a client that cannot show one cannot purge. Needs the purge_tasks permission.",
        inputSchema: z.object({
          taskId: z
            .string()
            .min(1)
            .describe(
              "The exact task whose content should be deleted. Only call this for a task the user named; never sweep task history on your own initiative.",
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
      async (args, ctx) => {
        const confirmation = readConfirmation("purge_task", args, ctx);
        if (confirmation.kind === "refused") return confirmation.result;
        if (confirmation.kind === "first_round") {
          if (!canConfirm(ctx)) return toolError(new Error(confirmationUnavailable("purge_task")));
          return askToConfirm(
            { action: "purge_task", fingerprint: fingerprint("purge_task", args), idempotencyKey: "" },
            ctx,
            `Permanently delete the stored inputs and outputs of task ${args.taskId}? This is not cancel and cannot be undone. Billing records are kept.`,
          );
        }
        return safely(async () => {
          const purged = await client.purgeTask(args.taskId, { signal: ctx.mcpReq.signal });
          /* Projected through an allow-list rather than forwarding the server's response verbatim;
             see the comment on purgeTaskResultSchema. */
          return {
            taskId: purged.taskId,
            contentState: purged.contentState,
            ...(purged.purgedAt === undefined ? {} : { purgedAt: purged.purgedAt }),
            ...(purged.contentRemovedBy === undefined
              ? {}
              : { contentRemovedBy: purged.contentRemovedBy }),
            billingRetained: true as const,
          };
        });
      },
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
          "List the files saved in the asset library this key reaches, newest first unless sort says otherwise. Free and read-only. Every matching asset comes back in one response. " +
          "Each item's uri (sparkray://a/<id>) goes straight into any media field of a model input - no upload or download step. " +
          "url is a short-lived signed preview; use it to show the file, never store it. Needs the read_assets permission.",
        inputSchema: z
          .object({
            kind: z.enum(["image", "video", "audio"]).optional(),
            source: z
              .enum(["task_output", "upload"])
              .optional()
              .describe("Only assets saved from this source."),
            query: z
              .string()
              .max(120)
              .optional()
              .describe("Case-insensitive part of the asset name, model or tags."),
            favorite: z
              .boolean()
              .optional()
              .describe("true lists only favorites, false only assets that are not favorites."),
            sort: z
              .enum(["recent", "oldest", "name", "size"])
              .optional()
              .describe("recent (default, newest first), oldest, name (A to Z) or size (largest first)."),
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
      async ({ kind, source, query, favorite, sort }, ctx) =>
        safely(() =>
          client.assets.list({
            ...(kind === undefined ? {} : { kind }),
            ...(source === undefined ? {} : { source }),
            ...(query === undefined ? {} : { q: query }),
            ...(favorite === undefined ? {} : { favorite }),
            ...(sort === undefined ? {} : { sort }),
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "sparkray_asset_save",
      {
        title: "Save a file to the SparkRay asset library",
        description:
          "Keep a file in the asset library until it is deleted, and return its sparkray://a/<id> uri for later model inputs. No task is created and nothing is charged for generation. " +
          "Give exactly one source: taskId (an output of one of this key's tasks; key picks which output, the first by default), " +
          "path (an absolute path to a file on this computer, uploaded first), or fileId (a committed sparkray://f/ upload). " +
          "Saving the same task output or upload again returns the existing asset. Needs the manage_assets permission.",
        inputSchema: z
          .object({
            taskId: z.string().min(1).optional(),
            key: z
              .string()
              .min(1)
              .optional()
              .describe("With taskId: the output file key (from outputFiles)."),
            path: z
              .string()
              .min(1)
              .optional()
              .describe("Absolute path to a file on this computer, as the user gave it."),
            contentType: uploadContentTypeSchema
              .optional()
              .describe("With path: only when the file extension is missing or wrong."),
            fileId: z
              .string()
              .min(1)
              .optional()
              .describe("A committed upload: fil_… or sparkray://f/…"),
            name: z
              .string()
              .min(1)
              .max(120)
              .optional()
              .describe("Up to 120 characters; a path defaults to its file name."),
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
          const given = (["taskId", "path", "fileId"] as const).filter(
            (field) => args[field] !== undefined,
          );
          if (given.length !== 1) {
            throw new SparkRayApiError(
              "give exactly one of taskId, path or fileId to say which file to save",
              { status: 400 },
            );
          }
          if (args.taskId === undefined && args.key !== undefined) {
            throw new SparkRayApiError("key picks a task output, so it needs taskId", {
              status: 400,
            });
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
            return client.assets.create(
              {
                source: "task_output",
                taskId: args.taskId,
                ...(args.key === undefined ? {} : { key: args.key }),
                ...name,
              },
              options,
            );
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
          "Change an asset's name. Its sparkray://a/<id> uri stays the same, so model inputs that already use it keep working. Needs the manage_assets permission.",
        inputSchema: z.object({ assetId: assetIdSchema, name: z.string().min(1).max(120) }).strict(),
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
          "Permanently delete one asset from the library. Its sparkray://a/<id> uri stops working in new requests at once and the stored file is removed; there is no undo. " +
          "Only delete an asset the user named. The user must confirm in a confirmation dialog; a client that cannot show one cannot delete. Needs the manage_assets permission.",
        inputSchema: z.object({ assetId: assetIdSchema }).strict(),
        outputSchema: resultOf(assetDeletedSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        const confirmation = readConfirmation("delete_asset", args, ctx);
        if (confirmation.kind === "refused") return confirmation.result;
        if (confirmation.kind === "first_round") {
          if (!canConfirm(ctx)) return toolError(new Error(confirmationUnavailable("delete_asset")));
          return askToConfirm(
            {
              action: "delete_asset",
              fingerprint: fingerprint("delete_asset", args),
              idempotencyKey: "",
            },
            ctx,
            `Permanently delete asset ${args.assetId} from your asset library? This cannot be undone.`,
          );
        }
        return safely(() => client.assets.delete(args.assetId, { signal: ctx.mcpReq.signal }));
      },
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
          "Build a workflow using the live model schema, a free quote, an explicitly approved paid step, and the results.",
        argsSchema: z.object({ goal: z.string().min(1), model: z.string().optional() }),
      },
      ({ goal, model }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Goal: ${goal}\n${model ? `Candidate model: ${model}\n` : ""}Use sparkray_models_list to discover a model, then sparkray_model_get only if its full live input schema is not already available. Do not invent fields. Get the exact price with sparkray_task_quote (free) and show the user the USD worstCaseUsd. Only after the user approves, call sparkray_task_create: with a client that shows confirmations the user confirms the amount there; otherwise pass the approved amount as maxCostUsd. Keep the returned taskId and idempotencyKey; after an uncertain failure call again with the same idempotencyKey, never a new one. Wait with sparkray_task_wait; on a wait timeout resume with the same taskId. Report cost as a reservation until the task is settled. Use output file URLs right away and never store them; copy durable results to storage the user controls, or save them with sparkray_asset_save.`,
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
