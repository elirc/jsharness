import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { generate } from "../provider.js";
import { textMessage, type LLMRequest } from "../types.js";
import {
    createOpenAIProvider,
    createOpenRouterProvider,
    OpenAICompatibleProvider,
} from "./adapter.js";

const fixture = readFileSync(
    new URL("../../fixtures/openai-chat-stream.sse", import.meta.url),
    "utf8",
);
const request: LLMRequest = {
    model: "gpt-5.4",
    messages: [textMessage("user", "hello")],
};

function streamingResponse(text: string, headers: Record<string, string> = {}): Response {
    const bytes = new TextEncoder().encode(text);
    const cutPoints = [1, 13, 57, 131, bytes.length - 2].filter(
        (point, index, points) =>
            point > 0 && point < bytes.length && point > (points[index - 1] ?? -1),
    );
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const end of cutPoints) {
        chunks.push(bytes.slice(start, end));
        start = end;
    }
    chunks.push(bytes.slice(start));
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
        },
    });
    return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream", ...headers },
    });
}

describe("OpenAICompatibleProvider", () => {
    it("maps a recorded SSE fixture into the neutral response", async () => {
        const fetchMock = vi.fn(async () =>
            streamingResponse(fixture, {
                "x-request-id": "req-1",
                "openai-organization": "org-1",
            }),
        ) as unknown as typeof fetch;
        const provider = createOpenAIProvider({ api_key: "test-key", fetch: fetchMock });

        await expect(generate(provider, request)).resolves.toEqual({
            model: "gpt-5.4",
            content: "hello world",
            reasoning: "check ",
            finish_reason: "tool_calls",
            tool_calls: [
                {
                    id: "call-1",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"README.md"}' },
                },
            ],
            usage: {
                prompt_tokens: 12,
                completion_tokens: 5,
                total_tokens: 17,
                cached_prompt_tokens: 9,
            },
            tool_references: [],
            request_id: "req-1",
            organization_id: "org-1",
        });

        const [url, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [
            string,
            RequestInit,
        ];
        expect(url).toBe("https://api.openai.com/v1/chat/completions");
        expect(init.headers).toMatchObject({ authorization: "Bearer test-key" });
        expect(JSON.parse(init.body as string)).toMatchObject({ model: "gpt-5.4", stream: true });
    });

    it.each([
        [401, "authentication", false],
        [403, "authentication", false],
        [429, "rate_limit", true],
        [400, "invalid_request", false],
        [500, "provider", true],
    ] as const)("maps HTTP %i to %s", async (status, kind, retryable) => {
        const fetchMock = vi.fn(
            async () =>
                new Response(JSON.stringify({ error: { message: "failure", code: "bad" } }), {
                    status,
                    headers: { "retry-after": "2", "x-request-id": "req-error" },
                }),
        ) as unknown as typeof fetch;
        const provider = new OpenAICompatibleProvider({
            provider_name: "example",
            base_url: "https://example.test/v1",
            api_key: "key",
            fetch: fetchMock,
        });

        await expect(generate(provider, request)).rejects.toMatchObject({
            kind,
            retryable,
            metadata: {
                provider: "example",
                status,
                code: "bad",
                request_id: "req-error",
                retry_after: "2",
            },
        });
    });

    it("passes AbortSignal to fetch and normalizes aborts", async () => {
        const controller = new AbortController();
        controller.abort();
        const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
            expect(init?.signal).toBe(controller.signal);
            throw new DOMException("aborted", "AbortError");
        }) as unknown as typeof fetch;
        const provider = createOpenAIProvider({ api_key: "key", fetch: fetchMock });

        await expect(
            generate(provider, request, { signal: controller.signal }),
        ).rejects.toMatchObject({
            kind: "cancelled",
            retryable: false,
        });
    });

    it("adds OpenRouter attribution headers without forking adapter logic", async () => {
        const fetchMock = vi.fn(async () =>
            streamingResponse("data: [DONE]\n\n"),
        ) as unknown as typeof fetch;
        const provider = createOpenRouterProvider({
            api_key: "key",
            site_url: "https://ctvodejs.example",
            app_name: "ctvodejs",
            fetch: fetchMock,
        });

        await generate(provider, request);
        const init = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit;
        expect(init.headers).toMatchObject({
            "HTTP-Referer": "https://ctvodejs.example",
            "X-Title": "ctvodejs",
        });
    });
});
