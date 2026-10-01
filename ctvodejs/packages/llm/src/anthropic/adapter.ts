import { cancellationError, LLMError, normalizeProviderError } from "../errors.js";
import { validateBasicRequest, type LLMProvider, type StreamOptions } from "../provider.js";
import type { StreamEvent } from "../stream.js";
import type { JsonValue, LLMRequest, ProviderCapabilities } from "../types.js";
import { translateAnthropicStream } from "./stream.js";
import { toAnthropicMessagesRequest } from "./wire.js";

const defaultApiVersion = "2023-06-01";

export interface AnthropicProviderOptions {
    api_key: string;
    base_url?: string;
    api_version?: string;
    default_max_tokens?: number;
    fetch?: typeof fetch;
    context_size?: number;
}

function redactSecret(message: string, secret: string): string {
    return secret === "" ? message : message.replaceAll(secret, "[REDACTED]");
}

function errorFromResponse(response: Response, body: unknown, apiKey: string): LLMError {
    const record =
        typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const nested =
        typeof record.error === "object" && record.error !== null
            ? (record.error as Record<string, unknown>)
            : record;
    const message = redactSecret(
        typeof nested.message === "string" ? nested.message : response.statusText,
        apiKey,
    );
    const code = typeof nested.type === "string" ? nested.type : undefined;
    const metadata = {
        provider: "anthropic",
        status: response.status,
        code,
        request_id: response.headers.get("request-id") ?? undefined,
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

export class AnthropicProvider implements LLMProvider {
    readonly name = "anthropic";
    readonly #options: AnthropicProviderOptions;

    constructor(options: AnthropicProviderOptions) {
        this.#options = options;
    }

    capabilities(model: string): ProviderCapabilities {
        return {
            provider_name: this.name,
            model,
            streaming: true,
            reasoning: true,
            reasoning_effort: false,
            tools: true,
            parallel_tools: true,
            structured_output: false,
            context_caching: true,
            vision: true,
            context_size: this.#options.context_size ?? 200_000,
        };
    }

    validateRequest(request: LLMRequest): void {
        validateBasicRequest(request);
        if (this.#options.api_key.trim() === "") {
            throw new LLMError("authentication", "Anthropic API key is not configured", {
                metadata: { provider: this.name },
            });
        }
        if (
            this.#options.default_max_tokens !== undefined &&
            (!Number.isInteger(this.#options.default_max_tokens) ||
                this.#options.default_max_tokens <= 0)
        ) {
            throw new LLMError("invalid_request", "default_max_tokens must be a positive integer");
        }
        if (request.temperature !== undefined && request.temperature > 1) {
            throw new LLMError("invalid_request", "Anthropic temperature must be between 0 and 1");
        }
        if (
            request.thinking_budget !== undefined &&
            (!Number.isInteger(request.thinking_budget) || request.thinking_budget <= 0)
        ) {
            throw new LLMError("invalid_request", "thinking_budget must be a positive integer");
        }
        toAnthropicMessagesRequest(request, this.#options.default_max_tokens);
    }

    async *stream(request: LLMRequest, options: StreamOptions = {}): AsyncIterable<StreamEvent> {
        this.validateRequest(request);
        if (options.signal?.aborted === true) throw cancellationError(this.name);
        const fetchImplementation = this.#options.fetch ?? globalThis.fetch;
        const url = `${(this.#options.base_url ?? "https://api.anthropic.com/v1").replace(/\/$/, "")}/messages`;
        let response: Response;
        try {
            response = await fetchImplementation(url, {
                method: "POST",
                headers: {
                    "x-api-key": this.#options.api_key,
                    "anthropic-version": this.#options.api_version ?? defaultApiVersion,
                    "content-type": "application/json",
                    accept: "text/event-stream",
                },
                body: JSON.stringify(
                    toAnthropicMessagesRequest(request, this.#options.default_max_tokens),
                ),
                signal: options.signal,
            });
        } catch (error) {
            throw normalizeProviderError(error, this.name);
        }

        if (!response.ok) {
            throw errorFromResponse(response, await responseBody(response), this.#options.api_key);
        }
        if (response.body === null) {
            throw new LLMError("protocol", "Anthropic returned an empty streaming body");
        }

        try {
            for await (const event of translateAnthropicStream({
                body: response.body,
                model: request.model,
                provider: this.name,
                request_id: response.headers.get("request-id") ?? undefined,
                signal: options.signal,
                redact: (message) => redactSecret(message, this.#options.api_key),
            })) {
                yield event;
            }
        } catch (error) {
            throw normalizeProviderError(error, this.name);
        }
    }
}

export function createAnthropicProvider(options: AnthropicProviderOptions): AnthropicProvider {
    return new AnthropicProvider(options);
}
