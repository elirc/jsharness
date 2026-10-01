import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { generate } from "../provider.js";
import { textMessage, type LLMRequest } from "../types.js";
import { createAnthropicProvider } from "./adapter.js";

const fixture = readFileSync(
    new URL("../../fixtures/anthropic-message-stream.sse", import.meta.url),
    "utf8",
);
const errorFixture = readFileSync(
    new URL("../../fixtures/anthropic-error.json", import.meta.url),
    "utf8",
);
const request: LLMRequest = {
    model: "claude-sonnet-4-6",
    messages: [textMessage("user", "hello")],
};

function streamingResponse(
    text: string,
    headers: Record<string, string> = {},
    cutPoints = [1, 9, 63, 257],
): Response {
    const bytes = new TextEncoder().encode(text);
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const end of cutPoints.filter((point) => point > start && point < bytes.length)) {
        chunks.push(bytes.slice(start, end));
        start = end;
    }
    chunks.push(bytes.slice(start));
    return new Response(
        new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
            },
        }),
        { status: 200, headers: { "content-type": "text/event-stream", ...headers } },
    );
}

describe("boundary 2: Anthropic HTTP transport", () => {
    it("sends the required headers and supports endpoint/version injection", async () => {
        const fetchMock = vi.fn(async () => streamingResponse(fixture)) as unknown as typeof fetch;
        const provider = createAnthropicProvider({
            api_key: "test-key",
            base_url: "https://anthropic.test/custom/",
            api_version: "2099-01-01",
            fetch: fetchMock,
        });

        await generate(provider, request);

        const [url, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect(url).toBe("https://anthropic.test/custom/messages");
        expect(init.headers).toEqual({
            "x-api-key": "test-key",
            "anthropic-version": "2099-01-01",
            "content-type": "application/json",
            accept: "text/event-stream",
        });
        expect(JSON.parse(init.body as string)).toMatchObject({
            model: "claude-sonnet-4-6",
            max_tokens: 4096,
            stream: true,
        });
    });

    it.each([
        [401, "authentication", false],
        [403, "authentication", false],
        [429, "rate_limit", true],
        [400, "invalid_request", false],
        [500, "provider", true],
        [529, "provider", true],
    ] as const)("maps HTTP %i to %s", async (status, kind, retryable) => {
        const fetchMock = vi.fn(
            async () =>
                new Response(errorFixture, {
                    status,
                    headers: { "request-id": "req-error", "retry-after": "2" },
                }),
        ) as unknown as typeof fetch;
        const provider = createAnthropicProvider({ api_key: "key", fetch: fetchMock });

        await expect(generate(provider, request)).rejects.toMatchObject({
            kind,
            retryable,
            metadata: {
                provider: "anthropic",
                status,
                code: "overloaded_error",
                request_id: "req-error",
                retry_after: "2",
            },
        });
    });

    it("validates credentials and request shapes locally without exposing the key", async () => {
        const secret = "secret-anthropic-key";
        const missingKeyFetch = vi.fn() as unknown as typeof fetch;
        const missingKeyProvider = createAnthropicProvider({ api_key: "", fetch: missingKeyFetch });
        await expect(generate(missingKeyProvider, request)).rejects.toMatchObject({
            kind: "authentication",
            metadata: { provider: "anthropic" },
        });
        expect(missingKeyFetch).not.toHaveBeenCalled();

        const echoFetch = vi.fn(
            async () =>
                new Response(
                    JSON.stringify({
                        type: "error",
                        error: { type: "invalid_request_error", message: `bad ${secret}` },
                    }),
                    { status: 400 },
                ),
        ) as unknown as typeof fetch;
        const provider = createAnthropicProvider({ api_key: secret, fetch: echoFetch });
        let caught: unknown;
        try {
            await generate(provider, request);
        } catch (error) {
            caught = error;
        }
        expect(JSON.stringify(caught)).not.toContain(secret);
        expect((caught as Error).message).toContain("[REDACTED]");
    });

    it("does not call fetch when already cancelled", async () => {
        const controller = new AbortController();
        controller.abort();
        const fetchMock = vi.fn() as unknown as typeof fetch;
        const provider = createAnthropicProvider({ api_key: "key", fetch: fetchMock });

        await expect(
            generate(provider, request, { signal: controller.signal }),
        ).rejects.toMatchObject({ kind: "cancelled" });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("boundary 3: Anthropic SSE to neutral stream events", () => {
    it("maps split text, thinking, tool JSON, stop reason, model, and usage", async () => {
        const fetchMock = vi.fn(async () =>
            streamingResponse(fixture, { "request-id": "req-header" }),
        ) as unknown as typeof fetch;
        const provider = createAnthropicProvider({ api_key: "key", fetch: fetchMock });

        await expect(generate(provider, request)).resolves.toEqual({
            model: "claude-sonnet-4-6",
            content: "answer",
            reasoning: "plan",
            reasoning_details: [
                JSON.stringify({ type: "thinking", thinking: "plan", signature: "signed" }),
            ],
            finish_reason: "tool_calls",
            tool_calls: [
                {
                    id: "toolu_1",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"README.md"}' },
                },
            ],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 13,
                total_tokens: 113,
                cached_prompt_tokens: 80,
                cache_creation_tokens: 20,
                cache_read_tokens: 80,
            },
            tool_references: [],
            request_id: "req-header",
        });
    });

    it("surfaces malformed required payloads", async () => {
        const provider = createAnthropicProvider({
            api_key: "key",
            fetch: vi.fn(async () =>
                streamingResponse("event: message_start\ndata: {not-json}\n\n"),
            ) as unknown as typeof fetch,
        });

        await expect(generate(provider, request)).rejects.toMatchObject({ kind: "protocol" });
    });

    it("maps an in-stream API error and marks overload as retryable", async () => {
        const provider = createAnthropicProvider({
            api_key: "key",
            fetch: vi.fn(async () =>
                streamingResponse(
                    `event: error\ndata: ${JSON.stringify(JSON.parse(errorFixture))}\n\n`,
                ),
            ) as unknown as typeof fetch,
        });

        await expect(generate(provider, request)).rejects.toMatchObject({
            kind: "provider",
            retryable: true,
            metadata: { code: "overloaded_error" },
        });
    });

    it("cancels an in-progress stream", async () => {
        const start =
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","model":"claude-sonnet-4-6","usage":{"input_tokens":1}}}\n\n';
        let releasePull: (() => void) | undefined;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(start));
            },
            pull() {
                return new Promise<void>((resolve) => {
                    releasePull = resolve;
                });
            },
            cancel() {
                releasePull?.();
            },
        });
        const fetchMock = vi.fn(
            async () => new Response(body, { status: 200 }),
        ) as unknown as typeof fetch;
        const provider = createAnthropicProvider({ api_key: "key", fetch: fetchMock });
        const controller = new AbortController();
        const result = generate(provider, request, { signal: controller.signal });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
        await new Promise((resolve) => setTimeout(resolve, 0));
        controller.abort();

        await expect(result).rejects.toMatchObject({ kind: "cancelled" });
    });
});
