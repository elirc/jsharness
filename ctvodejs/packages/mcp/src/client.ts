import type { JsonValue } from "@ctvodejs/llm";

import { McpClientError } from "./errors.js";
import {
    isJsonValue,
    isRecord,
    type JsonObject,
    type JsonRpcId,
    MCP_PROTOCOL_VERSION,
    type McpContentBlock,
    type McpImplementation,
    type McpInitializeResult,
    type McpTool,
    type McpToolCallResult,
    type McpToolPage,
} from "./protocol.js";
import type { McpTransport } from "./transport.js";

export interface McpClientOptions {
    server_name: string;
    transport: McpTransport;
    client_info?: McpImplementation;
    protocol_version?: string;
    request_timeout_ms?: number;
    max_list_pages?: number;
}

export interface McpRequestOptions {
    signal?: AbortSignal;
    timeout_ms?: number;
}

type ClientState = "closed" | "new" | "ready";

const defaultClientInfo: McpImplementation = { name: "ctvodejs", version: "0.1.0" };

function malformed(message: string): McpClientError {
    return new McpClientError("malformed_response", message);
}

function requiredString(record: Record<string, unknown>, key: string, context: string): string {
    const value = record[key];
    if (typeof value !== "string" || value.trim() === "") {
        throw malformed(`${context}.${key} must be a non-empty string`);
    }
    return value;
}

function optionalString(record: Record<string, unknown>, key: string, context: string) {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw malformed(`${context}.${key} must be a string`);
    return value;
}

function parseImplementation(value: unknown, context: string): McpImplementation {
    if (!isRecord(value)) throw malformed(`${context} must be an object`);
    return {
        name: requiredString(value, "name", context),
        version: requiredString(value, "version", context),
        title: optionalString(value, "title", context),
        description: optionalString(value, "description", context),
    };
}

function parseInitializeResult(value: unknown): McpInitializeResult {
    if (!isRecord(value)) throw malformed("initialize result must be an object");
    const capabilitiesValue = value.capabilities;
    if (!isRecord(capabilitiesValue)) throw malformed("initialize capabilities must be an object");
    const toolsValue = capabilitiesValue.tools;
    if (toolsValue !== undefined && !isRecord(toolsValue)) {
        throw malformed("initialize capabilities.tools must be an object");
    }
    const listChanged = toolsValue?.listChanged;
    if (listChanged !== undefined && typeof listChanged !== "boolean") {
        throw malformed("initialize capabilities.tools.listChanged must be a boolean");
    }
    return {
        protocol_version: requiredString(value, "protocolVersion", "initialize result"),
        capabilities: {
            tools: toolsValue === undefined ? undefined : { list_changed: listChanged as boolean },
        },
        server_info: parseImplementation(value.serverInfo, "initialize result.serverInfo"),
        instructions: optionalString(value, "instructions", "initialize result"),
    };
}

function parseTool(value: unknown, index: number): McpTool {
    const context = `tools[${index}]`;
    if (!isRecord(value)) throw malformed(`${context} must be an object`);
    if (!isRecord(value.inputSchema) || !isJsonValue(value.inputSchema)) {
        throw malformed(`${context}.inputSchema must be a JSON object`);
    }
    if (
        value.outputSchema !== undefined &&
        (!isRecord(value.outputSchema) || !isJsonValue(value.outputSchema))
    ) {
        throw malformed(`${context}.outputSchema must be a JSON object`);
    }
    return {
        name: requiredString(value, "name", context),
        title: optionalString(value, "title", context),
        description: optionalString(value, "description", context) ?? "",
        input_schema: value.inputSchema as JsonObject,
        output_schema: value.outputSchema as JsonObject | undefined,
    };
}

function parseToolPage(value: unknown): McpToolPage {
    if (!isRecord(value) || !Array.isArray(value.tools)) {
        throw malformed("tools/list result.tools must be an array");
    }
    return {
        tools: value.tools.map(parseTool),
        next_cursor: optionalString(value, "nextCursor", "tools/list result"),
    };
}

function parseContentBlock(value: unknown, index: number): McpContentBlock {
    if (!isRecord(value) || !isJsonValue(value)) {
        throw malformed(`tools/call result.content[${index}] must be a JSON object`);
    }
    requiredString(value, "type", `tools/call result.content[${index}]`);
    return value as McpContentBlock;
}

