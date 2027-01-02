# Changelog

## Unreleased

### Added
- A high-cost create whose response was lost after the web confirmation was used can be repeated
  with the same `confirmation_token` and `idempotencyKey` without a second approval. The server
  process remembers the confirmations it has just used, per caller, for ten minutes.
- `taskMayExist: true` on a create or retry error that leaves the outcome open, and
  `outcomeUnknown: true` on such an error of `sparkray_prompt_enhance`.

### Changed
- Every answer of the spending confirmation flow (required, not approved, expired, already used,
  outcome unknown) carries `idempotencyKey` and the next steps: look for the task first, and ask for
  a new confirmation only with the same key.
- An idempotency-key 409 points at the original task instead of suggesting a new key.
- A create that returns a task which has already failed, expired or been canceled says so instead of
  "Accepted".
- Errors from `sparkray_task_get` and `sparkray_task_wait` carry `taskId` and say the task itself is
  unaffected.
- `sparkray_prompt_enhance` errors carry `idempotencyKey` and say what to do with it: repeat the call
  with the same key after a lost answer, wait and repeat once after a 409, and use a new key after a
  rewrite that failed or was declined without a charge.
- A price change, a request that is too large (413), an unverified email address and a model that is not
  available on the account are reported as final: the `action` says not to repeat the call. After a
  price change it says to quote again, ask the user to confirm the new amount and use a new
  `idempotencyKey`. Unless the SDK reports that every earlier attempt was answered, a failed create or
  retry also says to look for its task with `sparkray_tasks_list` first; a 413 does not need that.
- With an SDK that reports on every attempt of a create, `taskMayExist` also covers a refusal that
  follows a lost answer. The recovery advice such an SDK adds to a failed create, retry or rewrite is
  left out of `error`, so `action` and `nextSteps` are the only instructions.

### Fixed
- An unverified email address and a model that is not available on the account are no longer reported
  as a missing key permission, and a 402 with code `insufficient_balance` names the balance.
- `sparkray_prompt_enhance` no longer says to wait and repeat when the key belongs to a different
  rewrite (409 `IDEMPOTENCY_CONFLICT`).

## 0.2.0 — Unreleased

### Added
- `sparkray_prompt_enhance` with cost confirmation, plus SDK-backed character and storage reads.
- Fail-closed spend guard on `sparkray_task_create` and `sparkray_task_retry`, built on the
  `@sparkray/sdk` 0.2.0 guard: every call takes a fresh free quote; a quote without a usable USD
  amount, a worst case above `maxCostUsd`, or pricing unavailable creates nothing. The quoted amount
  is sent as `expectedCost`; a price rise (409) is reported and never resubmitted.
- `maxCostUsd` on create, retry and quote. A client without confirmation support must pass it (the
  two-step quote → approved ceiling flow); without it no request is sent.
- `idempotencyKey` argument echoed in every create / retry result and error, so a repeated call
  after a transport error returns the same task.
- Task results label `cost` as `reservation` or `final_charge`, report `reviewPending`, and list
  `outputFiles`; a wait timeout returns the task ID with an instruction to resume.
- Errors carry `requestId` and a next `action` for each contract case.
- `webhookUrl` on create; `model` / `state` filters on usage; multi-state filter on task listing.
- Manifest consistency tests (versions, names, environment variables, hosted endpoint) and a
  README tool coverage test.

### Changed
- Requires `@sparkray/sdk` `^0.2.0`. Tasks are read, listed and purged through the unified
  `/v1/tasks` endpoints.
- Quotes use the real fields (`amountUsd`, `maxAmountUsd`, …). A quote is an estimate, not a locked
  price.
- A decline, a cancel, an accept without `confirm: true`, or a client without confirmation support
  never creates a task, purges content or deletes an asset.
- `sparkray_task_retry` reads the source task and quotes its retained request before asking.
- `sparkray_download_url_create` is marked read-only.
- README rewritten: install from source, per-client setup (Claude Code, Cursor, Cline), a no-spend
  acceptance check, and the spend-guard behavior.

### Removed
- Saving an asset from a URL, asset `index` / `collectionId` / `entityId` / cursor paging.
- The `retentionSeconds` create option (not in the contract) and the `callBackUrl` argument
  (use `webhookUrl`).
- Every reference to `quoteId`, quote `estimatedCost`, `maxCharge` and `expiresAt`.

## 0.1.0 - 2026-12-09

- Initial public release of `@sparkray/mcp`.
- Supports local stdio transport (`sparkray-mcp`), local loopback HTTP (`sparkray-mcp-http`), and hosted remote Streamable HTTP mode (`https://mcp.sparkray.ai/mcp`) with per-request API key isolation.
- Includes production `Dockerfile` and `fly.toml` for Fly.io deployment.
