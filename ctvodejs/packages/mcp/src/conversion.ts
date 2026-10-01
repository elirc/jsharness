import { createHash } from "node:crypto";

import type { FunctionDefinition, ToolDefinition } from "@ctvodejs/llm";

import type { McpTool } from "./protocol.js";

export const MCP_TOOL_NAME_SEPARATOR = "__";

function readableSegment(value: string): string {
    const normalized = value
        .normalize("NFKC")
        .replaceAll(/[^A-Za-z0-9_-]+/g, "_")
        .replaceAll(/^_+|_+$/g, "")
        .slice(0, 16);
    return normalized === "" ? "unnamed" : normalized;
}

export function canonicalMcpToolName(server_name: string, tool_name: string): string {
    if (server_name.trim() === "" || tool_name.trim() === "") {
        throw new RangeError("MCP server and tool names must not be empty");
    }
    const fingerprint = createHash("sha256")
        .update(JSON.stringify([server_name, tool_name]))
        .digest("base64url")
        .slice(0, 16);
    return ["mcp", readableSegment(server_name), readableSegment(tool_name), fingerprint].join(
        MCP_TOOL_NAME_SEPARATOR,
    );
}

/** Project one untrusted MCP descriptor into the provider-neutral LLM contract. */
export function mcpToolToDefinition(
    server_name: string,
    tool: McpTool,
): ToolDefinition & { function: FunctionDefinition } {
    return {
        type: "function",
        function: {
            name: canonicalMcpToolName(server_name, tool.name),
            description: tool.description.trim(),
            parameters: structuredClone(tool.input_schema),
        },
    };
}
