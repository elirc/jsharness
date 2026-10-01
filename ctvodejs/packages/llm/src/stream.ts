import { LLMError } from "./errors.js";
import type { LLMResponse, ToolCall, Usage } from "./types.js";

export type StreamEvent =
    | { type: "text.delta"; delta: string }
    | { type: "reasoning.delta"; delta: string }
    | {
          type: "tool_call.started";
          call_id: string;
          name?: string;
          namespace?: string;
          call_type?: string;
      }
    | { type: "tool_call.delta"; call_id: string; delta: string }
    | { type: "usage"; usage: Usage }
    | { type: "done"; response: LLMResponse };

interface PartialToolCall {
    call_id: string;
    name?: string;
    namespace?: string;
    call_type: string;
    arguments: string;
}

export class StreamAssembler {
    #text = "";
    #reasoning = "";
    #usage?: Usage;
    #doneResponse?: LLMResponse;
    readonly #toolCalls = new Map<string, PartialToolCall>();

    push(event: StreamEvent): void {
        if (this.#doneResponse !== undefined) {
            throw new LLMError("protocol", `Received ${event.type} after done`, {
                retryable: false,
            });
        }

        switch (event.type) {
            case "text.delta":
                this.#text += event.delta;
                break;
            case "reasoning.delta":
                this.#reasoning += event.delta;
                break;
            case "tool_call.started":
                if (this.#toolCalls.has(event.call_id)) {
                    throw new LLMError("protocol", `Duplicate tool call start: ${event.call_id}`);
                }
                this.#toolCalls.set(event.call_id, {
                    call_id: event.call_id,
                    name: event.name,
                    namespace: event.namespace,
                    call_type: event.call_type ?? "function",
                    arguments: "",
                });
                break;
            case "tool_call.delta": {
                const call = this.#toolCalls.get(event.call_id);
                if (call === undefined) {
                    throw new LLMError(
                        "protocol",
                        `Tool call delta arrived before start: ${event.call_id}`,
                    );
                }
                call.arguments += event.delta;
                break;
            }
            case "usage":
                this.#usage = event.usage;
                break;
            case "done":
                this.#doneResponse = event.response;
                break;
        }
    }

    finish(): LLMResponse {
        if (this.#doneResponse === undefined) {
            throw new LLMError("protocol", "LLM stream ended without a done event");
        }

        const toolCalls =
            this.#doneResponse.tool_calls === undefined
                ? this.#assembleToolCalls()
                : this.#doneResponse.tool_calls;
        return {
            ...this.#doneResponse,
            content: this.#doneResponse.content ?? (this.#text === "" ? undefined : this.#text),
            reasoning:
                this.#doneResponse.reasoning ??
                (this.#reasoning === "" ? undefined : this.#reasoning),
            tool_calls: toolCalls.length === 0 ? undefined : toolCalls,
            usage: this.#doneResponse.usage ?? this.#usage,
        };
    }

    #assembleToolCalls(): ToolCall[] {
        return [...this.#toolCalls.values()].map((call) => {
            if (call.name === undefined || call.name === "") {
                throw new LLMError(
                    "protocol",
                    `Tool call completed without a name: ${call.call_id}`,
                );
            }
            return {
                id: call.call_id,
                type: call.call_type,
                function: {
                    namespace: call.namespace,
                    name: call.name,
                    arguments: call.arguments,
                },
            };
        });
    }
}

export async function collectStream(stream: AsyncIterable<StreamEvent>): Promise<LLMResponse> {
    const assembler = new StreamAssembler();
    for await (const event of stream) {
        assembler.push(event);
    }
    return assembler.finish();
}
