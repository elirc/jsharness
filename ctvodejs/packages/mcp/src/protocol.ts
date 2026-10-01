import type { JsonValue } from "@ctvodejs/llm";

export const MCP_PROTOCOL_VERSION = "2025-11-25";

export type JsonRpcId = number | string;
export type JsonObject = { [key: string]: JsonValue };

export interface JsonRpcRequest {
    jsonrpc: "2.0";
    id: JsonRpcId;
    method: string;
    params?: JsonObject;
}

export interface JsonRpcNotification {
    jsonrpc: "2.0";
    method: string;
    params?: JsonObject;
}

export interface McpImplementation {
    name: string;
    version: string;
    title?: string;
    description?: string;
}

export interface McpServerCapabilities {
    tools?: { list_changed?: boolean };
}

export interface McpInitializeResult {
    protocol_version: string;
    capabilities: McpServerCapabilities;
    server_info: McpImplementation;
    instructions?: string;
}

export interface McpTool {
    name: string;
    title?: string;
    description: string;
    input_schema: JsonObject;
    output_schema?: JsonObject;
}

export interface McpToolPage {
    tools: McpTool[];
    next_cursor?: string;
}

export type McpContentBlock = JsonObject & { type: string };

export interface McpToolCallResult {
    content: McpContentBlock[];
    is_error: boolean;
    structured_content?: JsonValue;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isJsonValue(value: unknown): value is JsonValue {
    if (
        value === null ||
        typeof value === "boolean" ||
        typeof value === "number" ||
        typeof value === "string"
    ) {
        return true;
    }
    if (Array.isArray(value)) return value.every(isJsonValue);
    return isRecord(value) && Object.values(value).every(isJsonValue);
}
