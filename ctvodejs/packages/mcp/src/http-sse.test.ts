import { describe, expect, it } from "vitest";

import { decodeBoundedMcpSse } from "./http-sse.js";

const encoder = new TextEncoder();

function chunks(values: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            for (const value of values) {
                controller.enqueue(typeof value === "string" ? encoder.encode(value) : value);
            }
            controller.close();
        },
    });
}

async function collect(
    stream: ReadableStream<Uint8Array>,
    options: Parameters<typeof decodeBoundedMcpSse>[1] = {},
) {
    const events = [];
    for await (const event of decodeBoundedMcpSse(stream, options)) events.push(event);
    return events;
}

describe("bounded MCP SSE decoding", () => {
    it("decodes fragmented UTF-8, CRLF, multiline data, ids, and event names", async () => {
        const source = encoder.encode(
            'id: stream-1\r\nevent: message\r\ndata: {"message":"hé\r\ndata: llo"}\r\n\r\n',
        );
        const result = await collect(
            chunks([source.slice(0, 48), source.slice(48, 50), source.slice(50)]),
        );
        expect(result).toEqual([
            {
                data: '{"message":"hé\nllo"}',
                event: "message",
                id: "stream-1",
                retry_ms: undefined,
            },
        ]);
    });

    it("yields an id-only priming event and bounds server retry hints", async () => {
        await expect(
            collect(chunks(["id: cursor-1\nretry: 999999\n\n"]), { max_retry_ms: 25 }),
        ).resolves.toEqual([{ data: "", event: undefined, id: "cursor-1", retry_ms: 25 }]);
    });

    it("supports CR-only framing and dispatches a final unterminated event", async () => {
        await expect(collect(chunks(["data: one\r\rdata: two"]))).resolves.toEqual([
            { data: "one", event: undefined, id: undefined, retry_ms: undefined },
            { data: "two", event: undefined, id: undefined, retry_ms: undefined },
        ]);
    });

    it("rejects invalid UTF-8", async () => {
        await expect(collect(chunks([new Uint8Array([0xff, 0xfe])]))).rejects.toThrow();
    });

    it("enforces stream, event, and event-count bounds while reading", async () => {
        await expect(
            collect(chunks(["data: 123456\n\n"]), { max_stream_bytes: 4 }),
        ).rejects.toThrow("stream exceeds 4 bytes");
        await expect(collect(chunks(["data: 123456\n\n"]), { max_event_bytes: 4 })).rejects.toThrow(
            "event exceeds 4 bytes",
        );
        await expect(
            collect(chunks(["data: one\n\ndata: two\n\n"]), { max_events: 1 }),
        ).rejects.toThrow("stream exceeds 1 events");
    });

    it("cancels the reader when the caller aborts", async () => {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode("data: waiting"));
            },
            cancel() {
                cancelled = true;
            },
        });
        const controller = new AbortController();
        const pending = collect(stream, { signal: controller.signal });
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(cancelled).toBe(true);
    });
});