function parseToolCallResult(value: unknown): McpToolCallResult {
    if (!isRecord(value) || !Array.isArray(value.content)) {
        throw malformed("tools/call result.content must be an array");
    }
    if (value.isError !== undefined && typeof value.isError !== "boolean") {
        throw malformed("tools/call result.isError must be a boolean");
    }
    if (value.structuredContent !== undefined && !isJsonValue(value.structuredContent)) {
        throw malformed("tools/call result.structuredContent must be JSON");
    }
    return {
        content: value.content.map(parseContentBlock),
        is_error: value.isError ?? false,
        structured_content: value.structuredContent as JsonValue | undefined,
    };
}

function rpcError(value: Record<string, unknown>): McpClientError {
    const code = value.code;
    const message = value.message;
    if (typeof code !== "number" || typeof message !== "string") {
        return malformed("JSON-RPC error must contain numeric code and string message");
    }
    const data = value.data;
    if (data !== undefined && !isJsonValue(data)) {
        return malformed("JSON-RPC error data must be JSON");
    }
    return new McpClientError("protocol", message, {
        rpc_code: code,
        rpc_data: data,
    });
}

export class McpClient {
    readonly #server_name: string;
    readonly #transport: McpTransport;
    readonly #client_info: McpImplementation;
    readonly #protocol_version: string;
    readonly #request_timeout_ms: number;
    readonly #max_list_pages: number;
    #next_request_id = 1;
    #state: ClientState = "new";
    #initialize_result?: McpInitializeResult;

    constructor(options: McpClientOptions) {
        if (options.server_name.trim() === "")
            throw new RangeError("server_name must not be empty");
        this.#server_name = options.server_name;
        this.#transport = options.transport;
        this.#client_info = structuredClone(options.client_info ?? defaultClientInfo);
        this.#protocol_version = options.protocol_version ?? MCP_PROTOCOL_VERSION;
        this.#request_timeout_ms = options.request_timeout_ms ?? 10_000;
        this.#max_list_pages = options.max_list_pages ?? 100;
        if (this.#request_timeout_ms <= 0)
            throw new RangeError("request_timeout_ms must be positive");
        if (!Number.isInteger(this.#max_list_pages) || this.#max_list_pages <= 0) {
            throw new RangeError("max_list_pages must be a positive integer");
        }
    }

    serverName(): string {
        return this.#server_name;
    }

    initializeResult(): McpInitializeResult | undefined {
        return this.#initialize_result === undefined
            ? undefined
            : structuredClone(this.#initialize_result);
    }

    async initialize(options: McpRequestOptions = {}): Promise<McpInitializeResult> {
        if (this.#state !== "new") {
            throw new McpClientError("state", `MCP client cannot initialize from ${this.#state}`);
        }
        try {
            const result = parseInitializeResult(
                await this.#request(
                    "initialize",
                    {
                        protocolVersion: this.#protocol_version,
                        capabilities: {},
                        clientInfo: this.#client_info as unknown as JsonValue,
                    },
                    options,
                ),
            );
            if (result.protocol_version !== this.#protocol_version) {
                throw new McpClientError(
                    "protocol",
                    `Unsupported MCP protocol version: ${result.protocol_version}`,
                );
            }
            if (result.capabilities.tools === undefined) {
                throw new McpClientError("capability", "MCP server does not advertise tools");
            }
            await this.#bounded(
                (signal) =>
                    this.#transport.notify(
                        { jsonrpc: "2.0", method: "notifications/initialized" },
                        { signal },
                    ),
                options,
            );
            this.#initialize_result = result;
            this.#state = "ready";
            return structuredClone(result);
        } catch (error) {
            this.#state = "closed";
            await this.#transport.close().catch(() => undefined);
            throw error;
        }
    }

