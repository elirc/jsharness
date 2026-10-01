import type { ThreadEvent } from "@ctvodejs/exec-events";
import type { JsonValue, ToolCall, ToolDefinition } from "@ctvodejs/llm";

export type ToolResultOutcome =
    | "cancelled"
    | "error"
    | "followup"
    | "invalid_tool"
    | "permission_cancelled"
    | "permission_rejected"
    | "success";

export interface ToolExecutionResult {
    content: string;
    is_error: boolean;
    outcome: ToolResultOutcome;
    metadata?: Record<string, JsonValue>;
}

export interface ToolContext {
    workspace_root: string;
    signal?: AbortSignal;
    emit?: (event: ThreadEvent) => Promise<void> | void;
}

export interface RegisteredTool {
    definition: ToolDefinition & { function: NonNullable<ToolDefinition["function"]> };
    execute(
        arguments_value: Record<string, JsonValue>,
        context: ToolContext,
    ): Promise<ToolExecutionResult>;
}

function errorResult(
    outcome: Exclude<ToolResultOutcome, "success">,
    content: string,
): ToolExecutionResult {
    return { content, is_error: true, outcome };
}

function parseArguments(
    call: ToolCall,
): { ok: true; value: Record<string, JsonValue> } | { ok: false; error: ToolExecutionResult } {
    const encoded = call.function?.arguments;
    if (encoded === undefined) {
        return {
            ok: false,
            error: errorResult("invalid_tool", "Tool call has no function arguments."),
        };
    }
    try {
        const value: unknown = JSON.parse(encoded);
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
            return {
                ok: false,
                error: errorResult("invalid_tool", "Tool arguments must be a JSON object."),
            };
        }
        return { ok: true, value: value as Record<string, JsonValue> };
    } catch (error) {
        return {
            ok: false,
            error: errorResult(
                "invalid_tool",
                `Tool arguments are not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            ),
        };
    }
}

export class ToolRegistry {
    readonly #tools = new Map<string, RegisteredTool>();

    register(tool: RegisteredTool): this {
        const name = tool.definition.function.name;
        if (name.trim() === "") {
            throw new Error("tool name must not be empty");
        }
        if (this.#tools.has(name)) {
            throw new Error(`tool is already registered: ${name}`);
        }
        this.#tools.set(name, tool);
        return this;
    }

    merge(other: ToolRegistry): this {
        for (const name of other.#tools.keys()) {
            if (this.#tools.has(name)) {
                throw new Error(`tool is already registered: ${name}`);
            }
        }
        for (const [name, tool] of other.#tools) {
            this.#tools.set(name, tool);
        }
        return this;
    }

    definitions(): ToolDefinition[] {
        return [...this.#tools.values()].map((tool) => structuredClone(tool.definition));
    }

    async execute(call: ToolCall, context: ToolContext): Promise<ToolExecutionResult> {
        if (context.signal?.aborted) {
            return errorResult("cancelled", "Tool execution was cancelled.");
        }
        const name = call.function?.name;
        if (name === undefined || !this.#tools.has(name)) {
            return errorResult("invalid_tool", `Unknown tool: ${name ?? call.type}`);
        }
        const arguments_value = parseArguments(call);
        if (!arguments_value.ok) {
            return arguments_value.error;
        }
        try {
            return (
                (await this.#tools.get(name)?.execute(arguments_value.value, context)) ??
                errorResult("invalid_tool", `Unknown tool: ${name}`)
            );
        } catch (error) {
            if (context.signal?.aborted) {
                return errorResult("cancelled", "Tool execution was cancelled.");
            }
            return errorResult("error", error instanceof Error ? error.message : String(error));
        }
    }
}
