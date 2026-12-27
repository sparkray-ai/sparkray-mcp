# Using SparkRay MCP with Strands Agents

Connect [Strands Agents](https://strandsagents.com) in Python or TypeScript to the official [SparkRay MCP server](https://sparkray.ai/docs/mcp) (`@sparkray/mcp`) to browse the live multimodal model catalog, request free USD quotes, and run confirmed image, video, audio, and text generation tasks.

SparkRay bills paid tasks directly in USD, pay-as-you-go. Read-only tools (catalog browsing, schema inspection, balance/usage reads, and quoting) are free.

## Prerequisites

- A SparkRay API key (`sk-sr-...`) from the [SparkRay Console](https://sparkray.ai/console), exported as `SPARKRAY_API_KEY`.
- For local stdio mode: Node.js 22.13 or newer.
- Python (`strands-agents>=1.0.0`, `mcp>=1.10.0`) or TypeScript (`@strands-agents/sdk`, `@modelcontextprotocol/sdk`).

## Python

### Hosted Streamable HTTP (`https://mcp.sparkray.ai/mcp`)

```python
import os
from mcp.client.streamable_http import streamablehttp_client
from strands import Agent
from strands.tools.mcp import MCPClient

api_key = os.environ["SPARKRAY_API_KEY"]

sparkray_mcp = MCPClient(
    lambda: streamablehttp_client(
        "https://mcp.sparkray.ai/mcp",
        headers={"Authorization": f"Bearer {api_key}"},
    )
)

with sparkray_mcp:
    tools = sparkray_mcp.list_tools_sync()
    agent = Agent(tools=tools)
    agent("List SparkRay text-to-image models and quote one 1024x1024 image without creating a task.")
```

### Local stdio (`npx --yes --package=@sparkray/mcp sparkray-mcp`)

```python
import os
from mcp import StdioServerParameters, stdio_client
from strands import Agent
from strands.tools.mcp import MCPClient

sparkray_mcp = MCPClient(
    lambda: stdio_client(
        StdioServerParameters(
            command="npx",
            args=["--yes", "--package=@sparkray/mcp", "sparkray-mcp"],
            env={"SPARKRAY_API_KEY": os.environ["SPARKRAY_API_KEY"]},
        )
    )
)

with sparkray_mcp:
    tools = sparkray_mcp.list_tools_sync()
    agent = Agent(tools=tools)
    agent("Show the input schema and a free USD quote for a SparkRay image model.")
```

### Restricting to read-only tools

To expose only free read/quote tools to an agent, filter the tool list with `tool_filters`:

```python
sparkray_mcp = MCPClient(
    lambda: streamablehttp_client(
        "https://mcp.sparkray.ai/mcp",
        headers={"Authorization": f"Bearer {api_key}"},
    ),
    tool_filters={
        "allowed": [
            "sparkray_service_status",
            "sparkray_models_list",
            "sparkray_model_get",
            "sparkray_task_quote",
            "sparkray_quotes_compare",
        ]
    },
)
```

## TypeScript

### Hosted Streamable HTTP

```typescript
import { Agent, McpClient } from "@strands-agents/sdk";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const sparkrayMcp = new McpClient({
  applicationName: "strands-sparkray-agent",
  transport: new StreamableHTTPClientTransport(
    new URL("https://mcp.sparkray.ai/mcp"),
    {
      requestInit: {
        headers: {
          Authorization: `Bearer ${process.env.SPARKRAY_API_KEY}`,
        },
      },
    },
  ),
});

try {
  const agent = new Agent({ tools: [sparkrayMcp] });
  await agent.invoke(
    "List SparkRay image models and compare quotes for two models without creating a task.",
  );
} finally {
  await sparkrayMcp.disconnect();
}
```

### Local stdio

```typescript
import { Agent, McpClient } from "@strands-agents/sdk";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const sparkrayMcp = new McpClient({
  applicationName: "strands-sparkray-agent",
  transport: new StdioClientTransport({
    command: "npx",
    args: ["--yes", "--package=@sparkray/mcp", "sparkray-mcp"],
    env: {
      ...process.env,
      SPARKRAY_API_KEY: process.env.SPARKRAY_API_KEY ?? "",
    },
  }),
});

try {
  const agent = new Agent({ tools: [sparkrayMcp] });
  await agent.invoke("Check SparkRay service status and list video models.");
} finally {
  await sparkrayMcp.disconnect();
}
```

## Spend guardrails

- Paid tools (`sparkray_task_create`, `sparkray_task_retry`, `sparkray_prompt_enhance`) always fetch a fresh USD quote first.
- In headless clients without MCP form confirmation, `sparkray_task_create` and `sparkray_task_retry` refuse to run unless an explicit `maxCostUsd` cap is provided and covers the worst-case quoted amount.
- See the [SparkRay MCP documentation](https://sparkray.ai/docs/mcp) for the full 25-tool catalog and OAuth 2.1 consent options.
