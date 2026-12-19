import type { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  McpServer as McpServerV2,
  ToolAnnotations
} from "@modelcontextprotocol/server";
import type { z } from "zod";

export interface ToolRegistration {
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, z.ZodTypeAny>;
  readonly annotations?: ToolAnnotations;
}

export interface PromptRegistration {
  readonly title?: string;
  readonly description?: string;
  readonly argsSchema?: Record<string, z.ZodTypeAny>;
}

export interface ToolCallExtra {
  readonly signal: AbortSignal;
}

export interface McpServerAdapter {
  registerTool(
    name: string,
    config: ToolRegistration,
    callback: (
      args: Record<string, unknown>,
      extra: ToolCallExtra
    ) => Promise<CallToolResult> | CallToolResult
  ): void;
  registerPrompt(
    name: string,
    config: PromptRegistration,
    callback: (args: Record<string, string>) => unknown
  ): void;
}

type RegisterToolV1 = (
  name: string,
  config: ToolRegistration,
  callback: (
    args: Record<string, unknown>,
    extra: ToolCallExtra
  ) => Promise<CallToolResult> | CallToolResult
) => unknown;

type RegisterPromptV1 = (
  name: string,
  config: PromptRegistration,
  callback: (args: Record<string, string>) => unknown
) => unknown;

type RegisterToolV2 = (
  name: string,
  config: ToolRegistration,
  callback: (
    args: Record<string, unknown>,
    context: { readonly mcpReq: { readonly signal: AbortSignal } }
  ) => Promise<CallToolResult> | CallToolResult
) => unknown;

type RegisterPromptV2 = (
  name: string,
  config: PromptRegistration,
  callback: (args: Record<string, string>) => unknown
) => unknown;

export function adaptV1Server(server: McpServerV1): McpServerAdapter {
  const registerTool = server.registerTool as unknown as RegisterToolV1;
  const registerPrompt = server.registerPrompt as unknown as RegisterPromptV1;

  return {
    registerTool(name, config, callback) {
      registerTool.call(server, name, config, callback);
    },
    registerPrompt(name, config, callback) {
      registerPrompt.call(server, name, config, callback);
    }
  };
}

export function adaptV2Server(server: McpServerV2): McpServerAdapter {
  const registerTool = server.registerTool as unknown as RegisterToolV2;
  const registerPrompt = server.registerPrompt as unknown as RegisterPromptV2;

  return {
    registerTool(name, config, callback) {
      registerTool.call(server, name, config, (args, context) =>
        callback(args, { signal: context.mcpReq.signal })
      );
    },
    registerPrompt(name, config, callback) {
      registerPrompt.call(server, name, config, (args) => callback(args));
    }
  };
}
