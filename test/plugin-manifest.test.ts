import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

// The repository root doubles as an Agent Plugins package (agent-plugins.org), which is how
// directories such as cursor.directory discover this server. Those two manifests repeat facts that
// live in package.json, so they can drift silently: a renamed package or binary would leave every
// plugin install launching a command that no longer exists.
const repoRoot = new URL("../../", import.meta.url);

function readJson(name: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(new URL(name, repoRoot), "utf8"));
  assert.equal(typeof parsed, "object", `${name} should parse into an object`);
  assert.notEqual(parsed, null, `${name} should not be null`);
  return parsed as Record<string, unknown>;
}

const packageJson = readJson("package.json");
const pluginJson = readJson("plugin.json");
const mcpJson = readJson("mcp.json");

void test("the fixtures this file asserts against are actually loaded", () => {
  // Counter-evidence: without this, a lookup that silently returned undefined on both sides would
  // make every comparison below pass.
  assert.equal(packageJson["name"], "@sparkray/mcp");
  assert.equal(typeof packageJson["version"], "string");
  assert.ok(Object.keys(packageJson["bin"] as Record<string, string>).length > 0);
});

void test("plugin.json declares the published version", () => {
  assert.equal(pluginJson["version"], packageJson["version"]);
});

void test("plugin.json targets the Agent Plugins 1.0.0 manifest schema", () => {
  assert.equal(pluginJson["$schema"], "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.match(pluginJson["name"] as string, /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
});

void test("mcp.json launches the binary this package actually ships", () => {
  assert.equal(mcpJson["$schema"], "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");

  const servers = mcpJson["mcpServers"] as Record<string, Record<string, unknown>>;
  const server = servers["sparkray"];
  assert.ok(server, "mcp.json should configure a server named sparkray");

  assert.equal(server["type"], "stdio");
  assert.equal(server["command"], "npx");

  const args = server["args"] as string[];
  // npx needs --package= because this package ships two binaries; without it npx fails with
  // "could not determine executable to run".
  assert.ok(
    args.includes(`--package=${packageJson["name"] as string}`),
    `mcp.json should pass --package=${packageJson["name"] as string} to npx`,
  );
  const binaries = Object.keys(packageJson["bin"] as Record<string, string>);
  assert.ok(
    args.some((arg) => binaries.includes(arg)),
    `mcp.json should invoke one of the binaries in package.json: ${binaries.join(", ")}`,
  );
});

const serverJson = readJson("server.json");

void test("server.json agrees with package.json and advertises both hosted Streamable HTTP and local stdio", () => {
  assert.equal(serverJson["name"], packageJson["mcpName"]);
  assert.equal(serverJson["version"], packageJson["version"]);
  assert.deepEqual(serverJson["remotes"], [
    { type: "streamable-http", url: "https://mcp.sparkray.ai/mcp" },
  ]);
  const packages = serverJson["packages"] as Array<Record<string, unknown>>;
  assert.equal(packages.length, 1);
  assert.equal(packages[0]!["identifier"], packageJson["name"]);
  assert.equal(packages[0]!["version"], packageJson["version"]);
  assert.deepEqual(packages[0]!["transport"], { type: "stdio" });
  const env = packages[0]!["environmentVariables"] as Array<Record<string, unknown>>;
  assert.deepEqual(
    env.map((entry) => entry["name"]),
    ["SPARKRAY_API_KEY"],
  );
  assert.equal(env[0]!["isSecret"], true);
});

void test("package.json exposes the hosted entrypoint and binary", () => {
  const exportsMap = packageJson["exports"] as Record<string, unknown>;
  assert.ok(exportsMap["./hosted"], "package.json should export ./hosted");
  const bins = packageJson["bin"] as Record<string, string>;
  assert.equal(bins["sparkray-mcp-hosted"], "dist/src/mcp/hosted.js");
});

void test("the README documents all 25 tools and the hosted remote MCP endpoint", async () => {
  const { SPARKRAY_MCP_TOOLS } = await import("../src/mcp/server.js");
  assert.equal(SPARKRAY_MCP_TOOLS.length, 25);
  const readme = readFileSync(new URL("README.md", repoRoot), "utf8");
  for (const tool of SPARKRAY_MCP_TOOLS) assert.ok(readme.includes(tool), `README misses ${tool}`);
  assert.match(readme, /`https:\/\/mcp\.sparkray\.ai\/mcp`/, "README misses hosted endpoint");
  for (const gone of ["quoteId", "maxCharge", "retentionSeconds"]) {
    assert.equal(readme.includes(gone), false, `README still mentions ${gone}`);
  }
});

void test("gemini-extension.json declares the published version, binary, settings, and context file", () => {
  const geminiExt = readJson("gemini-extension.json");
  assert.equal(geminiExt["name"], "sparkray");
  assert.equal(geminiExt["version"], packageJson["version"]);
  assert.equal(typeof geminiExt["description"], "string");
  assert.ok((geminiExt["description"] as string).length > 0);

  const servers = geminiExt["mcpServers"] as Record<string, Record<string, unknown>>;
  const server = servers["sparkray"];
  assert.ok(server, "gemini-extension.json should configure a server named sparkray");
  assert.equal(server["command"], "npx");

  const args = server["args"] as string[];
  assert.ok(args.includes(`--package=${packageJson["name"] as string}`));
  const binaries = Object.keys(packageJson["bin"] as Record<string, string>);
  assert.ok(args.some((arg) => binaries.includes(arg)));

  const settings = geminiExt["settings"] as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(settings) && settings.length > 0);
  const apiKeySetting = settings.find((entry) => entry["envVar"] === "SPARKRAY_API_KEY");
  assert.ok(apiKeySetting, "gemini-extension.json should declare SPARKRAY_API_KEY in settings");
  assert.equal(apiKeySetting["sensitive"], true);

  const contextFileName = geminiExt["contextFileName"] as string;
  assert.equal(typeof contextFileName, "string");
  assert.ok(
    existsSync(new URL(contextFileName, repoRoot)),
    `gemini-extension.json contextFileName ${contextFileName} should exist`,
  );
});
