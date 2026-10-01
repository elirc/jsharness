import {
    type McpHttpEndpointPolicy,
    resolveMcpHttpEndpoint,
    resolveMcpHttpHeaders,
} from "./http-policy.js";
import { decodeBoundedMcpSse, type McpSseDecodeOptions } from "./http-sse.js";
import { isRecord, type JsonRpcNotification, type JsonRpcRequest } from "./protocol.js";
import type { McpServerNotificationHandler } from "./stdio-transport.js";
import type { McpTransport, McpTransportOptions } from "./transport.js";

const default_max_json_response_bytes = 8 * 1024 * 1024;
const default_max_sse_reconnects = 4;
const default_max_concurrent_requests = 64;
const default_notification_timeout_ms = 1_000;
const default_close_timeout_ms = 1_000;

const hard_max_json_response_bytes = 64 * 1024 * 1024;
const hard_max_sse_reconnects = 32;
const hard_max_concurrent_requests = 1_024;
const hard_max_timeout_ms = 30_000;
const max_session_id_bytes = 4 * 1024;

type FetchImplementation = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type StreamableHttpMcpTransportErrorKind =
    | "cancelled"
    | "closed"
    | "http"
    | "limit"
    | "policy"
    | "protocol"
    | "session_expired"
    | "transport";

export class StreamableHttpMcpTransportError extends Error {
    constructor(
        readonly kind: StreamableHttpMcpTransportErrorKind,
        message: string,
    ) {
        super(message);
        this.name = "StreamableHttpMcpTransportError";
    }
}

export interface StreamableHttpMcpTransportFactoryOptions
    extends McpHttpEndpointPolicy,
        McpSseDecodeOptions {
    headers?: Readonly<Record<string, string>>;
    bearer_token?: string;
    max_json_response_bytes?: number;
    max_sse_reconnects?: number;
    max_concurrent_requests?: number;
    notification_timeout_ms?: number;
    close_timeout_ms?: number;
    on_notification?: McpServerNotificationHandler;
    fetch_implementation?: FetchImplementation;
}

interface ResolvedTransportOptions {
    base_headers: Headers;
    max_json_response_bytes: number;
    max_sse_reconnects: number;
    max_concurrent_requests: number;
    notification_timeout_ms: number;
    close_timeout_ms: number;
    on_notification?: McpServerNotificationHandler;
    fetch_implementation: FetchImplementation;
    sse: McpSseDecodeOptions;
}

function validateBound(name: string, value: number, maximum: number): number {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
    return value;
}

function resolvedOptions(
    options: StreamableHttpMcpTransportFactoryOptions,
): ResolvedTransportOptions {
    return {
        base_headers: resolveMcpHttpHeaders(options.headers, options.bearer_token),
        max_json_response_bytes: validateBound(
            "max_json_response_bytes",
            options.max_json_response_bytes ?? default_max_json_response_bytes,
            hard_max_json_response_bytes,
        ),
        max_sse_reconnects: validateBound(
            "max_sse_reconnects",
            options.max_sse_reconnects ?? default_max_sse_reconnects,
            hard_max_sse_reconnects,
        ),
        max_concurrent_requests: validateBound(
            "max_concurrent_requests",
            options.max_concurrent_requests ?? default_max_concurrent_requests,
            hard_max_concurrent_requests,
        ),
        notification_timeout_ms: validateBound(
            "notification_timeout_ms",
            options.notification_timeout_ms ?? default_notification_timeout_ms,
            hard_max_timeout_ms,
        ),
        close_timeout_ms: validateBound(
            "close_timeout_ms",
            options.close_timeout_ms ?? default_close_timeout_ms,
            hard_max_timeout_ms,
        ),
        on_notification: options.on_notification,
        fetch_implementation: options.fetch_implementation ?? fetch,
        sse: {
            max_event_bytes: options.max_event_bytes,
            max_events: options.max_events,
            max_retry_ms: options.max_retry_ms,
            max_stream_bytes: options.max_stream_bytes,
        },
    };
}

