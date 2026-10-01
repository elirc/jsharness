export type LLMErrorKind =
    | "authentication"
    | "rate_limit"
    | "invalid_request"
    | "network"
    | "provider"
    | "protocol"
    | "cancelled";

export interface LLMErrorMetadata {
    provider?: string;
    status?: number;
    code?: string;
    request_id?: string;
    organization_id?: string;
    retry_after?: string;
}

export interface LLMErrorOptions {
    retryable?: boolean;
    metadata?: LLMErrorMetadata;
    cause?: unknown;
}

export class LLMError extends Error {
    readonly retryable: boolean;
    readonly metadata?: LLMErrorMetadata;

    constructor(
        readonly kind: LLMErrorKind,
        message: string,
        options: LLMErrorOptions = {},
    ) {
        super(message, { cause: options.cause });
        this.name = "LLMError";
        this.retryable = options.retryable ?? false;
        this.metadata = options.metadata;
    }
}

function looksLikeAbort(error: unknown): boolean {
    return (
        (error instanceof DOMException && error.name === "AbortError") ||
        (error instanceof Error && error.name === "AbortError")
    );
}

export function normalizeProviderError(error: unknown, provider: string): LLMError {
    if (error instanceof LLMError) {
        return error;
    }
    if (looksLikeAbort(error)) {
        return new LLMError("cancelled", "LLM request was cancelled", {
            metadata: { provider },
            cause: error,
        });
    }
    if (error instanceof TypeError) {
        return new LLMError("network", error.message, {
            retryable: true,
            metadata: { provider },
            cause: error,
        });
    }
    return new LLMError("provider", error instanceof Error ? error.message : String(error), {
        metadata: { provider },
        cause: error,
    });
}

export function cancellationError(provider: string): LLMError {
    return new LLMError("cancelled", "LLM request was cancelled", {
        metadata: { provider },
    });
}
