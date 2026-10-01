import { describe, expect, it } from "vitest";

import { decodeServerSentEvents } from "./sse.js";

function byteStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
        },
    });
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
    const values: T[] = [];
    for await (const value of source) values.push(value);
    return values;
}

describe("decodeServerSentEvents", () => {
    it("handles CRLF, comments, metadata, and multi-line data across chunks", async () => {
        const encoded = new TextEncoder().encode(
            "\uFEFF: keep-alive\r\nid: evt-1\r\nevent: message\r\nretry: 1500\r\ndata: first\r\ndata: second \u{1F30A}\r\n\r\n",
        );
        const waveStart = encoded.indexOf(0xf0);
        const chunks = [
            encoded.slice(0, 7),
            encoded.slice(7, waveStart + 1),
            encoded.slice(waveStart + 1, waveStart + 3),
            encoded.slice(waveStart + 3),
        ];

        const events = await collect(decodeServerSentEvents(byteStream(chunks)));
        expect(events).toEqual([
            { event: "message", data: "first\nsecond \u{1F30A}", id: "evt-1", retry: 1500 },
        ]);
    });

    it("dispatches a final event without a trailing blank line", async () => {
        const bytes = new TextEncoder().encode("data: final");

        await expect(collect(decodeServerSentEvents(byteStream([bytes])))).resolves.toEqual([
            { data: "final" },
        ]);
    });
});
