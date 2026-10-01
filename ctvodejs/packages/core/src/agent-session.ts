import { randomUUID } from "node:crypto";

import {
    addUsage,
    type ThreadCompletionSubtype,
    type ThreadEvent,
    type Usage as EventUsage,
} from "@ctvodejs/exec-events";
import {
    type LLMProvider,
    type LLMRequest,
    type LLMResponse,
    type Message,
    normalizeProviderError,
    StreamAssembler,
    type StreamEvent,
    type ToolCall,
    type ToolDefinition,
    type Usage as ProviderUsage,
} from "@ctvodejs/llm";
import { type DiscoveredSkill, renderSkillCatalog } from "@ctvodejs/skills";

import type { AgentEventObserver, EventJournal, ObserverErrorHandler } from "./journal.js";
import { StreamingLifecycle } from "./lifecycle.js";

const zero_usage: EventUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
};

export interface AgentSessionOptions {
    thread_id: string;
    session_id: string;
    model: string;
    provider: LLMProvider;
    journal: EventJournal;
    system_prompt?: string;
    available_skills?: readonly DiscoveredSkill[];
    initial_messages?: readonly Message[];
    tool_definitions?: readonly ToolDefinition[];
    observer?: AgentEventObserver;
    on_observer_error?: ObserverErrorHandler;
    id_factory?: () => string;
}

export interface RunTurnOptions {
    signal?: AbortSignal;
}

export interface TurnResult {
    response: LLMResponse;
    pending_tool_calls: readonly ToolCall[];
    turn_number: number;
}

export interface ToolResolution {
    content: string;
    is_error: boolean;
    outcome:
        | "cancelled"
        | "error"
        | "followup"
        | "invalid_tool"
        | "permission_cancelled"
        | "permission_rejected"
        | "success";
}

export type PendingToolResolver = (
    call: ToolCall,
    options: { signal?: AbortSignal; emit: (event: ThreadEvent) => Promise<void> },
) => Promise<ToolResolution>;

export interface ResolvedToolCall {
    call: ToolCall;
    result: ToolResolution;
}

export type ToolLoopOutcome =
    | { type: "final"; result: TurnResult; tool_rounds: number }
    | { type: "tool_error"; results: readonly ResolvedToolCall[]; tool_rounds: number }
    | { type: "max_tool_rounds"; pending_tool_calls: readonly ToolCall[]; tool_rounds: number };

export interface CompleteThreadOptions {
    subtype?: ThreadCompletionSubtype;
    outcome_code?: string;
    result?: string;
    stop_reason?: string;
    durable?: boolean;
}

export class PendingToolCallsError extends Error {
    constructor(readonly tool_calls: readonly ToolCall[]) {
        super("cannot start another model turn while tool calls are pending");
        this.name = "PendingToolCallsError";
    }
}

function providerUsageToEvent(usage: ProviderUsage | undefined): EventUsage {
    if (usage === undefined) {
        return { ...zero_usage };
    }
    return {
        input_tokens: Math.max(0, usage.prompt_tokens),
        cached_input_tokens: Math.max(
            0,
            usage.cached_prompt_tokens ?? usage.cache_read_tokens ?? 0,
        ),
        cache_creation_tokens: Math.max(0, usage.cache_creation_tokens ?? 0),
        output_tokens: Math.max(0, usage.completion_tokens),
    };
}

export class AgentSession {
    readonly #thread_id: string;
    readonly #session_id: string;
    readonly #model: string;
    readonly #provider: LLMProvider;
    readonly #journal: EventJournal;
    readonly #system_prompt?: string;
    readonly #observer?: AgentEventObserver;
    readonly #on_observer_error?: ObserverErrorHandler;
    readonly #id_factory: () => string;
    readonly #messages: Message[];
    readonly #tool_definitions: readonly ToolDefinition[];
    #turn_count: number;
    #total_usage: EventUsage = { ...zero_usage };
    #pending_tool_calls: ToolCall[] = [];
    #pending_tool_item_ids = new Map<string, string>();
    #active = false;
    #completed = false;

    private constructor(options: AgentSessionOptions) {
        this.#thread_id = options.thread_id;
        this.#session_id = options.session_id;
        this.#model = options.model;
        this.#provider = options.provider;
        this.#journal = options.journal;
        const skillCatalog = renderSkillCatalog(options.available_skills ?? []);
        const systemParts = [options.system_prompt, skillCatalog].filter(
            (part): part is string => part !== undefined && part.trim() !== "",
        );
        this.#system_prompt = systemParts.length === 0 ? undefined : systemParts.join("\n\n");
        this.#observer = options.observer;
        this.#on_observer_error = options.on_observer_error;
        this.#id_factory = options.id_factory ?? randomUUID;
        this.#messages = [...(options.initial_messages ?? [])];
        this.#tool_definitions = [...(options.tool_definitions ?? [])];
        this.#turn_count = options.journal.manifest().turn_count;
    }

