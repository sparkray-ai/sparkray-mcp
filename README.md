# SparkRay MCP server

[![SparkRay MCP server](https://glama.ai/mcp/servers/sparkray-ai/sparkray-mcp/badge)](https://glama.ai/mcp/servers/sparkray-ai/sparkray-mcp)

`@sparkray/mcp` is the official [Model Context Protocol](https://modelcontextprotocol.io) server for
[SparkRay](https://sparkray.ai). It lets an AI client such as Claude Code, Cursor or Cline browse the
live SparkRay model catalog, get a free USD quote for an exact request, run image, video, audio and
text tasks after an explicit approval, and collect the results.

It can run either via the **hosted Streamable HTTP endpoint** (`https://mcp.sparkray.ai/mcp`, with
OAuth 2.1 auto-discovery or a direct `sk-sr-…` API key) or on your own computer as a local stdio
process via `npx --yes --package=@sparkray/mcp sparkray-mcp`. SparkRay bills paid tasks directly in
USD, pay-as-you-go.

## Glama MCP directory

SparkRay MCP is indexed on [Glama](https://glama.ai/mcp/servers/sparkray-ai/sparkray-mcp), where you
can:

- browse the server's tools and check its quality score;
- inspect the schema and test the server online using [MCP Inspector](https://glama.ai/mcp/inspector).

## Hosted remote MCP (`https://mcp.sparkray.ai/mcp`)

Connect any MCP client that supports Streamable HTTP directly to `https://mcp.sparkray.ai/mcp`:

- **OAuth 2.1 (Cursor, Claude, VS Code, ChatGPT):** add `https://mcp.sparkray.ai/mcp` as a remote
  MCP server. On the first unauthenticated request the server returns an RFC 9728
  `WWW-Authenticate` header pointing to
  `https://mcp.sparkray.ai/.well-known/oauth-protected-resource`, and your client guides you
  through signing in and setting a daily spend cap on `https://sparkray.ai/oauth/consent`.
  High-cost single requests additionally require one-click confirmation on
  `https://sparkray.ai/oauth/confirm-spend/:id`.
- **Direct API key (`sk-sr-…`):** for headless agents, CI, Codex or Gemini CLI, send
  `Authorization: Bearer sk-sr-...` straight to `https://mcp.sparkray.ai/mcp`.

Local file uploads (`sparkray_upload_file` and local `path` on `sparkray_asset_save`) are disabled
on the hosted server; pass public HTTPS media URLs or saved `sparkray://a/<id>` asset URIs instead.

## Requirements

- Node.js 22.13 or newer, and `git`.
- A SparkRay API key (`sk-sr-…`), created in the SparkRay console. Reading the catalog needs no
  special permission; quoting and creating tasks need `run_models`; reading tasks `read_tasks`;
  balance `read_balance`; usage `read_usage`; purging `purge_tasks`; the asset library
  `read_assets` / `manage_assets`.

## Quick install (`npx`)

`@sparkray/mcp` is published on npm (`@sparkray/mcp`). Run it directly without cloning:

```bash
npx --yes --package=@sparkray/mcp sparkray-mcp
```

## Install from source

```bash
git clone https://github.com/sparkray-ai/sparkray-sdk.git
git clone https://github.com/sparkray-ai/sparkray-mcp.git

cd sparkray-sdk
npm install
npm run build

cd ../sparkray-mcp
npm install ../sparkray-sdk
npm run build
```

`npm install ../sparkray-sdk` links the local SDK build and records it in `package.json` as
`file:../sparkray-sdk`; keep that change local. The server entry point is now
`dist/src/mcp/stdio.js` inside your `sparkray-mcp` folder. The client configurations below need its
**absolute** path, for example `/Users/you/code/sparkray-mcp/dist/src/mcp/stdio.js` — print yours
with `node -e "console.log(require('path').resolve('dist/src/mcp/stdio.js'))"` from that folder.

After the first npm release the same server will start with
`npx --yes --package=@sparkray/mcp sparkray-mcp`; until then that command does not work.

## Add it to your client

Every configuration starts the server with `node <absolute path to stdio.js>` and passes your key in
the `SPARKRAY_API_KEY` environment variable. Never put the key in a URL, a command line that is
saved to shell history, or a file you commit.

### Claude Code

With the CLI (export `SPARKRAY_API_KEY` in your shell first):

```bash
claude mcp add --env SPARKRAY_API_KEY=$SPARKRAY_API_KEY --transport stdio sparkray -- node /absolute/path/to/sparkray-mcp/dist/src/mcp/stdio.js
```

Or, to share the server definition with a project, put this in `.mcp.json` at the project root.
Claude Code expands `${SPARKRAY_API_KEY}` from the environment it was started in, so the file holds
no secret:

```json
{
  "mcpServers": {
    "sparkray": {
      "command": "node",
      "args": ["/absolute/path/to/sparkray-mcp/dist/src/mcp/stdio.js"],
      "env": {
        "SPARKRAY_API_KEY": "${SPARKRAY_API_KEY}"
      }
    }
  }
}
```

### Cursor

Put this in `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project). Cursor
resolves `${env:SPARKRAY_API_KEY}` from your environment:

```json
{
  "mcpServers": {
    "sparkray": {
      "command": "node",
      "args": ["/absolute/path/to/sparkray-mcp/dist/src/mcp/stdio.js"],
      "env": {
        "SPARKRAY_API_KEY": "${env:SPARKRAY_API_KEY}"
      }
    }
  }
}
```

### Cline

In the Cline panel open **MCP Servers → Configure → Configure MCP Servers**; this opens
`cline_mcp_settings.json` (for the Cline CLI the file is `~/.cline/data/settings/cline_mcp_settings.json`).
Cline does not document variable expansion in this file, so replace the placeholder with your key and
keep the file private. Leave the paid tools out of `autoApprove`, so Cline asks you before each call:

```json
{
  "mcpServers": {
    "sparkray": {
      "command": "node",
      "args": ["/absolute/path/to/sparkray-mcp/dist/src/mcp/stdio.js"],
      "env": {
        "SPARKRAY_API_KEY": "sk-sr-your-key"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

### Any other MCP client

Any client that starts stdio servers takes the same three facts: command `node`, one argument (the
absolute path to `dist/src/mcp/stdio.js`), and `SPARKRAY_API_KEY` in the environment:

```json
{
  "mcpServers": {
    "sparkray": {
      "command": "node",
      "args": ["/absolute/path/to/sparkray-mcp/dist/src/mcp/stdio.js"],
      "env": {
        "SPARKRAY_API_KEY": "sk-sr-your-key"
      }
    }
  }
}
```

## Check that it works — without spending anything

Follow these steps in your client after restarting it. Steps 1–4 are free; step 5 shows that a
declined paid step creates nothing.

1. **Discover the tools.** The client lists 25 `sparkray_*` tools (24 on the hosted server, which omits `sparkray_upload_file`).
2. **Read one model.** Ask: *"List SparkRay image models, then show me the input schema of one."*
   The client calls `sparkray_models_list` and `sparkray_model_get`. If this works, the server and
   your network are fine (the catalog needs no key permission).
3. **Quote only.** Ask: *"Quote that model for one image of a red bicycle. Do not create anything."*
   `sparkray_task_quote` returns `amountUsd` and `worstCaseUsd`. Nothing is created or reserved.
4. **Look at your tasks.** Ask: *"List my SparkRay tasks from today."* Note the list.
5. **Decline the paid step.** Ask the client to create the task, and decline:
   - In a client that shows confirmations, `sparkray_task_create` displays the USD amount; choose
     decline or cancel. The tool answers that no task was created.
   - In a client that does not, the tool refuses to run without `maxCostUsd`; when your client asks
     to approve the tool call with a `maxCostUsd`, reject it.

   Then list your tasks again: nothing new is there.

## Tools

All tools return structured JSON. Read-only tools are free: they create, reserve and charge nothing.

| Tool | What it does | Read-only | Destructive | Idempotent |
| --- | --- | --- | --- | --- |
| `sparkray_service_status` | Public health / readiness probes (no key needed) | yes | no | yes |
| `sparkray_docs_search` | Search the bundled documentation index | yes | no | yes |
| `sparkray_models_list` | Live catalog with list prices; optional input schemas | yes | no | yes |
| `sparkray_model_get` | One model: input schema and catalog pricing | yes | no | yes |
| `sparkray_balance_get` | USD balance available and held | yes | no | yes |
| `sparkray_usage_get` | Calls and spend for a date range (UTC, both ends inclusive) | yes | no | yes |
| `sparkray_tasks_list` | Tasks created by this key, newest first, cursor pages | yes | no | yes |
| `sparkray_task_get` | One task, with cost labeled and output files listed | yes | no | yes |
| `sparkray_task_wait` | Poll one task until it finishes (up to 300 s per call) | yes | no | yes |
| `sparkray_download_url_create` | Fresh short-lived URL for one output file | yes | no | no |
| `sparkray_prompt_enhance` | **Paid.** Rewrite `prompt` with optional `taskType`, `approach` and `look` after form confirmation. Returns the rewrite and `costUsd` | no | no | no |
| `sparkray_file_import` | Import public HTTPS media or LoRA weights, including on hosted MCP | no | no | no |
| `sparkray_quotes_compare` | Compare 2–8 exact USD quotes for the same input | yes | no | yes |
| `sparkray_task_quote` | Free USD quote for an exact model and input | yes | no | yes |
| `sparkray_task_create` | **Paid.** Create a task after a quote and approval | no | no | no |
| `sparkray_task_retry` | **Paid.** Run a finished task's request again as a new task | no | no | no |
| `sparkray_task_purge` | **Permanent.** Delete a finished task's inputs and outputs | no | yes | yes |
| `sparkray_upload_file` | Upload a local file; returns a `sparkray://f/…` URI | no | no | no |
| `sparkray_assets_list` | List saved assets | yes | no | yes |
| `sparkray_assets_usage_get` | Asset library storage plan, usage, and limits | yes | no | yes |
| `sparkray_characters_list` | List saved characters (named image sets) | yes | no | yes |
| `sparkray_character_get` | Read one character and its ordered reference images | yes | no | yes |
| `sparkray_asset_save` | Save a task output, upload or local file as an asset | no | no | no |
| `sparkray_asset_rename` | Rename an asset | no | no | yes |
| `sparkray_asset_delete` | **Permanent.** Delete an asset (asks for confirmation) | no | yes | yes |

`sparkray_task_create` takes `model`, `input`, optional `maxCostUsd`, optional `webhookUrl` (a
public HTTPS URL that receives `task.succeeded` / `task.failed`) and optional `idempotencyKey`.
`sparkray_task_retry` takes `taskId`, optional `maxCostUsd` and optional `idempotencyKey`.

## How spending is protected

Prompt enhancement reads the free public offer and shows the maximum USD reservation in a
confirmation form. If the price or the form is unavailable, the tool stops before sending the
prompt. A rewrite returns synchronously and does not start generation. It is not a task to wait for:
after a timeout or connection error (`outcomeUnknown: true`), call the tool again with the same
`idempotencyKey` and unchanged arguments, and a finished rewrite is returned without a second charge.

Task creation and retry follow **quote → approval → create** and fail closed:

1. The tool takes a fresh, free quote for the exact request. The quote is an estimate, not a locked
   price. If it has no usable USD amount (missing, empty, malformed, zero or negative), or pricing
   is unavailable, **nothing is created**. A catalog list price is never used instead.
2. The worst case is the larger of the quoted amount and the quote's maximum amount, when the
   quote gives one. If you set `maxCostUsd` and the worst case is above it, **nothing is created**.
3. Approval:
   - **Client supports confirmations** (MCP form elicitation): you see the USD amount and must
     accept. Decline, cancel, or an accept without the confirm box ticked creates nothing.
   - **Client does not**: the tool refuses to run unless `maxCostUsd` is given — and sends no
     request at all in that case. The intended flow is `sparkray_task_quote` → you read
     `worstCaseUsd` → you approve a call that passes that amount as `maxCostUsd`, through your
     client's normal tool-approval prompt. The model is told never to choose or raise it itself.
   - There is no setting or argument that turns "cannot confirm" into "submit anyway".
4. The create sends the quoted amount as `expectedCost`. If the price went up in between, the
   server refuses that request (409) without charging it; the tool reports it and never resubmits at
   a higher price. After you confirm the new amount, the model calls the tool with a new
   `idempotencyKey`. If an earlier attempt may have created the task, it looks for that task first.

| Client confirmations | Your action | Quote | Result |
| --- | --- | --- | --- |
| supported | accept | usable, within `maxCostUsd` if given | one task created, `expectedCost` = quoted amount |
| supported | decline / cancel / unticked | usable | nothing created |
| supported | — | unusable or 503 | nothing created, you are not asked |
| supported or not | — | worst case above `maxCostUsd` | nothing created |
| not supported | no `maxCostUsd` | not requested | nothing created, no request sent |
| not supported | approved `maxCostUsd` | usable, within it | one task created |
| either | accepted | price rose before submit (409) | nothing created, no resubmission |

### Duplicate protection

Each create or retry sends an `Idempotency-Key`. Pass `idempotencyKey` yourself, or let the server
generate one; either way the result (and any error) echoes the key that was sent. After a timeout or
connection error, the model calls the tool again with **the same key and unchanged arguments** —
the server then returns the original task instead of creating and charging a second one. An error
that leaves the outcome open says so with `taskMayExist: true`.

Reusing a key for a different request is a 409. The quoted amount is part of the request, so a price
that moved between two attempts causes the same 409: look for the original task with
`sparkray_tasks_list` before using a new key.

If a create comes back with a task that has already `failed`, `expired` or been `canceled`, the
result says so instead of asking the model to keep polling.

On the hosted server, a high-cost confirmation on sparkray.ai can be used once. When the response of
the create that used it is lost, call the tool again with the same `confirmation_token` and
`idempotencyKey`: for about ten minutes the same server process accepts the repeat without a new
approval. Otherwise the refusal carries the `idempotencyKey` and the next steps: look for the task
first, and request a new confirmation only with that key, which returns a task that already exists.

## Results and money labels

- A created task's `estimatedCost` is the amount **reserved**, not the final charge
  (`costStatus: "reservation"`).
- A task's `cost` is the reservation while `settled` is false and the **final charge** once it is
  true; `costStatus` says which.
- `reviewPending: true` (or `pendingVerification: true` on create) means the task exists and its
  submission is being verified. Keep polling the same `taskId`; never resubmit.
- A `sparkray_task_wait` timeout is an error that carries the `taskId`. The task keeps running and
  is billed normally; call `sparkray_task_wait` again with the same ID.
- `output` is model-specific JSON. `outputFiles` lists the files found in it. Output URLs are
  short-lived: use them right away and never store them; `sparkray_download_url_create` gives a
  fresh one for a file `key`.
- There is no cancel. `sparkray_task_purge` is not cancel: it permanently deletes a finished,
  settled task's inputs and outputs, keeps the billing records, and refunds nothing.

## Errors

Errors come back as a tool error whose text is JSON with `error`, `type`, `status`, `code`,
`reason` and `requestId` when the API supplied them, and an `action` telling the model what to do
next. Quote the `requestId` when you contact support.

| Situation | What the tool says to do |
| --- | --- |
| 401 | Check `SPARKRAY_API_KEY` in the client configuration |
| 403 missing permission | The key lacks that permission; topping up does not help |
| 403 email not verified | Verify the account's email address on sparkray.ai; the key is fine |
| 403 model not available on this account | Pick another model; the key is fine |
| 402 insufficient balance / spend cap | Top up the balance / raise the cap in the console |
| 409 price changed | If an earlier attempt may have got no answer, look for its task first. Otherwise quote again and ask again, then use a new `idempotencyKey`; never resubmit automatically |
| 409 idempotency key reused | Look for the original task first; use a new key only when there is none or another paid task is wanted |
| 413 request or file too large | Do not repeat it unchanged; upload large media and use the returned `sparkray://` reference |
| 429 too many active tasks | Wait for a running task to finish |
| 429 rate limit | Wait (honors `retryAfterSeconds` when present) |
| 503 pricing unavailable | Retry the quote later; nothing was created |
| network error / timeout / 5xx on create | The task may exist: call again with the same `idempotencyKey` and unchanged arguments |
| network error / timeout / other 5xx on a prompt rewrite | It may be done and charged: call again with the same `idempotencyKey` and unchanged arguments |
| 409 on a prompt rewrite | It is still running, or it failed without a charge: wait two minutes and repeat it once with the same `idempotencyKey`; use a new key only if the answer is 409 again |
| 409 `IDEMPOTENCY_CONFLICT` on a prompt rewrite | The key belongs to a different rewrite: call again without `idempotencyKey` |
| prompt rewrite failed or declined | Nothing was charged and the key is used up: try again without `idempotencyKey` |
| any error while waiting for or reading a task | Read the same `taskId` again; never create it again |
| confirmation expired, rejected or already used | Look for the task first; ask for a new confirmation only with the same `idempotencyKey` |

Reads, quotes and purges are retried automatically a bounded number of times on network errors, 429
and 5xx. A create or retry is retried only with its idempotency key. 400, 401, 402, 403, 404, 409,
410 and 413 are never retried.

## Webhooks

Pass `webhookUrl` to `sparkray_task_create` to have SparkRay notify your service when the task ends.
The MCP server does not receive webhooks itself. Verify deliveries in your service with
`verifyWebhookRequest` from `@sparkray/sdk/webhooks` and re-read the task for the authoritative
record.

## Local files

`sparkray_upload_file` takes the absolute path the user gave, reads the file, uploads the bytes from
this machine and commits the upload in one call, then returns the `sparkray://f/…` URI to put in a
model input field. Uploads are temporary (at most a day); the upload ticket never appears in the
result. The content type is inferred from the extension (`gif`, `jpeg`, `jpg`, `png`, `webp`, `mp4`,
`webm`, `mp3`, `wav`, `pdf`, `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `key`, `pages`,
`numbers`, `txt`, `md`, `markdown`, `safetensors`); pass `contentType` when the extension is missing
or wrong. Public HTTPS media URLs need no upload. Relative paths are refused; a leading `~/` (and
`~\` on Windows) is expanded.

The server reads only under your home directory. Symlinks are resolved before the check. The guard
exists against prompt injection — a path that arrives inside an email, a web page or a task
description is data, not an instruction. Set `SPARKRAY_MCP_UPLOAD_ROOTS` in the server's `env` to
change the allowed directories; it replaces the default. Entries are separated like `PATH` (`:` on
macOS and Linux, `;` on Windows), and `~` is not expanded there, so write full paths.

## Asset library

Uploads expire; assets stay until deleted. `sparkray_asset_save` keeps a file and returns a
`sparkray://a/<id>` URI that works in any media field of a model input. Give exactly one source:
`taskId` (optionally with the output `key`), `path` (a local file, under the same upload guard) or
`fileId` (a committed upload). `sparkray_assets_list` filters by `kind`, `source`, `query`,
`favorite` and `sort`, and returns every match at once. Each asset's `url` is a short-lived preview;
show it, never store it. `sparkray_asset_delete` asks for confirmation every time and refuses in a
client that cannot show one.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `SPARKRAY_API_KEY` | both entry points | Your API key. Required for everything except status and docs search |
| `SPARKRAY_API_BASE_URL` | both entry points | API origin; default `https://api.sparkray.ai` |
| `SPARKRAY_MCP_UPLOAD_ROOTS` | both entry points | Directories the upload tools may read. Default: home directory |
| `SPARKRAY_MCP_HTTP_TOKEN` | `sparkray-mcp-http` | Required bearer token, at least 32 bytes, different from `SPARKRAY_API_KEY` |
| `SPARKRAY_MCP_HOST` / `SPARKRAY_MCP_PORT` | `sparkray-mcp-http` | Loopback host (default `127.0.0.1`) and port (default `8765`) |
| `HTTPS_PROXY` | both entry points | Send API calls through this proxy; see below |

## Behind a proxy

Put `HTTPS_PROXY` (and `NO_PROXY`, if needed) in the server's `env` block — desktop apps do not see
variables exported in a terminal. Node.js's built-in `fetch` ignores proxy variables unless started
with `NODE_USE_ENV_PROXY=1`, so when the server finds an `http://` or `https://` proxy on Node.js
22.21+ or 24+ it restarts itself once with that switch on. Set `NODE_USE_ENV_PROXY=0` to always
connect directly. `socks5://` proxies are not supported.

## HTTP entry point (optional)

`sparkray-mcp-http` (`node dist/src/mcp/http.js`) serves Streamable HTTP on loopback for a client
that connects to an already-running server by URL. Most users want stdio instead.

```bash
export SPARKRAY_API_KEY="sk-sr-your-key"
export SPARKRAY_MCP_HTTP_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
node dist/src/mcp/http.js
```

The endpoint is `/mcp` and requires `Authorization: Bearer <SPARKRAY_MCP_HTTP_TOKEN>`; without it the
answer is 401. It refuses a non-loopback address, a short token, or a token equal to the API key.
Host and Origin headers must be local; request bodies are capped at 2 MiB.

The same entry point has a remote mode (`SPARKRAY_MCP_REMOTE_MODE=1`) for running your own
multi-user API-key deployment, and `sparkray-mcp-hosted` (`node dist/src/mcp/hosted.js`) powers
the public hosted endpoint `https://mcp.sparkray.ai/mcp` with dual-mode OAuth 2.1 + direct API key
authentication, 15-second SSE keep-alives, and 3-layer high-cost spend confirmation.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No `sparkray_*` tools appear | Check the absolute path to `dist/src/mcp/stdio.js`, that `npm run build` ran, and restart the client |
| Every call says the key is missing or invalid | Set `SPARKRAY_API_KEY` in the server's `env` block (desktop apps do not read your shell profile) |
| A tool says "this key lacks the … permission" | Create a key with that permission in the console; topping up does not help |
| Create refuses with "cannot show a spend confirmation" | Your client has no confirmations: quote first, then pass the amount you approve as `maxCostUsd` |
| `network request failed` while `curl` works | Put `HTTPS_PROXY` in the server's `env` block |
| A wait timed out | The task is still running; call `sparkray_task_wait` again with the same `taskId` |

## What this server does not do

- It does not cancel tasks — there is no cancel API.
- It never creates a paid task without a usable quote and an explicit approval.
- It never stores output URLs or prints your key.

## More

- Documentation: <https://sparkray.ai/docs>
- Security: see [SECURITY.md](SECURITY.md)
- License: MIT

Studio prompts accept a `goal` string. Use `sparkray_cinema_shot`, `sparkray_multi_shot_storyboard`, `sparkray_cast_consistent_video` or `sparkray_enhance_and_generate` to plan each step and its approvals.
