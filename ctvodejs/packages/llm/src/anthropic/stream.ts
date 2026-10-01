import { LLMError } from "../errors.js";
import { decodeServerSentEvents } from "../openai-compat/sse.js";
import type { StreamEvent } from "../stream.js";
import type { FinishReason, JsonValue, LLMResponse, Usage } from "../types.js";

interface AnthropicStreamContext {
    body: ReadableStream<Uint8Array>;
    model: string;
    provider: string;
    request_id?: string;
    signal?: AbortSignal;
    redact(message: string): string;
}

type ThinkingState =
    | { type: "thinking"; thinking: string; signature?: string }
    | { type: "redacted_thinking"; data: string };

function record(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new LLMError("protocol", `Invalid Anthropic ${label}`);
    }
    return value as Record<string, unknown>;
}

function stringField(value: Record<string, unknown>, key: string, label: string): string {
    const field = value[key];
    if (typeof field !== "string") {
        throw new LLMError("protocol", `Invalid Anthropic ${label}.${key}`);
    }
    return field;
}

function indexField(value: Record<string, unknown>, label: string): number {
    const index = value.index;
    if (!Number.isSafeInteger(index) || (index as number) < 0) {
        throw new LLMError("protocol", `Invalid Anthropic ${label}.index`);
    }
    return index as number;
}

function tokenField(
    value: Record<string, unknown>,
    key: string,
    required = false,
): number | undefined {
    const field = value[key];
    if (field === undefined && !required) return undefined;
    if (!Number.isSafeInteger(field) || (field as number) < 0) {
        throw new LLMError("protocol", `Invalid Anthropic usage.${key}`);
    }
    return field as number;
}

function finishReason(value: string): FinishReason {
    switch (value) {
        case "end_turn":
        case "stop_sequence":
            return "stop";
        case "max_tokens":
        case "model_context_window_exceeded":
            return "length";
        case "tool_use":
            return "tool_calls";
        case "pause_turn":
            return "pause";
        case "refusal":
            return "refusal";
        default:
            return "error";
    }
}

function streamError(payload: Record<string, unknown>, context: AnthropicStreamContext): LLMError {
    const error = record(payload.error, "stream error");
    const code = stringField(error, "type", "stream error");
    const message = context.redact(stringField(error, "message", "stream error"));
    const retryable = code === "overloaded_error" || code === "rate_limit_error";
    return new LLMError(code === "rate_limit_error" ? "rate_limit" : "provider", message, {
        retryable,
        metadata: { provider: context.provider, code, request_id: context.request_id },
    });
}

function usageSnapshot(
    inputTokens: number,
    outputTokens: number,
    cacheCreationTokens?: number,
    cacheReadTokens?: number,
): Usage {
    return {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        ...(cacheReadTokens === undefined ? {} : { cached_prompt_tokens: cacheReadTokens }),
        ...(cacheCreationTokens === undefined
            ? {}
            : { cache_creation_tokens: cacheCreationTokens }),
        ...(cacheReadTokens === undefined ? {} : { cache_read_tokens: cacheReadTokens }),
    };
}