    static async create(options: AgentSessionOptions): Promise<AgentSession> {
        const session = new AgentSession(options);
        if (options.journal.manifest().event_count === 0) {
            await session.#emit({ type: "thread.started", thread_id: options.thread_id });
        }
        return session;
    }

    messages(): readonly Message[] {
        return structuredClone(this.#messages);
    }

    pendingToolCalls(): readonly ToolCall[] {
        return structuredClone(this.#pending_tool_calls);
    }

    totalUsage(): EventUsage {
        return { ...this.#total_usage };
    }

    async runTurn(user_input: string, options: RunTurnOptions = {}): Promise<TurnResult> {
        if (user_input.trim() === "") {
            throw new RangeError("user input must not be empty");
        }
        return await this.#runModelTurn(user_input, options);
    }

    async continueAfterTools(options: RunTurnOptions = {}): Promise<TurnResult> {
        if (this.#messages.at(-1)?.role !== "tool") {
            throw new Error("tool results must be appended before model continuation");
        }
        return await this.#runModelTurn(undefined, options);
    }

    async resolvePendingToolCalls(
        resolver: PendingToolResolver,
        options: RunTurnOptions = {},
    ): Promise<ResolvedToolCall[]> {
        if (this.#active) {
            throw new Error("cannot resolve tools while an agent turn is active");
        }
        if (this.#pending_tool_calls.length === 0) {
            throw new Error("there are no pending tool calls");
        }
        const resolved: ResolvedToolCall[] = [];
        for (const call of this.#pending_tool_calls) {
            const proposal_item_id = this.#pending_tool_item_ids.get(call.id) ?? call.id;
            const output_item_id = `${proposal_item_id}:output`;
            await this.#emit({
                type: "item.started",
                item: {
                    id: output_item_id,
                    type: "tool_output",
                    call_id: proposal_item_id,
                    tool_call_id: call.id,
                    output: "",
                    status: "in_progress",
                },
            });
            let result: ToolResolution;
            try {
                result = await resolver(call, {
                    signal: options.signal,
                    emit: async (event) => await this.#emit(event),
                });
            } catch (error) {
                result = {
                    content: error instanceof Error ? error.message : String(error),
                    is_error: true,
                    outcome: options.signal?.aborted ? "cancelled" : "error",
                };
            }
            await this.#emit({
                type: "item.completed",
                item: {
                    id: output_item_id,
                    type: "tool_output",
                    call_id: proposal_item_id,
                    tool_call_id: call.id,
                    output: result.content,
                    status: result.is_error ? "failed" : "completed",
                },
            });
            this.#messages.push({
                role: "tool",
                content: result.content,
                tool_call_id: call.id,
                origin_tool: call.function?.name ?? call.type,
                metadata: { outcome: result.outcome, is_error: result.is_error },
            });
            resolved.push({ call: structuredClone(call), result });
            if (result.is_error) {
                break;
            }
        }
        this.#pending_tool_calls = [];
        this.#pending_tool_item_ids.clear();
        await this.#journal.flush();
        return resolved;
    }

    async runWithTools(
        user_input: string,
        resolver: PendingToolResolver,
        options: RunTurnOptions & { max_tool_rounds?: number } = {},
    ): Promise<ToolLoopOutcome> {
        const max_tool_rounds = options.max_tool_rounds ?? 4;
        if (!Number.isSafeInteger(max_tool_rounds) || max_tool_rounds < 0) {
            throw new RangeError("max_tool_rounds must be a non-negative safe integer");
        }
        let result = await this.runTurn(user_input, options);
        let tool_rounds = 0;
        while (result.pending_tool_calls.length > 0) {
            if (tool_rounds >= max_tool_rounds) {
                return {
                    type: "max_tool_rounds",
                    pending_tool_calls: result.pending_tool_calls,
                    tool_rounds,
                };
            }
            const resolutions = await this.resolvePendingToolCalls(resolver, options);
            tool_rounds += 1;
            if (resolutions.some((resolution) => resolution.result.is_error)) {
                return { type: "tool_error", results: resolutions, tool_rounds };
            }
            result = await this.continueAfterTools(options);
        }
        return { type: "final", result, tool_rounds };
    }

    async #runModelTurn(
        user_input: string | undefined,
        options: RunTurnOptions,
    ): Promise<TurnResult> {
        if (this.#completed) {
            throw new Error("agent session is completed");
        }
        if (this.#active) {
            throw new Error("an agent turn is already active");
        }
        if (this.#pending_tool_calls.length > 0) {
            throw new PendingToolCallsError(this.pendingToolCalls());
        }
        this.#active = true;
        if (user_input !== undefined) {
            this.#messages.push({ role: "user", content: user_input });
        }
        const lifecycle = new StreamingLifecycle(this.#id_factory);
        const assembler = new StreamAssembler();
        let stream_usage: ProviderUsage | undefined;
        try {
            await this.#emit({ type: "turn.started" });
        } catch (error) {
            if (user_input !== undefined) {
                this.#messages.pop();
            }
            this.#active = false;
            throw error;
        }

        const request: LLMRequest = {
            model: this.#model,
            messages: this.#messages,
            ...(this.#tool_definitions.length === 0 ? {} : { tools: this.#tool_definitions }),
            ...(this.#system_prompt === undefined ? {} : { system_prompt: this.#system_prompt }),
        };

        try {
            this.#provider.validateRequest(request);
            for await (const event of this.#provider.stream(request, { signal: options.signal })) {
                assembler.push(event);
                if (event.type === "usage") {
                    stream_usage = event.usage;
                }
                await this.#emitMany(this.#lifecycleEvents(lifecycle, event));
            }
            const response = assembler.finish();
            await this.#emitMany(lifecycle.complete(response));
            this.#pending_tool_item_ids = lifecycle.takeCompletedToolItemIds();
            const usage = providerUsageToEvent(response.usage ?? stream_usage);
            this.#total_usage = addUsage(this.#total_usage, usage);
            this.#turn_count += 1;
            this.#pending_tool_calls = [...(response.tool_calls ?? [])];
            this.#messages.push({
                role: "assistant",
                content: response.content ?? "",
                ...(response.reasoning === undefined ? {} : { reasoning: response.reasoning }),
                ...(response.reasoning_details === undefined
                    ? {}
                    : { reasoning_details: response.reasoning_details }),
                ...(response.tool_calls === undefined ? {} : { tool_calls: response.tool_calls }),
                phase: response.tool_calls === undefined ? "final_answer" : "commentary",
            });
            await this.#emit({ type: "turn.completed", usage });
            await this.#journal.flush();
            return {
                response,
                pending_tool_calls: this.pendingToolCalls(),
                turn_number: this.#turn_count,
            };
        } catch (error) {
            const normalized = normalizeProviderError(error, this.#provider.name);
            await this.#emitMany(lifecycle.abort());
            this.#turn_count += 1;
            if (stream_usage !== undefined) {
                this.#total_usage = addUsage(this.#total_usage, providerUsageToEvent(stream_usage));
            }
            await this.#emit({
                type: "turn.failed",
                message: normalized.message,
                ...(stream_usage === undefined
                    ? {}
                    : { usage: providerUsageToEvent(stream_usage) }),
            });
            await this.#journal.flush();
            throw normalized;
        } finally {
            this.#active = false;
        }
    }

    async complete(options: CompleteThreadOptions = {}): Promise<void> {
        if (this.#active) {
            throw new Error("cannot complete an active agent turn");
        }
        if (this.#completed) {
            return;
        }
        this.#completed = true;
        const subtype = options.subtype ?? "success";
        await this.#emit({
            type: "thread.completed",
            thread_id: this.#thread_id,
            session_id: this.#session_id,
            subtype,
            outcome_code: options.outcome_code ?? (subtype === "success" ? "completed" : subtype),
            ...(options.result === undefined ? {} : { result: options.result }),
            ...(options.stop_reason === undefined ? {} : { stop_reason: options.stop_reason }),
            usage: this.#total_usage,
            num_turns: this.#turn_count,
        });
        await this.#journal.flush({ durable: options.durable });
    }

    #lifecycleEvents(lifecycle: StreamingLifecycle, event: StreamEvent): ThreadEvent[] {
        switch (event.type) {
            case "text.delta":
                return lifecycle.assistantDelta(event.delta);
            case "reasoning.delta":
                return lifecycle.reasoningDelta(event.delta);
            case "tool_call.started":
                return lifecycle.toolStarted(event.call_id, event.name);
            case "tool_call.delta":
                return lifecycle.toolDelta(event.call_id, event.delta);
            case "usage":
            case "done":
                return [];
        }
    }

    async #emitMany(events: readonly ThreadEvent[]): Promise<void> {
        for (const event of events) {
            await this.#emit(event);
        }
    }

    async #emit(event: ThreadEvent): Promise<void> {
        await this.#journal.append(event);
        if (this.#observer === undefined) {
            return;
        }
        try {
            await this.#observer(event);
        } catch (error) {
            this.#on_observer_error?.(error, event);
        }
    }
}
