import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpServer as McpServerV2 } from "@modelcontextprotocol/server";

import { registerGitLabTools } from "../tools/gitlab.js";
import { registerHealthTool } from "../tools/health.js";
import type { AppContext } from "../types/context.js";
import { buildServerInstructions } from "./instructions.js";
import { registerGitLabPrompts } from "./prompts.js";
import { adaptV1Server, adaptV2Server, type McpServerAdapter } from "./server-adapter.js";

function registerServerContent(server: McpServerAdapter, context: AppContext): void {
  registerHealthTool(server, context);
  registerGitLabPrompts(server);
  registerGitLabTools(server, context);
}

export function createMcpServer(context: AppContext): McpServerV1 {
  const server = new McpServerV1(
    {
      name: context.env.MCP_SERVER_NAME,
      version: context.env.MCP_SERVER_VERSION
    },
    { instructions: buildServerInstructions(context) }
  );

  registerServerContent(adaptV1Server(server), context);

  return server;
}

export function createStdioMcpServer(context: AppContext): McpServerV2 {
  const server = new McpServerV2(
    {
      name: context.env.MCP_SERVER_NAME,
      version: context.env.MCP_SERVER_VERSION
    },
    { instructions: buildServerInstructions(context) }
  );

  registerServerContent(adaptV2Server(server), context);

  return server;
}
