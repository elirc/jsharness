import type { JsonRpcNotification, JsonRpcRequest } from "./protocol.js";

export interface McpTransportOptions {
    signal?: AbortSignal;
}

/** A wire boundary. Implementations return a complete JSON-RPC response envelope. */
export interface McpTransport {
    request(message: JsonRpcRequest, options?: McpTransportOptions): Promise<unknown>;
    notify(message: JsonRpcNotification, options?: McpTransportOptions): Promise<void>;
    close(): Promise<void>;
}