    async listTools(options: McpRequestOptions = {}): Promise<McpTool[]> {
        this.#requireReady("list tools");
        const tools: McpTool[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page_index = 0; page_index < this.#max_list_pages; page_index += 1) {
            const params: JsonObject = cursor === undefined ? {} : { cursor };
            const page = parseToolPage(await this.#request("tools/list", params, options));
            tools.push(...page.tools);
            if (page.next_cursor === undefined) return tools;
            if (seenCursors.has(page.next_cursor)) {
                throw malformed(`tools/list repeated cursor: ${page.next_cursor}`);
            }
            seenCursors.add(page.next_cursor);
            cursor = page.next_cursor;
        }
        throw malformed(`tools/list exceeded ${this.#max_list_pages} pages`);
    }

    async callTool(
        name: string,
        arguments_value: JsonObject = {},
        options: McpRequestOptions = {},
    ): Promise<McpToolCallResult> {
        this.#requireReady("call a tool");
        if (name.trim() === "") throw new RangeError("tool name must not be empty");
        return parseToolCallResult(
            await this.#request("tools/call", { name, arguments: arguments_value }, options),
        );
    }

    async close(): Promise<void> {
        if (this.#state === "closed") return;
        this.#state = "closed";
        await this.#transport.close();
    }

    #requireReady(operation: string): void {
        if (this.#state !== "ready") {
            throw new McpClientError("state", `MCP client cannot ${operation} from ${this.#state}`);
        }
    }

    async #request(
        method: string,
        params: JsonObject,
        options: McpRequestOptions,
    ): Promise<unknown> {
        const id = this.#next_request_id;
        this.#next_request_id += 1;
        const envelope = await this.#bounded(
            (signal) => this.#transport.request({ jsonrpc: "2.0", id, method, params }, { signal }),
            options,
        );
        return this.#parseResponseEnvelope(envelope, id);
    }

    #parseResponseEnvelope(value: unknown, expected_id: JsonRpcId): unknown {
        if (!isRecord(value) || value.jsonrpc !== "2.0") {
            throw malformed("transport returned an invalid JSON-RPC response");
        }
        if (value.id !== expected_id) {
            throw malformed(
                `JSON-RPC response id ${String(value.id)} did not match ${expected_id}`,
            );
        }
        const hasError = "error" in value;
        const hasResult = "result" in value;
        if (hasError === hasResult) {
            throw malformed("JSON-RPC response must contain exactly one of result or error");
        }
        if (hasError) {
            if (!isRecord(value.error)) throw malformed("JSON-RPC error must be an object");
            throw rpcError(value.error);
        }
        return value.result;
    }

    async #bounded<T>(
        operation: (signal: AbortSignal) => Promise<T>,
        options: McpRequestOptions,
    ): Promise<T> {
        if (options.signal?.aborted) {
            throw new McpClientError("cancelled", "MCP request was cancelled");
        }
        const timeout_ms = options.timeout_ms ?? this.#request_timeout_ms;
        if (timeout_ms <= 0) throw new RangeError("timeout_ms must be positive");
        const timeoutController = new AbortController();
        const combinedSignal =
            options.signal === undefined
                ? timeoutController.signal
                : AbortSignal.any([options.signal, timeoutController.signal]);
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
            timeoutId = setTimeout(() => {
                timeoutController.abort();
                reject(
                    new McpClientError("timeout", `MCP request timed out after ${timeout_ms}ms`),
                );
            }, timeout_ms);
        });
        let rejectCancellation: ((error: McpClientError) => void) | undefined;
        const cancelled = new Promise<never>((_resolve, reject) => {
            rejectCancellation = reject;
        });
        const onAbort = () =>
            rejectCancellation?.(new McpClientError("cancelled", "MCP request was cancelled"));
        options.signal?.addEventListener("abort", onAbort, { once: true });
        try {
            return await Promise.race([operation(combinedSignal), timeout, cancelled]);
        } catch (error) {
            if (error instanceof McpClientError) throw error;
            if (options.signal?.aborted) {
                throw new McpClientError("cancelled", "MCP request was cancelled", {
                    cause: error,
                });
            }
            if (timeoutController.signal.aborted) {
                throw new McpClientError("timeout", `MCP request timed out after ${timeout_ms}ms`, {
                    cause: error,
                });
            }
            throw new McpClientError(
                "transport",
                `MCP transport failed: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
            );
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            options.signal?.removeEventListener("abort", onAbort);
        }
    }
}
