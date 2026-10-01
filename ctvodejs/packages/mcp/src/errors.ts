import type { JsonValue } from "@ctvodejs/llm";

export type McpClientErrorKind =
    | "cancelled"
    | "capability"
    | "malformed_response"
    | "protocol"
    | "state"
    | "timeout"
    | "transport";

export interface McpClientErrorOptions {
    cause?: unknown;
    rpc_code?: number;
    rpc_data?: JsonValue;
}

export class McpClientError extends Error {
    readonly kind: McpClientErrorKind;
    readonly rpc_code?: number;
    readonly rpc_data?: JsonValue;

    constructor(kind: McpClientErrorKind, message: string, options: McpClientErrorOptions = {}) {
        super(message, { cause: options.cause });
        this.name = "McpClientError";
        this.kind = kind;
        this.rpc_code = options.rpc_code;
        this.rpc_data = options.rpc_data;
    }
}
