import { describe, expect, it } from "vitest";

import {
    addUsage,
    cacheHitRate,
    cacheSummary,
    isSuccessfulCompletion,
    isTerminalToolOutcome,
    parseThreadEvent,
    parseVersionedThreadEvent,
    serializeThreadEvent,
    toolOutcomeFromStatus,
    uncachedInputTokens,
    wrapThreadEvent,
    type Usage,
} from "./index.js";

const usage: Usage = {
    input_tokens: 100,
    cached_input_tokens: 40,
    cache_creation_tokens: 10,
    output_tokens: 20,
};

describe("parseThreadEvent", () => {
    it("parses a known lifecycle event", () => {
        expect(parseThreadEvent({ type: "thread.started", thread_id: "thread-1" })).toEqual({
            type: "thread.started",
            thread_id: "thread-1",
        });
    });

    it("rejects malformed known events", () => {
        expect(() => parseThreadEvent({ type: "thread.started" })).toThrow();
    });

    it("round-trips an unknown event for forward compatibility", () => {
        const wireEvent = { type: "thread.paused", reason: "operator" };
        const event = parseThreadEvent(wireEvent);

        expect(event).toEqual({
            type: "unknown",
            original_type: "thread.paused",
            payload: { reason: "operator" },
        });
        expect(serializeThreadEvent(event)).toEqual(wireEvent);
    });

    it("rejects counters that JavaScript cannot represent exactly", () => {
        expect(() =>
            parseThreadEvent({
                type: "turn.completed",
                usage: { ...usage, input_tokens: Number.MAX_SAFE_INTEGER + 1 },
            }),
        ).toThrow();
    });

    it("matches Rust String semantics by accepting empty strings", () => {
        expect(parseThreadEvent({ type: "thread.started", thread_id: "" })).toEqual({
            type: "thread.started",
            thread_id: "",
        });
    });
});

describe("versioned events", () => {
    it("wraps and parses the authoritative schema version", () => {
        const versioned = wrapThreadEvent({ type: "thread.started", thread_id: "thread-1" });

        expect(versioned.schema_version).toBe("0.8.0");
        expect(parseVersionedThreadEvent(versioned)).toEqual(versioned);
    });
});

describe("event outcome helpers", () => {
    it("classifies completion and tool outcomes", () => {
        expect(isSuccessfulCompletion("success")).toBe(true);
        expect(isSuccessfulCompletion("cancelled")).toBe(false);
        expect(isTerminalToolOutcome("followup")).toBe(false);
        expect(isTerminalToolOutcome("permission_rejected")).toBe(true);
        expect(toolOutcomeFromStatus("completed")).toBe("success");
        expect(toolOutcomeFromStatus("failed")).toBe("error");
        expect(() => toolOutcomeFromStatus("in_progress")).toThrow(
            "in_progress status passed to completion event",
        );
    });
});

describe("usage helpers", () => {
    it("matches the Rust cache calculations", () => {
        expect(uncachedInputTokens(usage)).toBe(50);
        expect(cacheHitRate(usage)).toBe(0.4);
        expect(cacheSummary(usage)).toBe(
            "Cache: 40 cached / 100 total input (40.0% hit rate), 10 cache-creation, 50 uncached",
        );
        expect(cacheHitRate({ ...usage, input_tokens: 0 })).toBeUndefined();
    });

    it("saturates uncached tokens at zero", () => {
        expect(uncachedInputTokens({ ...usage, input_tokens: 10 })).toBe(0);
    });

    it("adds usage samples without mutation", () => {
        expect(addUsage(usage, usage)).toEqual({
            input_tokens: 200,
            cached_input_tokens: 80,
            cache_creation_tokens: 20,
            output_tokens: 40,
        });
        expect(usage.input_tokens).toBe(100);
    });
});
