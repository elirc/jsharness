import type { JsonValue, LLMResponse, ToolCall } from "@ctvodejs/llm";
import type { ThreadEvent, ToolCallStatus } from "@ctvodejs/exec-events";

interface TextState {
    id: string;
    text: string;
    started: boolean;
}

interface ToolState {
    id: string;
    call_id: string;
    name: string;
    arguments: string;
    started: boolean;
}

function parseToolArguments(arguments_text: string): JsonValue | undefined {
    if (arguments_text === "") {
        return undefined;
    }
    try {
        return JSON.parse(arguments_text) as JsonValue;
    } catch {
        return arguments_text;
    }
}

function toolName(call: ToolCall): string {
    return call.function?.name ?? call.type;
}

export class StreamingLifecycle {
    readonly #assistant: TextState;
    readonly #reasoning: TextState;
    readonly #tools = new Map<string, ToolState>();
    readonly #completed_tool_item_ids = new Map<string, string>();
    readonly #id_factory: () => string;

    constructor(id_factory: () => string) {
        this.#id_factory = id_factory;
        this.#assistant = { id: id_factory(), text: "", started: false };
        this.#reasoning = { id: id_factory(), text: "", started: false };
    }

    assistantDelta(delta: string): ThreadEvent[] {
        return this.#textDelta(this.#assistant, "agent_message", delta);
    }

    reasoningDelta(delta: string): ThreadEvent[] {
        return this.#textDelta(this.#reasoning, "reasoning", delta);
    }

    toolStarted(call_id: string, name = ""): ThreadEvent[] {
        const state = this.#tools.get(call_id) ?? {
            id: this.#id_factory(),
            call_id,
            name,
            arguments: "",
            started: false,
        };
        this.#tools.set(call_id, state);
        if (state.name === "") {
            state.name = name;
        }
        if (state.started) {
            return [];
        }
        state.started = true;
        return [this.#toolEvent("item.started", state, "in_progress")];
    }

    toolDelta(call_id: string, delta: string): ThreadEvent[] {
        const started = this.toolStarted(call_id);
        const state = this.#tools.get(call_id);
        if (state === undefined || delta === "") {
            return started;
        }
        state.arguments += delta;
        return [...started, this.#toolEvent("item.updated", state, "in_progress")];
    }

    complete(response: LLMResponse): ThreadEvent[] {
        const events = [
            ...this.#finishText(this.#assistant, "agent_message", response.content),
            ...this.#finishText(this.#reasoning, "reasoning", response.reasoning),
        ];

        for (const call of response.tool_calls ?? []) {
            events.push(...this.toolStarted(call.id, toolName(call)));
            const state = this.#tools.get(call.id);
            if (state === undefined) {
                continue;
            }
            state.name = toolName(call);
            state.arguments = call.function?.arguments ?? state.arguments;
        }
        for (const state of this.#tools.values()) {
            events.push(this.#toolEvent("item.completed", state, "completed"));
            this.#completed_tool_item_ids.set(state.call_id, state.id);
        }
        this.#tools.clear();
        return events;
    }

    takeCompletedToolItemIds(): Map<string, string> {
        const item_ids = new Map(this.#completed_tool_item_ids);
        this.#completed_tool_item_ids.clear();
        return item_ids;
    }

    abort(): ThreadEvent[] {
        const events = [
            ...this.#finishText(this.#assistant, "agent_message"),
            ...this.#finishText(this.#reasoning, "reasoning"),
        ];
        for (const state of this.#tools.values()) {
            events.push(this.#toolEvent("item.completed", state, "failed", "error"));
        }
        this.#tools.clear();
        return events;
    }

    #textDelta(
        state: TextState,
        type: "agent_message" | "reasoning",
        delta: string,
    ): ThreadEvent[] {
        if (delta === "") {
            return [];
        }
        state.text += delta;
        if (state.text.trim() === "") {
            return [];
        }
        const event_type = state.started ? "item.updated" : "item.started";
        state.started = true;
        return [
            {
                type: event_type,
                item: { id: state.id, type, text: state.text },
            },
        ];
    }

    #finishText(
        state: TextState,
        type: "agent_message" | "reasoning",
        final_text?: string,
    ): ThreadEvent[] {
        const events: ThreadEvent[] = [];
        if (final_text !== undefined && final_text.trim() !== "" && final_text !== state.text) {
            state.text = final_text;
            if (state.started) {
                events.push({
                    type: "item.updated",
                    item: { id: state.id, type, text: state.text },
                });
            }
        }
        if (state.text.trim() === "") {
            return events;
        }
        events.push({
            type: "item.completed",
            item: { id: state.id, type, text: state.text },
        });
        state.started = false;
        return events;
    }

    #toolEvent(
        type: "item.started" | "item.updated" | "item.completed",
        state: ToolState,
        status: ToolCallStatus,
        outcome?: "error",
    ): ThreadEvent {
        const arguments_value = parseToolArguments(state.arguments);
        return {
            type,
            item: {
                id: state.id,
                type: "tool_invocation",
                tool_name: state.name,
                ...(arguments_value === undefined ? {} : { arguments: arguments_value }),
                tool_call_id: state.call_id,
                status,
                ...(outcome === undefined ? {} : { outcome }),
            },
        };
    }
}
