import { cancellationError, type LLMError } from "./errors.js";
import { validateBasicRequest, type LLMProvider, type StreamOptions } from "./provider.js";
import type { StreamEvent } from "./stream.js";
import type { LLMRequest, ProviderCapabilities } from "./types.js";

export interface ScriptedEvent {
    event: StreamEvent;
    delay_ms?: number;
}

export type ScriptStep = ScriptedEvent | { error: LLMError; delay_ms?: number };

async function delay(milliseconds: number, signal: AbortSignal | undefined, provider: string) {
    if (signal?.aborted) {
        throw cancellationError(provider);
    }
    if (milliseconds === 0) {
        return;
    }

    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timeout);
            reject(cancellationError(provider));
        };
        const timeout = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, milliseconds);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
            onAbort();
        }
    });
}

/** Deterministic provider used by contract tests, examples, and future evals. */
export class ScriptedProvider implements LLMProvider {
    readonly name: string;
    readonly #steps: readonly ScriptStep[];

    constructor(steps: readonly ScriptStep[], name = "scripted") {
        this.#steps = steps;
        this.name = name;
    }

    capabilities(model: string): ProviderCapabilities {
        return {
            provider_name: this.name,
            model,
            streaming: true,
            reasoning: true,
            reasoning_effort: true,
            tools: true,
            parallel_tools: true,
            structured_output: true,
            context_caching: false,
            vision: false,
            context_size: 128_000,
        };
    }

    validateRequest(request: LLMRequest): void {
        validateBasicRequest(request);
    }

    async *stream(request: LLMRequest, options: StreamOptions = {}): AsyncIterable<StreamEvent> {
        this.validateRequest(request);
        for (const step of this.#steps) {
            await delay(step.delay_ms ?? 0, options.signal, this.name);
            if ("error" in step) {
                throw step.error;
            }
            if (options.signal?.aborted) {
                throw cancellationError(this.name);
            }
            yield step.event;
        }
    }
}
