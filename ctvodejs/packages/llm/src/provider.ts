import { LLMError, normalizeProviderError } from "./errors.js";
import { collectStream, type StreamEvent } from "./stream.js";
import type { LLMRequest, LLMResponse, ProviderCapabilities } from "./types.js";

export interface StreamOptions {
    signal?: AbortSignal;
}

export interface LLMProvider {
    readonly name: string;
    capabilities(model: string): ProviderCapabilities;
    validateRequest(request: LLMRequest): void;
    stream(request: LLMRequest, options?: StreamOptions): AsyncIterable<StreamEvent>;
}

export async function generate(
    provider: LLMProvider,
    request: LLMRequest,
    options: StreamOptions = {},
): Promise<LLMResponse> {
    try {
        provider.validateRequest(request);
        return await collectStream(provider.stream(request, options));
    } catch (error) {
        throw normalizeProviderError(error, provider.name);
    }
}

export function validateBasicRequest(request: LLMRequest): void {
    if (request.model.trim() === "") {
        throw new LLMError("invalid_request", "model must not be empty");
    }
    if (request.messages.length === 0) {
        throw new LLMError("invalid_request", "messages must not be empty");
    }
    if (
        request.max_tokens !== undefined &&
        (!Number.isInteger(request.max_tokens) || request.max_tokens <= 0)
    ) {
        throw new LLMError("invalid_request", "max_tokens must be a positive integer");
    }
    if (
        request.temperature !== undefined &&
        (!Number.isFinite(request.temperature) ||
            request.temperature < 0 ||
            request.temperature > 2)
    ) {
        throw new LLMError("invalid_request", "temperature must be between 0 and 2");
    }
}
