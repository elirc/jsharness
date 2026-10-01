import { describe, expect, it } from "vitest";

import { LLMError, normalizeProviderError } from "./errors.js";
import { generate, validateBasicRequest } from "./provider.js";
import { ScriptedProvider } from "./scripted-provider.js";
import { collectStream, StreamAssembler, type StreamEvent } from "./stream.js";
import { textMessage, type LLMRequest, type LLMResponse, type Usage } from "./types.js";

const request: LLMRequest = {
    model: "test-model",
    messages: [textMessage("user", "hello")],
};

const usage: Usage = {
    prompt_tokens: 4,
    completion_tokens: 2,
    total_tokens: 6,
    cached_prompt_tokens: 1,
};

function doneResponse(overrides: Partial<LLMResponse> = {}): LLMResponse {
    return {
        model: "test-model",
        finish_reason: "stop",
        tool_references: [],
        ...overrides,
    };
}

describe("provider contract", () => {
    it("assembles text, reasoning, and usage from a normal stream", async () => {
        const provider = new ScriptedProvider([
            { event: { type: "reasoning.delta", delta: "check " } },
            { event: { type: "reasoning.delta", delta: "facts" } },
            { event: { type: "text.delta", delta: "hel" } },
            { event: { type: "text.delta", delta: "lo" } },
            { event: { type: "usage", usage } },
            { event: { type: "done", response: doneResponse() } },
        ]);

        await expect(generate(provider, request)).resolves.toEqual({
            ...doneResponse(),
            content: "hello",
            reasoning: "check facts",
            usage,
        });
    });

    it("assembles interleaved incremental tool calls without parsing partial JSON", async () => {
        const provider = new ScriptedProvider([
            { event: { type: "tool_call.started", call_id: "call-1", name: "read_file" } },
            { event: { type: "tool_call.started", call_id: "call-2", name: "code_search" } },
            { event: { type: "tool_call.delta", call_id: "call-1", delta: '{"path":' } },
            { event: { type: "tool_call.delta", call_id: "call-2", delta: '{"query":"event"' } },
            { event: { type: "tool_call.delta", call_id: "call-1", delta: '"README.md"}' } },
            { event: { type: "tool_call.delta", call_id: "call-2", delta: "}" } },
            {
                event: {
                    type: "done",
                    response: doneResponse({ finish_reason: "tool_calls" }),
                },
            },
        ]);

        const response = await generate(provider, request);
        expect(response.tool_calls).toEqual([
            {
                id: "call-1",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"README.md"}' },
            },
            {
                id: "call-2",
                type: "function",
                function: { name: "code_search", arguments: '{"query":"event"}' },
            },
        ]);
    });

    it("uses final tool calls when a provider omits the name from the start event", async () => {
        const finalToolCall = {
            id: "call-1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"README.md"}' },
        };
        const provider = new ScriptedProvider([
            { event: { type: "tool_call.started", call_id: "call-1" } },
            {
                event: {
                    type: "tool_call.delta",
                    call_id: "call-1",
                    delta: '{"path":"README.md"}',
                },
            },
            {
                event: {
                    type: "done",
                    response: doneResponse({
                        finish_reason: "tool_calls",
                        tool_calls: [finalToolCall],
                    }),
                },
            },
        ]);

        await expect(generate(provider, request)).resolves.toMatchObject({
            tool_calls: [finalToolCall],
        });
    });

    it("cancels an active stream through AbortSignal", async () => {
        const provider = new ScriptedProvider([
            { event: { type: "text.delta", delta: "first" } },
            { event: { type: "text.delta", delta: "second" }, delay_ms: 100 },
        ]);
        const controller = new AbortController();
        const iterator = provider
            .stream(request, { signal: controller.signal })
            [Symbol.asyncIterator]();

        await expect(iterator.next()).resolves.toMatchObject({ value: { delta: "first" } });
        controller.abort();
        await expect(iterator.next()).rejects.toMatchObject({
            kind: "cancelled",
            retryable: false,
        });
    });

    it("preserves typed scripted failures", async () => {
        const failure = new LLMError("rate_limit", "too many requests", { retryable: true });
        const provider = new ScriptedProvider([{ error: failure }]);

        await expect(generate(provider, request)).rejects.toBe(failure);
    });
});

describe("stream protocol validation", () => {
    it("rejects a tool delta before its start", async () => {
        const events: StreamEvent[] = [
            { type: "tool_call.delta", call_id: "missing", delta: "{}" },
            { type: "done", response: doneResponse() },
        ];

        await expect(collectStream(eventsToAsync(events))).rejects.toMatchObject({
            kind: "protocol",
            message: "Tool call delta arrived before start: missing",
        });
    });

    it("rejects streams without a done event", async () => {
        await expect(
            collectStream(eventsToAsync([{ type: "text.delta", delta: "partial" }])),
        ).rejects.toMatchObject({ kind: "protocol" });
    });

    it("rejects events after done", () => {
        const assembler = new StreamAssembler();
        assembler.push({ type: "done", response: doneResponse() });

        expect(() => assembler.push({ type: "text.delta", delta: "late" })).toThrow(
            "Received text.delta after done",
        );
    });

    it("rejects unnamed tool calls at completion", async () => {
        await expect(
            collectStream(
                eventsToAsync([
                    { type: "tool_call.started", call_id: "call-1" },
                    { type: "done", response: doneResponse({ finish_reason: "tool_calls" }) },
                ]),
            ),
        ).rejects.toThrow("Tool call completed without a name: call-1");
    });
});

describe("request and error normalization", () => {
    it("rejects invalid generic request fields", () => {
        expect(() => validateBasicRequest({ ...request, model: " " })).toThrow(
            "model must not be empty",
        );
        expect(() => validateBasicRequest({ ...request, messages: [] })).toThrow(
            "messages must not be empty",
        );
        expect(() => validateBasicRequest({ ...request, max_tokens: 0 })).toThrow(
            "max_tokens must be a positive integer",
        );
    });

    it("classifies transport TypeErrors as retryable network failures", () => {
        expect(normalizeProviderError(new TypeError("fetch failed"), "example")).toMatchObject({
            kind: "network",
            retryable: true,
            metadata: { provider: "example" },
        });
    });
});

async function* eventsToAsync(events: readonly StreamEvent[]): AsyncIterable<StreamEvent> {
    yield* events;
}