function mediaType(response: Response): string {
    return (
        (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? ""
    );
}

function isRedirectStatus(status: number): boolean {
    return status >= 300 && status < 400;
}

function validateSessionId(value: string): string {
    if (
        value === "" ||
        Buffer.byteLength(value, "ascii") > max_session_id_bytes ||
        [...value].some((character) => {
            const code = character.codePointAt(0) ?? 0;
            return code < 0x21 || code > 0x7e;
        })
    ) {
        throw new StreamableHttpMcpTransportError(
            "protocol",
            "MCP HTTP server returned an invalid session ID",
        );
    }
    return value;
}

async function readBoundedBody(
    response: Response,
    maximum: number,
    signal: AbortSignal,
): Promise<Uint8Array> {
    const content_length = response.headers.get("content-length");
    if (content_length !== null) {
        const parsed = Number(content_length);
        if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum) {
            throw new StreamableHttpMcpTransportError(
                "limit",
                `MCP HTTP response exceeds ${maximum} bytes`,
            );
        }
    }
    if (response.body === null) return new Uint8Array();

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const abortError = () => new DOMException("MCP HTTP body read was cancelled", "AbortError");
    const abort = () => void reader.cancel(abortError()).catch(() => undefined);
    const isAborted = () => signal.aborted;
    try {
        if (isAborted()) throw abortError();
        signal.addEventListener("abort", abort, { once: true });
        while (true) {
            const { done, value } = await reader.read();
            if (isAborted()) throw abortError();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maximum) {
                throw new StreamableHttpMcpTransportError(
                    "limit",
                    `MCP HTTP response exceeds ${maximum} bytes`,
                );
            }
            chunks.push(value);
        }
    } finally {
        signal.removeEventListener("abort", abort);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }

    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return body;
}

function parseJson(bytes: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
        throw new StreamableHttpMcpTransportError(
            "protocol",
            "MCP HTTP response is not valid UTF-8 JSON",
        );
    }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        return Promise.reject(new DOMException("MCP HTTP retry was cancelled", "AbortError"));
    }
    return new Promise((resolve, reject) => {
        const finish = () => {
            signal.removeEventListener("abort", abort);
            resolve();
        };
        const timeout = setTimeout(finish, milliseconds);
        const abort = () => {
            clearTimeout(timeout);
            signal.removeEventListener("abort", abort);
            reject(new DOMException("MCP HTTP retry was cancelled", "AbortError"));
        };
        signal.addEventListener("abort", abort, { once: true });
        void Promise.resolve().then(() => {
            if (signal.aborted) abort();
        });
    });
}

function isNotification(value: unknown): value is JsonRpcNotification {
    return (
        isRecord(value) &&
        value.jsonrpc === "2.0" &&
        !("id" in value) &&
        typeof value.method === "string" &&
        value.method.trim() !== "" &&
        (value.params === undefined || isRecord(value.params))
    );
}

/** MCP 2025-11-25 Streamable HTTP transport with bounded JSON and SSE responses. */
export class StreamableHttpMcpTransport implements McpTransport {
    readonly #endpoint: URL;
    readonly #options: ResolvedTransportOptions;
    readonly #lifetime = new AbortController();
    #state: "closed" | "closing" | "running" = "running";
    #session_id?: string;
    #protocol_version?: string;
    #active_operations = 0;

    constructor(endpoint: string, options: StreamableHttpMcpTransportFactoryOptions = {}) {
        this.#endpoint = resolveMcpHttpEndpoint(endpoint, options);
        this.#options = resolvedOptions(options);
    }

