import { resolve } from "node:path";

import { Client as ModernClient } from "@modelcontextprotocol/client";
import { StdioClientTransport as ModernStdioTransport } from "@modelcontextprotocol/client/stdio";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as LegacyStdioTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const ENV = Object.fromEntries(
  Object.entries({
    ...process.env,
    GITLAB_API_URL: "https://gitlab.example.com/api/v4",
    GITLAB_PERSONAL_ACCESS_TOKEN: "test-token",
    GITLAB_PERMISSION_MODE: "readonly",
    LOG_LEVEL: "silent"
  }).filter((entry): entry is [string, string] => entry[1] !== undefined)
);

const ARGS = ["--import", "tsx", resolve("src/index.ts")];

describe("stdio MCP server", () => {
  it("serves modern MCP 2026-07-28 clients", async () => {
    const transport = new ModernStdioTransport({
      command: process.execPath,
      args: ARGS,
      env: ENV,
      stderr: "ignore"
    });
    const client = new ModernClient(
      { name: "modern-stdio-test", version: "0.0.1" },
      { capabilities: {} }
    );

    try {
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({ name: "gitlab-mcp" });

      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("health_check");
      expect(tools.tools.map((tool) => tool.name)).toContain("gitlab_get_project");

      const result = await client.callTool({ name: "health_check", arguments: {} });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  }, 15_000);

  it("keeps serving legacy 2025-era clients", async () => {
    const transport = new LegacyStdioTransport({
      command: process.execPath,
      args: ARGS,
      env: ENV,
      stderr: "ignore"
    });
    const client = new LegacyClient(
      { name: "legacy-stdio-test", version: "0.0.1" },
      { capabilities: {} }
    );

    try {
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({ name: "gitlab-mcp" });

      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("health_check");
      expect(tools.tools.map((tool) => tool.name)).toContain("gitlab_get_project");

      const result = await client.callTool({ name: "health_check", arguments: {} });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  }, 15_000);
});
