import type { JsonValue } from "@ctvodejs/llm";

import type { JsonObject, JsonRpcId, JsonRpcNotification, JsonRpcRequest } from "./protocol.js";
import type { McpTransport, McpTransportOptions } from "./transport.js";

export type McpTranscriptStep =
    | {
          type: "request";
          method: string;
          params?: JsonObject;
          result?: JsonValue;
          error?: { code: number; message: string; data?: JsonValue };
          response_id?: JsonRpcId;
      }
    | { type: "notification"; method: string; params?: JsonObject };

function equal(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

/** Deterministic offline transport that verifies the exact client transcript. */
export class TranscriptMcpTransport implements McpTransport {
    readonly #steps: McpTranscriptStep[];
    readonly messages: (JsonRpcNotification | JsonRpcRequest)[] = [];
    #closed = false;

    constructor(steps: readonly McpTranscriptStep[]) {
        this.#steps = structuredClone([...steps]);
    }

    async request(message: JsonRpcRequest, options: McpTransportOptions = {}): Promise<unknown> {
        this.#assertOpen(options.signal);
        const step = this.#steps.shift();
        if (step?.type !== "request" || step.method !== message.method) {
            throw new Error(`Expected ${step?.type ?? "end of transcript"}, got ${message.method}`);
        }
        if (step.params !== undefined && !equal(step.params, message.params)) {
            throw new Error(`Unexpected params for ${message.method}`);
        }
        this.messages.push(structuredClone(message));
        if (step.error !== undefined) {
            return {
                jsonrpc: "2.0",
                id: step.response_id ?? message.id,
                error: structuredClone(step.error),
            };
        }
        return {
            jsonrpc: "2.0",
            id: step.response_id ?? message.id,
            result: structuredClone(step.result ?? null),
        };
    }

    async notify(message: JsonRpcNotification, options: McpTransportOptions = {}): Promise<void> {
        this.#assertOpen(options.signal);
        const step = this.#steps.shift();
        if (step?.type !== "notification" || step.method !== message.method) {
            throw new Error(`Expected ${step?.type ?? "end of transcript"}, got ${message.method}`);
        }
        if (step.params !== undefined && !equal(step.params, message.params)) {
            throw new Error(`Unexpected params for ${message.method}`);
        }
        this.messages.push(structuredClone(message));
    }

    async close(): Promise<void> {
        this.#closed = true;
    }

    assertComplete(): void {
        if (this.#steps.length !== 0) {
            throw new Error(`MCP transcript has ${this.#steps.length} unconsumed step(s)`);
        }
    }

    #assertOpen(signal?: AbortSignal): void {
        if (this.#closed) throw new Error("MCP transcript transport is closed");
        if (signal?.aborted) throw new DOMException("MCP transport cancelled", "AbortError");
    }
}
