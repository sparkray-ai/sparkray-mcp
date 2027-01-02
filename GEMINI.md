# SparkRay Gemini CLI Extension

This extension connects Gemini CLI to the official SparkRay MCP server (`@sparkray/mcp`), giving access to the live multimodal model catalog, free USD cost quotes, confirmed generation tasks, and the SparkRay asset library.

## Workflow rules

1. **Discover models first.** Use `sparkray_models_list` and `sparkray_model_get` to inspect available image, video, audio, 3D, and text models and their exact input schemas before constructing a request.
2. **Quote before spending.** Always call `sparkray_task_quote` (or `sparkray_quotes_compare` for 2–8 models) to get an exact free USD estimate (`amountUsd` and `worstCaseUsd`) before invoking any paid tool.
3. **Require explicit approval for spend.** Never set or raise `maxCostUsd` on your own. Show the quoted USD amount to the user and only pass `maxCostUsd` after the user explicitly approves that budget for `sparkray_task_create`, `sparkray_task_retry`, or `sparkray_prompt_enhance`.
4. **Poll safely and avoid duplicate charges.** Use `sparkray_task_wait` to poll running tasks. If a wait times out, call `sparkray_task_wait` again with the same `taskId` rather than creating a new task. If a create call fails on a network error or timeout, retry with the exact same `idempotencyKey` and unchanged arguments. If a spending confirmation expired or was already used, look for the task with `sparkray_tasks_list` first and request a new confirmation only with that same key.
5. **Handle short-lived URLs and secrets carefully.** Output download URLs expire; fetch a fresh link with `sparkray_download_url_create` or save outputs with `sparkray_asset_save`. Never print or commit `SPARKRAY_API_KEY`.

## Documentation

- MCP reference and hosted endpoint (`https://mcp.sparkray.ai/mcp`): <https://sparkray.ai/docs/mcp>
- Full API documentation: <https://sparkray.ai/docs>
- Repository and issue tracker: <https://github.com/sparkray-ai/sparkray-mcp>
