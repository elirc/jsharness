const default_max_stream_bytes = 8 * 1024 * 1024;
const default_max_event_bytes = 1024 * 1024;
const default_max_events = 4_096;
const default_max_retry_ms = 30_000;

const hard_max_stream_bytes = 64 * 1024 * 1024;
const hard_max_event_bytes = 16 * 1024 * 1024;
const hard_max_events = 65_536;
const hard_max_retry_ms = 300_000;

export interface McpSseEvent {
    data: string;
    event?: string;
    id?: string;
    retry_ms?: number;
}

export interface McpSseDecodeOptions {
    signal?: AbortSignal;
    max_stream_bytes?: number;
    max_event_bytes?: number;
    max_events?: number;
    max_retry_ms?: number;
}

interface ResolvedDecodeOptions {
    signal?: AbortSignal;
    max_stream_bytes: number;
    max_event_bytes: number;
    max_events: number;
    max_retry_ms: number;
}

interface PendingEvent {
    data_lines: string[];
    event?: string;
    id?: string;
    retry_ms?: number;
    bytes: number;
    touched: boolean;
}

function validateBound(name: string, value: number, maximum: number): number {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
    return value;
}

function resolvedOptions(options: McpSseDecodeOptions): ResolvedDecodeOptions {
    return {
        signal: options.signal,
        max_stream_bytes: validateBound(
            "max_stream_bytes",
            options.max_stream_bytes ?? default_max_stream_bytes,
            hard_max_stream_bytes,
        ),
        max_event_bytes: validateBound(
            "max_event_bytes",
            options.max_event_bytes ?? default_max_event_bytes,
            hard_max_event_bytes,
        ),
        max_events: validateBound(
            "max_events",
            options.max_events ?? default_max_events,
            hard_max_events,
        ),
        max_retry_ms: validateBound(
            "max_retry_ms",
            options.max_retry_ms ?? default_max_retry_ms,
            hard_max_retry_ms,
        ),
    };
}

function emptyEvent(): PendingEvent {
    return { bytes: 0, data_lines: [], touched: false };
}

function applyLine(pending: PendingEvent, raw_line: string, max_retry_ms: number): void {
    const line = raw_line.startsWith("\uFEFF") ? raw_line.slice(1) : raw_line;
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
        case "data":
            pending.data_lines.push(value);
            pending.touched = true;
            break;
        case "event":
            pending.event = value;
            pending.touched = true;
            break;
        case "id":
            if (!value.includes("\0")) {
                pending.id = value;
                pending.touched = true;
            }
            break;
        case "retry": {
            if (!/^\d+$/u.test(value)) break;
            const retry_ms = Number(value);
            if (Number.isSafeInteger(retry_ms)) {
                pending.retry_ms = Math.min(retry_ms, max_retry_ms);
                pending.touched = true;
            }
            break;
        }
    }
}

function dispatch(pending: PendingEvent): McpSseEvent | undefined {
    if (!pending.touched) return undefined;
    return {
        data: pending.data_lines.join("\n"),
        event: pending.event,
        id: pending.id,
        retry_ms: pending.retry_ms,
    };
}

function lineBoundary(buffer: string, final: boolean): { line: string; rest: string } | undefined {
    for (let index = 0; index < buffer.length; index += 1) {
        const character = buffer[index];
        if (character === "\n") {
            return { line: buffer.slice(0, index), rest: buffer.slice(index + 1) };
        }
        if (character === "\r") {
            if (index + 1 === buffer.length && !final) return undefined;
            const width = buffer[index + 1] === "\n" ? 2 : 1;
            return { line: buffer.slice(0, index), rest: buffer.slice(index + width) };
        }
    }
    if (final && buffer !== "") return { line: buffer, rest: "" };
    return undefined;
}

/** Incrementally decode a hostile SSE byte stream with explicit resource bounds. */
export async function* decodeBoundedMcpSse(
    stream: ReadableStream<Uint8Array>,
    options: McpSseDecodeOptions = {},
): AsyncIterable<McpSseEvent> {
    const resolved = resolvedOptions(options);
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let pending = emptyEvent();
    let stream_bytes = 0;
    let event_count = 0;
    const abortError = () => new DOMException("MCP SSE decoding was cancelled", "AbortError");
    const abort = () => void reader.cancel(abortError()).catch(() => undefined);
    const isAborted = () => resolved.signal?.aborted === true;

    const consume = function* (final: boolean): Generator<McpSseEvent> {
        let boundary = lineBoundary(buffer, final);
        while (boundary !== undefined) {
            buffer = boundary.rest;
            pending.bytes += Buffer.byteLength(boundary.line, "utf8") + 1;
            if (pending.bytes > resolved.max_event_bytes) {
                throw new RangeError(`MCP SSE event exceeds ${resolved.max_event_bytes} bytes`);
            }
            if (boundary.line === "") {
                const event = dispatch(pending);
                pending = emptyEvent();
                if (event !== undefined) {
                    event_count += 1;
                    if (event_count > resolved.max_events) {
                        throw new RangeError(
                            `MCP SSE stream exceeds ${resolved.max_events} events`,
                        );
                    }
                    yield event;
                }
            } else {
                applyLine(pending, boundary.line, resolved.max_retry_ms);
            }
            boundary = lineBoundary(buffer, final);
        }
    };

    try {
        if (isAborted()) throw abortError();
        resolved.signal?.addEventListener("abort", abort, { once: true });
        while (true) {
            const { done, value } = await reader.read();
            if (isAborted()) throw abortError();
            if (done) break;
            stream_bytes += value.byteLength;
            if (stream_bytes > resolved.max_stream_bytes) {
                throw new RangeError(`MCP SSE stream exceeds ${resolved.max_stream_bytes} bytes`);
            }
            buffer += decoder.decode(value, { stream: true });
            yield* consume(false);
        }
        buffer += decoder.decode();
        yield* consume(true);
        const event = dispatch(pending);
        if (event !== undefined) {
            event_count += 1;
            if (event_count > resolved.max_events) {
                throw new RangeError(`MCP SSE stream exceeds ${resolved.max_events} events`);
            }
            yield event;
        }
    } finally {
        resolved.signal?.removeEventListener("abort", abort);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
