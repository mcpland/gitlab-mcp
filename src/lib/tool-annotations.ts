import type { ToolAnnotations } from "@modelcontextprotocol/server";

import type { ToolCapability } from "./tool-capabilities.js";

export function annotationsForCapabilities(
  capabilities: readonly ToolCapability[]
): ToolAnnotations {
  const isReadOnly = !capabilities.some((capability) =>
    ["write", "delete", "admin"].includes(capability)
  );

  return {
    readOnlyHint: isReadOnly,
    destructiveHint: capabilities.includes("delete"),
    idempotentHint: isReadOnly,
    openWorldHint: true
  };
}

export const healthToolAnnotations: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  // check_gitlab=true contacts the configured GitLab instance.
  openWorldHint: true
};
