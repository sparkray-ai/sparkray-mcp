# Changelog

## 0.2.0 — Unreleased

### Added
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
- Manifest consistency tests (versions, names, environment variables, no hosted endpoint) and a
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
- `sparkray_characters_list`, `sparkray_character_get` and `sparkray_assets_usage_get` (no such
  routes), saving an asset from a URL, asset `index` / `collectionId` / `entityId` / cursor paging.
- The `retentionSeconds` create option (not in the contract) and the `callBackUrl` argument
  (use `webhookUrl`).
- Every reference to `quoteId`, quote `estimatedCost`, `maxCharge` and `expiresAt`.
- The hosted endpoint entry (`remotes`) from `server.json` and every claim of a hosted connection.

## 0.1.0 - 2026-12-09

- Initial public release of `@sparkray/mcp`.
- Supports local stdio transport (`sparkray-mcp`), local loopback HTTP (`sparkray-mcp-http`), and hosted remote Streamable HTTP mode (`https://mcp.sparkray.ai/mcp`) with per-request API key isolation.
- Includes production `Dockerfile` and `fly.toml` for Fly.io deployment.
