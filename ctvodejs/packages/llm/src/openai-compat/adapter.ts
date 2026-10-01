import { LLMError, normalizeProviderError } from "../errors.js";
import { validateBasicRequest, type LLMProvider, type StreamOptions } from "../provider.js";
import type { StreamEvent } from "../stream.js";
import type { FinishReason, JsonValue, LLMRequest, ProviderCapabilities, Usage } from "../types.js";
import { decodeServerSentEvents } from "./sse.js";
import { toOpenAIChatRequest } from "./wire.js";

export interface OpenAICompatibleProviderOptions {
    provider_name: string;
    base_url: string;
    api_key: string;
    default_headers?: Record<string, string>;
    fetch?: typeof fetch;
    context_size?: number;
    supports_reasoning?: boolean;
    supports_vision?: boolean;
}

interface ToolCallState {
    id?: string;
    name: string;
    pendingArguments: string[];
    emitted: boolean;
}

interface OpenAIChunk {
    id?: string;
    model?: string;
    choices?: Array<{
        delta?: {
            content?: string | null;
            reasoning?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{
                index?: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
            }>;
        };
        finish_reason?: string | null;
    }>;
    usage?: Record<string, unknown>;
    error?: { message?: string; code?: string };
}

function numberField(value: Record<string, unknown>, key: string): number {
    const field = value[key];
    return typeof field === "number" && Number.isSafeInteger(field) && field >= 0 ? field : 0;
}

function parseUsage(value: Record<string, unknown>): Usage {
    const promptDetails = value.prompt_tokens_details;
    const cachedFromDetails =
        typeof promptDetails === "object" && promptDetails !== null
            ? numberField(promptDetails as Record<string, unknown>, "cached_tokens")
            : 0;
    const cached = numberField(value, "cached_prompt_tokens") || cachedFromDetails;
    return {
        prompt_tokens: numberField(value, "prompt_tokens"),
        completion_tokens: numberField(value, "completion_tokens"),
        total_tokens: numberField(value, "total_tokens"),
        ...(cached === 0 ? {} : { cached_prompt_tokens: cached }),
        ...(numberField(value, "cache_creation_tokens") === 0
            ? {}
            : { cache_creation_tokens: numberField(value, "cache_creation_tokens") }),
        ...(numberField(value, "cache_read_tokens") === 0
            ? {}
            : { cache_read_tokens: numberField(value, "cache_read_tokens") }),
    };
}

function finishReason(value: string | null | undefined): FinishReason {
    switch (value) {
        case "length":
            return "length";
        case "tool_calls":
        case "function_call":
            return "tool_calls";
        case "content_filter":
            return "content_filter";
        case "pause":
            return "pause";
        case "refusal":
            return "refusal";
        case "stop":
        case null:
        case undefined:
            return "stop";
        default:
            return "error";
    }
}

function errorFromResponse(response: Response, body: unknown, provider: string): LLMError {
    const record =
        typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const nested =
        typeof record.error === "object" && record.error !== null
            ? (record.error as Record<string, unknown>)
            : record;
    const message = typeof nested.message === "string" ? nested.message : response.statusText;
    const code = typeof nested.code === "string" ? nested.code : undefined;
    const metadata = {
        provider,
        status: response.status,
        code,
        request_id: response.headers.get("x-request-id") ?? undefined,
        organization_id: response.headers.get("openai-organization") ?? undefined,
        retry_after: response.headers.get("retry-after") ?? undefined,
    };
    if (response.status === 401 || response.status === 403) {
        return new LLMError("authentication", message, { metadata });
    }
    if (response.status === 429) {
        return new LLMError("rate_limit", message, { metadata, retryable: true });
    }
    if (response.status >= 400 && response.status < 500) {
        return new LLMError("invalid_request", message, { metadata });
    }
    return new LLMError("provider", message, {
        metadata,
        retryable: response.status >= 500,
    });
}

async function responseBody(response: Response): Promise<unknown> {
    const text = await response.text();
    try {
        return JSON.parse(text) as JsonValue;
    } catch {
        return text;
    }
}

export class OpenAICompatibleProvider implements LLMProvider {
    readonly name: string;
    readonly #options: OpenAICompatibleProviderOptions;

    constructor(options: OpenAICompatibleProviderOptions) {
        this.#options = options;
        this.name = options.provider_name;
    }

    capabilities(model: string): ProviderCapabilities {
        return {
            provider_name: this.name,
            model,
            streaming: true,
            reasoning: this.#options.supports_reasoning ?? true,
            reasoning_effort: true,
            tools: true,
            parallel_tools: true,
            structured_output: true,
            context_caching: true,
            vision: this.#options.supports_vision ?? true,
            context_size: this.#options.context_size ?? 128_000,
        };
    }

    validateRequest(request: LLMRequest): void {
        validateBasicRequest(request);
        if (this.#options.api_key.trim() === "") {
            throw new LLMError("authentication", `${this.name} API key is not configured`, {
                metadata: { provider: this.name },
            });
        }
    }

    async *stream(request: LLMRequest, options: StreamOptions = {}): AsyncIterable<StreamEvent> {
        this.validateRequest(request);
        const fetchImplementation = this.#options.fetch ?? globalThis.fetch;
        const url = `${this.#options.base_url.replace(/\/$/, "")}/chat/completions`;
        let response: Response;
        try {
            response = await fetchImplementation(url, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${this.#options.api_key}`,
                    "content-type": "application/json",
                    accept: "text/event-stream",
                    ...this.#options.default_headers,
                },
                body: JSON.stringify(toOpenAIChatRequest(request)),
                signal: options.signal,
            });
        } catch (error) {
            throw normalizeProviderError(error, this.name);
        }