export async function* translateAnthropicStream(
    context: AnthropicStreamContext,
): AsyncIterable<StreamEvent> {
    let model = context.model;
    let responseId: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheCreationTokens: number | undefined;
    let cacheReadTokens: number | undefined;
    let usage: Usage | undefined;
    let reason: FinishReason | undefined;
    let rawReason: string | undefined;
    let receivedStart = false;
    let receivedStop = false;
    const thinkingBlocks = new Map<number, ThinkingState>();
    const toolCallIds = new Map<number, string>();

    for await (const event of decodeServerSentEvents(context.body, context.signal)) {
        let payload: Record<string, unknown>;
        try {
            payload = record(JSON.parse(event.data), "SSE JSON");
        } catch (error) {
            if (error instanceof LLMError) throw error;
            throw new LLMError("protocol", "Invalid Anthropic SSE JSON", { cause: error });
        }
        const type = stringField(payload, "type", "stream event");
        switch (type) {
            case "message_start": {
                const message = record(payload.message, "message_start.message");
                responseId = stringField(message, "id", "message_start.message");
                model = stringField(message, "model", "message_start.message");
                const rawUsage = record(message.usage, "message_start.message.usage");
                inputTokens = tokenField(rawUsage, "input_tokens", true) as number;
                outputTokens = tokenField(rawUsage, "output_tokens") ?? 0;
                cacheCreationTokens = tokenField(rawUsage, "cache_creation_input_tokens");
                cacheReadTokens = tokenField(rawUsage, "cache_read_input_tokens");
                usage = usageSnapshot(
                    inputTokens,
                    outputTokens,
                    cacheCreationTokens,
                    cacheReadTokens,
                );
                receivedStart = true;
                yield { type: "usage", usage };
                break;
            }
            case "content_block_start": {
                const index = indexField(payload, "content_block_start");
                const block = record(payload.content_block, "content_block_start.content_block");
                const blockType = stringField(block, "type", "content_block_start.content_block");
                if (blockType === "text") {
                    const text = stringField(block, "text", "content_block_start.content_block");
                    if (text !== "") yield { type: "text.delta", delta: text };
                } else if (blockType === "thinking") {
                    const thinking = stringField(
                        block,
                        "thinking",
                        "content_block_start.content_block",
                    );
                    const signature =
                        typeof block.signature === "string" ? block.signature : undefined;
                    thinkingBlocks.set(index, { type: "thinking", thinking, signature });
                    if (thinking !== "") yield { type: "reasoning.delta", delta: thinking };
                } else if (blockType === "redacted_thinking") {
                    thinkingBlocks.set(index, {
                        type: "redacted_thinking",
                        data: stringField(block, "data", "content_block_start.content_block"),
                    });
                } else if (blockType === "tool_use") {
                    const id = stringField(block, "id", "content_block_start.content_block");
                    const name = stringField(block, "name", "content_block_start.content_block");
                    const input = record(block.input, "content_block_start.content_block.input");
                    toolCallIds.set(index, id);
                    yield { type: "tool_call.started", call_id: id, name };
                    if (Object.keys(input).length > 0) {
                        yield {
                            type: "tool_call.delta",
                            call_id: id,
                            delta: JSON.stringify(input),
                        };
                    }
                }
                break;
            }
            case "content_block_delta": {
                const index = indexField(payload, "content_block_delta");
                const delta = record(payload.delta, "content_block_delta.delta");
                const deltaType = stringField(delta, "type", "content_block_delta.delta");
                if (deltaType === "text_delta") {
                    const text = stringField(delta, "text", "content_block_delta.delta");
                    if (text !== "") yield { type: "text.delta", delta: text };
                } else if (deltaType === "thinking_delta") {
                    const thinking = stringField(delta, "thinking", "content_block_delta.delta");
                    const state = thinkingBlocks.get(index) ?? {
                        type: "thinking",
                        thinking: "",
                    };
                    if (state.type !== "thinking") {
                        throw new LLMError(
                            "protocol",
                            `Anthropic thinking delta targeted a redacted block at index ${index}`,
                        );
                    }
                    state.thinking += thinking;
                    thinkingBlocks.set(index, state);
                    if (thinking !== "") yield { type: "reasoning.delta", delta: thinking };
                } else if (deltaType === "signature_delta") {
                    const state = thinkingBlocks.get(index) ?? {
                        type: "thinking",
                        thinking: "",
                    };
                    if (state.type !== "thinking") {
                        throw new LLMError(
                            "protocol",
                            `Anthropic signature delta targeted a redacted block at index ${index}`,
                        );
                    }
                    state.signature = stringField(delta, "signature", "content_block_delta.delta");
                    thinkingBlocks.set(index, state);
                } else if (deltaType === "input_json_delta") {
                    const callId = toolCallIds.get(index);
                    if (callId === undefined) {
                        throw new LLMError(
                            "protocol",
                            `Anthropic tool delta arrived before block start at index ${index}`,
                        );
                    }
                    const partialJson = stringField(
                        delta,
                        "partial_json",
                        "content_block_delta.delta",
                    );
                    if (partialJson !== "") {
                        yield { type: "tool_call.delta", call_id: callId, delta: partialJson };
                    }
                }
                break;
            }
            case "content_block_stop":
                indexField(payload, "content_block_stop");
                break;
            case "message_delta": {
                const delta = record(payload.delta, "message_delta.delta");
                if (delta.stop_reason !== null && delta.stop_reason !== undefined) {
                    rawReason = stringField(delta, "stop_reason", "message_delta.delta");
                    reason = finishReason(rawReason);
                }
                const rawUsage = record(payload.usage, "message_delta.usage");
                outputTokens = tokenField(rawUsage, "output_tokens", true) as number;
                inputTokens = tokenField(rawUsage, "input_tokens") ?? inputTokens;
                cacheCreationTokens =
                    tokenField(rawUsage, "cache_creation_input_tokens") ?? cacheCreationTokens;
                cacheReadTokens =
                    tokenField(rawUsage, "cache_read_input_tokens") ?? cacheReadTokens;
                usage = usageSnapshot(
                    inputTokens,
                    outputTokens,
                    cacheCreationTokens,
                    cacheReadTokens,
                );
                yield { type: "usage", usage };
                break;
            }
            case "message_stop":
                receivedStop = true;
                break;
            case "error":
                throw streamError(payload, context);
            case "ping":
                break;
            default:
                break;
        }
    }

    if (!receivedStart) throw new LLMError("protocol", "Anthropic stream had no message_start");
    if (!receivedStop) throw new LLMError("protocol", "Anthropic stream had no message_stop");
    if (reason === undefined) throw new LLMError("protocol", "Anthropic stream had no stop reason");
    const reasoningDetails: string[] = [];
    for (const state of thinkingBlocks.values()) {
        const detail: Record<string, JsonValue> =
            state.type === "thinking"
                ? {
                      type: "thinking",
                      thinking: state.thinking,
                      ...(state.signature === undefined ? {} : { signature: state.signature }),
                  }
                : { type: "redacted_thinking", data: state.data };
        reasoningDetails.push(JSON.stringify(detail));
    }
    const response: LLMResponse = {
        model,
        finish_reason: reason,
        ...(reason === "error" && rawReason !== undefined
            ? { finish_error: `Unknown Anthropic stop reason: ${rawReason}` }
            : {}),
        ...(usage === undefined ? {} : { usage }),
        ...(reasoningDetails.length === 0 ? {} : { reasoning_details: reasoningDetails }),
        tool_references: [],
        request_id: context.request_id ?? responseId,
    };
    yield { type: "done", response };
}
