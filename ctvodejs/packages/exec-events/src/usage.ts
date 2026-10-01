import { z } from "zod";

import { counterSchema } from "./shared.js";

/** Token usage as represented on the VTCode event wire. */
export const usageSchema = z.object({
    input_tokens: counterSchema,
    cached_input_tokens: counterSchema,
    cache_creation_tokens: counterSchema,
    output_tokens: counterSchema,
});

export type Usage = z.infer<typeof usageSchema>;

export const tokenBreakdownSchema = z.object({
    system_prompt_tokens: counterSchema,
    tool_schema_tokens: counterSchema,
    instruction_file_tokens: counterSchema,
    message_history_tokens: counterSchema,
    cache_read_tokens: counterSchema,
    cache_write_tokens: counterSchema,
    cache_miss_tokens: counterSchema,
    subagent_bootstrap_tokens: counterSchema.optional(),
});

export type TokenBreakdown = z.infer<typeof tokenBreakdownSchema>;

/** Input tokens billed at the full input rate, using Rust-style saturation. */
export function uncachedInputTokens(usage: Usage): number {
    return Math.max(
        0,
        usage.input_tokens - usage.cached_input_tokens - usage.cache_creation_tokens,
    );
}

/** Cache hit rate from 0 to 1, or undefined when there was no input. */
export function cacheHitRate(usage: Usage): number | undefined {
    if (usage.input_tokens === 0) {
        return undefined;
    }

    return usage.cached_input_tokens / usage.input_tokens;
}

/** Human-readable prompt cache efficiency matching VTCode's wording. */
export function cacheSummary(usage: Usage): string {
    if (usage.input_tokens === 0) {
        return "No input tokens recorded.";
    }

    const uncached = uncachedInputTokens(usage);
    const rate = ((usage.cached_input_tokens / usage.input_tokens) * 100).toFixed(1);
    return `Cache: ${usage.cached_input_tokens} cached / ${usage.input_tokens} total input (${rate}% hit rate), ${usage.cache_creation_tokens} cache-creation, ${uncached} uncached`;
}

/** Return a new usage total without mutating either input sample. */
export function addUsage(left: Usage, right: Usage): Usage {
    return {
        input_tokens: Math.min(Number.MAX_SAFE_INTEGER, left.input_tokens + right.input_tokens),
        cached_input_tokens: Math.min(
            Number.MAX_SAFE_INTEGER,
            left.cached_input_tokens + right.cached_input_tokens,
        ),
        cache_creation_tokens: Math.min(
            Number.MAX_SAFE_INTEGER,
            left.cache_creation_tokens + right.cache_creation_tokens,
        ),
        output_tokens: Math.min(Number.MAX_SAFE_INTEGER, left.output_tokens + right.output_tokens),
    };
}