        if (!response.ok) {
            throw errorFromResponse(response, await responseBody(response), this.name);
        }
        if (response.body === null) {
            throw new LLMError("protocol", `${this.name} returned an empty streaming body`);
        }

        const requestId =
            response.headers.get("x-request-id") ??
            response.headers.get("openai-request-id") ??
            undefined;
        const organizationId = response.headers.get("openai-organization") ?? undefined;
        const calls = new Map<number, ToolCallState>();
        let model = request.model;
        let responseId: string | undefined;
        let usage: Usage | undefined;
        let reason: FinishReason = "stop";
        let rawFinishReason: string | undefined;
        let receivedPayload = false;
        let receivedDone = false;

        const emitReadyCall = function* (state: ToolCallState): Iterable<StreamEvent> {
            if (!state.emitted && state.id !== undefined && state.name !== "") {
                state.emitted = true;
                yield { type: "tool_call.started", call_id: state.id, name: state.name };
                for (const delta of state.pendingArguments.splice(0)) {
                    if (delta !== "") yield { type: "tool_call.delta", call_id: state.id, delta };
                }
            }
        };

        for await (const event of decodeServerSentEvents(response.body)) {
            if (event.data.trim() === "[DONE]") {
                receivedDone = true;
                break;
            }

            let chunk: OpenAIChunk;
            try {
                chunk = JSON.parse(event.data) as OpenAIChunk;
            } catch (error) {
                throw new LLMError("protocol", `Invalid ${this.name} SSE JSON`, { cause: error });
            }
            receivedPayload = true;
            if (chunk.error !== undefined) {
                throw new LLMError("provider", chunk.error.message ?? `${this.name} stream error`, {
                    metadata: {
                        provider: this.name,
                        code: chunk.error.code,
                        request_id: requestId,
                    },
                });
            }
            if (chunk.id !== undefined) responseId = chunk.id;
            if (chunk.model !== undefined) model = chunk.model;
            if (chunk.usage !== undefined) {
                usage = parseUsage(chunk.usage);
                yield { type: "usage", usage };
            }

            for (const choice of chunk.choices ?? []) {
                const delta = choice.delta;
                if (
                    typeof delta?.reasoning_content === "string" &&
                    delta.reasoning_content !== ""
                ) {
                    yield { type: "reasoning.delta", delta: delta.reasoning_content };
                } else if (typeof delta?.reasoning === "string" && delta.reasoning !== "") {
                    yield { type: "reasoning.delta", delta: delta.reasoning };
                }
                if (typeof delta?.content === "string" && delta.content !== "") {
                    yield { type: "text.delta", delta: delta.content };
                }
                for (const toolDelta of delta?.tool_calls ?? []) {
                    const index = toolDelta.index ?? 0;
                    const state = calls.get(index) ?? {
                        name: "",
                        pendingArguments: [],
                        emitted: false,
                    };
                    if (toolDelta.id !== undefined) state.id = toolDelta.id;
                    if (toolDelta.function?.name !== undefined)
                        state.name += toolDelta.function.name;
                    const argumentDelta = toolDelta.function?.arguments;
                    const wasEmitted = state.emitted;
                    if (argumentDelta !== undefined && !wasEmitted) {
                        state.pendingArguments.push(argumentDelta);
                    }
                    calls.set(index, state);
                    if (argumentDelta !== undefined) {
                        yield* emitReadyCall(state);
                    }
                    if (argumentDelta !== undefined && argumentDelta !== "" && wasEmitted) {
                        yield {
                            type: "tool_call.delta",
                            call_id: state.id as string,
                            delta: argumentDelta,
                        };
                    }
                }
                if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
                    rawFinishReason = choice.finish_reason;
                    reason = finishReason(choice.finish_reason);
                }
            }
        }

        for (const state of calls.values()) {
            yield* emitReadyCall(state);
            if (!state.emitted) {
                throw new LLMError("protocol", `${this.name} ended with an incomplete tool call`);
            }
        }
        if (!receivedDone && rawFinishReason === undefined) {
            throw new LLMError(
                "protocol",
                receivedPayload
                    ? `${this.name} stream ended before a finish reason or [DONE] marker`
                    : `${this.name} stream contained no data`,
            );
        }

        yield {
            type: "done",
            response: {
                model,
                finish_reason: reason,
                ...(reason === "error" && rawFinishReason !== undefined
                    ? { finish_error: `Unknown finish reason: ${rawFinishReason}` }
                    : {}),
                ...(usage === undefined ? {} : { usage }),
                tool_references: [],
                request_id: requestId ?? responseId,
                organization_id: organizationId,
            },
        };
    }
}

export interface OpenAIProviderOptions {
    api_key: string;
    base_url?: string;
    fetch?: typeof fetch;
}

export function createOpenAIProvider(options: OpenAIProviderOptions): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider({
        provider_name: "openai",
        base_url: options.base_url ?? "https://api.openai.com/v1",
        api_key: options.api_key,
        fetch: options.fetch,
    });
}

export interface OpenRouterProviderOptions extends OpenAIProviderOptions {
    site_url?: string;
    app_name?: string;
}

export function createOpenRouterProvider(
    options: OpenRouterProviderOptions,
): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider({
        provider_name: "openrouter",
        base_url: options.base_url ?? "https://openrouter.ai/api/v1",
        api_key: options.api_key,
        fetch: options.fetch,
        default_headers: {
            ...(options.site_url === undefined ? {} : { "HTTP-Referer": options.site_url }),
            ...(options.app_name === undefined ? {} : { "X-Title": options.app_name }),
        },
    });
}