    async request(message: JsonRpcRequest, options: McpTransportOptions = {}): Promise<unknown> {
        this.#requireRunning();
        const signal = this.#signal(options.signal);
        this.#acquireOperation();
        try {
            const response = await this.#send("POST", {
                body: JSON.stringify(message),
                signal,
            });
            this.#requireRequestStatus(response);
            const result = await this.#readRequestResponse(response, message, signal);
            if (message.method === "initialize") this.#captureInitialization(response, result);
            return result;
        } catch (error) {
            throw this.#normalizeError(error, signal);
        } finally {
            this.#active_operations -= 1;
        }
    }

    async notify(message: JsonRpcNotification, options: McpTransportOptions = {}): Promise<void> {
        this.#requireRunning();
        const signal = this.#signal(options.signal);
        this.#acquireOperation();
        try {
            const response = await this.#send("POST", {
                body: JSON.stringify(message),
                signal,
            });
            if (response.status !== 202) {
                this.#throwStatus(response);
            }
            const body = await readBoundedBody(
                response,
                this.#options.max_json_response_bytes,
                signal,
            );
            if (body.byteLength !== 0) {
                throw new StreamableHttpMcpTransportError(
                    "protocol",
                    "MCP HTTP notification response must be empty",
                );
            }
        } catch (error) {
            throw this.#normalizeError(error, signal);
        } finally {
            this.#active_operations -= 1;
        }
    }

    async close(): Promise<void> {
        if (this.#state === "closed" || this.#state === "closing") return;
        this.#state = "closing";
        this.#lifetime.abort();
        const session_id = this.#session_id;
        try {
            if (session_id !== undefined) {
                const signal = AbortSignal.timeout(this.#options.close_timeout_ms);
                const response = await this.#send("DELETE", { signal, session_id });
                if (!response.ok && response.status !== 405) this.#throwStatus(response);
                await response.body?.cancel().catch(() => undefined);
            }
        } catch (error) {
            if (error instanceof StreamableHttpMcpTransportError) throw error;
            throw new StreamableHttpMcpTransportError(
                "transport",
                "MCP HTTP session cleanup failed",
            );
        } finally {
            this.#session_id = undefined;
            this.#state = "closed";
        }
    }

    #requireRunning(): void {
        if (this.#state !== "running") {
            throw new StreamableHttpMcpTransportError(
                "closed",
                `MCP HTTP transport is ${this.#state}`,
            );
        }
    }

    #acquireOperation(): void {
        if (this.#active_operations >= this.#options.max_concurrent_requests) {
            throw new StreamableHttpMcpTransportError(
                "limit",
                `MCP HTTP concurrent requests exceed ${this.#options.max_concurrent_requests}`,
            );
        }
        this.#active_operations += 1;
    }

    #signal(signal?: AbortSignal): AbortSignal {
        return signal === undefined
            ? this.#lifetime.signal
            : AbortSignal.any([this.#lifetime.signal, signal]);
    }

    #headers(options: { last_event_id?: string; session_id?: string } = {}): Headers {
        const headers = new Headers(this.#options.base_headers);
        headers.set("accept", "application/json, text/event-stream");
        if (this.#protocol_version !== undefined) {
            headers.set("mcp-protocol-version", this.#protocol_version);
        }
        const session_id = options.session_id ?? this.#session_id;
        if (session_id !== undefined) headers.set("mcp-session-id", session_id);
        if (options.last_event_id !== undefined) {
            headers.set("last-event-id", options.last_event_id);
        }
        return headers;
    }

    async #send(
        method: "DELETE" | "GET" | "POST",
        options: {
            body?: string;
            last_event_id?: string;
            session_id?: string;
            signal: AbortSignal;
        },
    ): Promise<Response> {
        const headers = this.#headers(options);
        if (options.body !== undefined) headers.set("content-type", "application/json");
        let response: Response;
        try {
            response = await this.#options.fetch_implementation(this.#endpoint, {
                body: options.body,
                headers,
                method,
                redirect: "manual",
                signal: options.signal,
            });
        } catch {
            if (options.signal.aborted) {
                throw new StreamableHttpMcpTransportError(
                    "cancelled",
                    "MCP HTTP operation was cancelled",
                );
            }
            throw new StreamableHttpMcpTransportError(
                "transport",
                "MCP HTTP network operation failed",
            );
        }
        if (response.redirected || isRedirectStatus(response.status)) {
            await response.body?.cancel().catch(() => undefined);
            throw new StreamableHttpMcpTransportError(
                "policy",
                "MCP HTTP redirects require explicit endpoint validation",
            );
        }
        return response;
    }

    #requireRequestStatus(response: Response): void {
        if (response.status === 404 && this.#session_id !== undefined) {
            this.#session_id = undefined;
            throw new StreamableHttpMcpTransportError(
                "session_expired",
                "MCP HTTP session expired and must be initialized again",
            );
        }
        if (!response.ok) this.#throwStatus(response);
    }

    #throwStatus(response: Response): never {
        void response.body?.cancel().catch(() => undefined);
        throw new StreamableHttpMcpTransportError(
            "http",
            `MCP HTTP server returned status ${response.status}`,
        );
    }

    async #readRequestResponse(
        response: Response,
        request: JsonRpcRequest,
        signal: AbortSignal,
    ): Promise<unknown> {
        const media_type = mediaType(response);
        if (media_type === "application/json") {
            const body = await readBoundedBody(
                response,
                this.#options.max_json_response_bytes,
                signal,
            );
            return parseJson(body);
        }
        if (media_type === "text/event-stream") {
            return await this.#readSseResponse(response, request, signal);
        }
        await response.body?.cancel().catch(() => undefined);
        throw new StreamableHttpMcpTransportError(
            "protocol",
            "MCP HTTP response has an unsupported media type",
        );
    }

    async #readSseResponse(
        initial_response: Response,
        request: JsonRpcRequest,
        signal: AbortSignal,
    ): Promise<unknown> {
        let response = initial_response;
        let last_event_id: string | undefined;
        let retry_ms = 0;
        for (let reconnect_index = 0; ; reconnect_index += 1) {
            if (response.body === null) {
                throw new StreamableHttpMcpTransportError(
                    "protocol",
                    "MCP HTTP SSE response has no body",
                );
            }
            try {
                for await (const event of decodeBoundedMcpSse(response.body, {
                    ...this.#options.sse,
                    signal,
                })) {
                    if (event.id !== undefined) last_event_id = event.id;
                    if (event.retry_ms !== undefined) retry_ms = event.retry_ms;
                    if (event.data === "") continue;
                    const value = parseJson(new TextEncoder().encode(event.data));
                    if (isRecord(value) && "id" in value) {
                        if (typeof value.method === "string") {
                            throw new StreamableHttpMcpTransportError(
                                "protocol",
                                "Server-initiated MCP requests are not supported",
                            );
                        }
                        if (value.id !== request.id) {
                            throw new StreamableHttpMcpTransportError(
                                "protocol",
                                "MCP HTTP response ID does not match its request",
                            );
                        }
                        return value;
                    }
                    if (!isNotification(value)) {
                        throw new StreamableHttpMcpTransportError(
                            "protocol",
                            "MCP HTTP SSE data is not a JSON-RPC message",
                        );
                    }
                    await this.#handleNotification(value, signal);
                }
            } catch (error) {
                throw this.#normalizeError(error, signal);
            }

            if (last_event_id === undefined) {
                throw new StreamableHttpMcpTransportError(
                    "protocol",
                    "MCP HTTP SSE stream ended before its response",
                );
            }
            if (reconnect_index >= this.#options.max_sse_reconnects) {
                throw new StreamableHttpMcpTransportError(
                    "limit",
                    `MCP HTTP SSE exceeded ${this.#options.max_sse_reconnects} reconnects`,
                );
            }
            await abortableDelay(retry_ms, signal);
            response = await this.#send("GET", { last_event_id, signal });
            this.#requireRequestStatus(response);
            if (mediaType(response) !== "text/event-stream") {
                await response.body?.cancel().catch(() => undefined);
                throw new StreamableHttpMcpTransportError(
                    "protocol",
                    "MCP HTTP resumed stream has an unsupported media type",
                );
            }
        }
    }

    async #handleNotification(
        notification: JsonRpcNotification,
        operation_signal: AbortSignal,
    ): Promise<void> {
        if (this.#options.on_notification === undefined) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([operation_signal, controller.signal]);
        let timeout: NodeJS.Timeout | undefined;
        const timed_out = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
                controller.abort();
                reject(
                    new StreamableHttpMcpTransportError(
                        "limit",
                        `MCP notification handler exceeded ${this.#options.notification_timeout_ms}ms`,
                    ),
                );
            }, this.#options.notification_timeout_ms);
            timeout.unref();
        });
        const handled = Promise.resolve().then(async () =>
            this.#options.on_notification?.(structuredClone(notification), { signal }),
        );
        try {
            await Promise.race([handled, timed_out]);
        } catch (error) {
            if (error instanceof StreamableHttpMcpTransportError) throw error;
            throw new StreamableHttpMcpTransportError(
                operation_signal.aborted ? "cancelled" : "protocol",
                operation_signal.aborted
                    ? "MCP HTTP operation was cancelled"
                    : "MCP notification handler failed",
            );
        } finally {
            if (timeout !== undefined) clearTimeout(timeout);
        }
    }

    #captureInitialization(response: Response, value: unknown): void {
        const session_id = response.headers.get("mcp-session-id");
        if (session_id !== null) this.#session_id = validateSessionId(session_id);
        if (!isRecord(value) || !isRecord(value.result)) return;
        const protocol_version = value.result.protocolVersion;
        if (typeof protocol_version === "string" && protocol_version.trim() !== "") {
            this.#protocol_version = protocol_version;
        }
    }

    #normalizeError(error: unknown, signal: AbortSignal): StreamableHttpMcpTransportError {
        if (error instanceof StreamableHttpMcpTransportError) return error;
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
            return new StreamableHttpMcpTransportError(
                "cancelled",
                "MCP HTTP operation was cancelled",
            );
        }
        if (error instanceof RangeError) {
            return new StreamableHttpMcpTransportError("limit", error.message);
        }
        return new StreamableHttpMcpTransportError(
            "protocol",
            "MCP HTTP response could not be processed",
        );
    }
}

export function createStreamableHttpMcpTransport(
    endpoint: string,
    options: StreamableHttpMcpTransportFactoryOptions = {},
): StreamableHttpMcpTransport {
    return new StreamableHttpMcpTransport(endpoint, options);
}
