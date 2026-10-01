import type { CommandExecutor, CommandInvocation, CommandOutput } from "@ctvodejs/exec";
import type { PermissionDecision, ThreadEvent } from "@ctvodejs/exec-events";
import type { JsonValue } from "@ctvodejs/llm";
import type { CommandPolicy, PolicyDecision, RiskCategory } from "@ctvodejs/safety";

import type { RegisteredTool, ToolContext, ToolExecutionResult } from "./registry.js";

const default_timeout_ms = 30_000;
const hard_max_timeout_ms = 10 * 60_000;
const default_max_output_bytes = 1024 * 1024;
const hard_max_output_bytes = 1024 * 1024;
const command_argument_names = new Set([
    "args",
    "cwd",
    "max_output_bytes",
    "program",
    "timeout_ms",
]);
const permission_decisions = new Set<PermissionDecision>([
    "allow",
    "cancelled",
    "deny",
    "followup",
]);

export interface CommandApprovalRequest {
    tool_name: "execute_command";
    reason: string;
    risk: RiskCategory;
    invocation: CommandInvocation;
}

export type CommandApprovalResolver = (
    request: CommandApprovalRequest,
    options: { signal?: AbortSignal },
) => Promise<PermissionDecision>;

export interface CommandToolDependencies {
    executor: CommandExecutor;
    policy: CommandPolicy;
    request_approval: CommandApprovalResolver;
    before_execute?: (
        invocation: CommandInvocation,
        options: { signal?: AbortSignal },
    ) => Promise<void>;
    now?: () => number;
}

function stringArgument(args: Record<string, JsonValue>, name: string, fallback?: string): string {
    const value = args[name] ?? fallback;
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${name} must be a non-empty string`);
    }
    return value;
}

function stringArrayArgument(args: Record<string, JsonValue>, name: string): string[] {
    const value = args[name] ?? [];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new TypeError(`${name} must be an array of strings`);
    }
    return [...value] as string[];
}

function limitedInteger(
    args: Record<string, JsonValue>,
    name: string,
    fallback: number,
    maximum: number,
): number {
    const value = args[name] ?? fallback;
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        value > maximum
    ) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
    return value;
}

function invocationFromArguments(args: Record<string, JsonValue>): CommandInvocation {
    for (const name of Object.keys(args)) {
        if (!command_argument_names.has(name)) {
            throw new TypeError(`unexpected execute_command argument: ${name}`);
        }
    }
    return {
        program: stringArgument(args, "program"),
        args: stringArrayArgument(args, "args"),
        cwd: stringArgument(args, "cwd", "."),
        timeout_ms: limitedInteger(args, "timeout_ms", default_timeout_ms, hard_max_timeout_ms),
        max_output_bytes: limitedInteger(
            args,
            "max_output_bytes",
            default_max_output_bytes,
            hard_max_output_bytes,
        ),
    };
}

async function emit(context: ToolContext, event: ThreadEvent): Promise<void> {
    if (context.emit === undefined) {
        throw new Error("execute_command requires a persisted event sink");
    }
    await context.emit(event);
}

function permissionOutcome(
    decision: Exclude<PermissionDecision, "allow">,
    detail?: string,
): ToolExecutionResult {
    const outcome =
        decision === "deny"
            ? "permission_rejected"
            : decision === "followup"
              ? "followup"
              : "permission_cancelled";
    return {
        content: detail ?? `Command execution ${decision}.`,
        is_error: true,
        outcome,
        metadata: { decision },
    };
}

async function resolveApproval(
    dependencies: CommandToolDependencies,
    invocation: CommandInvocation,
    policy: PolicyDecision,
    context: ToolContext,
): Promise<"allow" | ToolExecutionResult> {
    if (policy.outcome === "allow") {
        return "allow";
    }
    if (policy.outcome === "forbidden") {
        return {
            content: policy.reason,
            is_error: true,
            outcome: "error",
            metadata: { policy_outcome: policy.outcome, risk: policy.risk },
        };
    }

    await emit(context, { type: "permission.requested", tool_name: "execute_command" });
    const now = dependencies.now ?? (() => performance.now());
    const started_at = now();
    let decision: PermissionDecision;
    let resolver_error: string | undefined;
    if (context.signal?.aborted) {
        decision = "cancelled";
    } else {
        try {
            decision = await dependencies.request_approval(
                {
                    tool_name: "execute_command",
                    reason: policy.reason,
                    risk: policy.risk,
                    invocation,
                },
                { signal: context.signal },
            );
            if (!permission_decisions.has(decision)) {
                resolver_error = `approval resolver returned an invalid decision: ${String(decision)}`;
                decision = "cancelled";
            }
        } catch (error) {
            resolver_error = error instanceof Error ? error.message : String(error);
            decision = "cancelled";
        }
    }
    const elapsed = now() - started_at;
    const wait_ms = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(elapsed)));
    await emit(context, {
        type: "permission.resolved",
        tool_name: "execute_command",
        decision,
        wait_ms,
    });
    if (decision === "allow") {
        return decision;
    }
    return permissionOutcome(
        decision,
        resolver_error === undefined
            ? undefined
            : `Approval resolution failed safely: ${resolver_error}`,
    );
}

function commandContent(output: CommandOutput): string {
    const chunks = [output.stdout, output.stderr].filter((chunk) => chunk !== "");
    if (chunks.length === 0) {
        chunks.push("(no output)");
    }
    if (output.truncated) {
        chunks.push("[output truncated]");
    }
    return chunks.join("\n");
}

function commandResult(output: CommandOutput): ToolExecutionResult {
    const is_error =
        output.exit_code !== 0 || output.timed_out || output.cancelled || output.signal !== null;
    return {
        content: commandContent(output),
        is_error,
        outcome: output.cancelled ? "cancelled" : is_error ? "error" : "success",
        metadata: {
            cancelled: output.cancelled,
            dry_run: output.dry_run,
            duration_ms: output.duration_ms,
            exit_code: output.exit_code,
            timed_out: output.timed_out,
            truncated: output.truncated,
            ...(output.signal === null ? {} : { signal: output.signal }),
        },
    };
}

export function createCommandTool(dependencies: CommandToolDependencies): RegisteredTool {
    return {
        definition: {
            type: "function",
            function: {
                name: "execute_command",
                description: "Execute one argv-based command inside the current workspace.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["program"],
                    properties: {
                        program: { type: "string" },
                        args: { type: "array", items: { type: "string" } },
                        cwd: { type: "string" },
                        timeout_ms: { type: "integer", minimum: 1, maximum: hard_max_timeout_ms },
                        max_output_bytes: {
                            type: "integer",
                            minimum: 1,
                            maximum: hard_max_output_bytes,
                        },
                    },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            if (context.emit === undefined) {
                throw new Error("execute_command requires a persisted event sink");
            }
            const invocation = invocationFromArguments(args);
            const policy = dependencies.policy.evaluate(invocation);
            const approval = await resolveApproval(dependencies, invocation, policy, context);
            if (approval !== "allow") {
                return approval;
            }
            if (context.signal?.aborted) {
                return {
                    content: "Command execution was cancelled.",
                    is_error: true,
                    outcome: "cancelled",
                };
            }
            await dependencies.before_execute?.(invocation, { signal: context.signal });

            const event_errors: unknown[] = [];
            let event_writes = Promise.resolve();
            const output = await dependencies.executor.execute(invocation, {
                approved: policy.outcome === "needs_approval",
                signal: context.signal,
                emit: (event) => {
                    event_writes = event_writes.then(async () => {
                        if (event_errors.length > 0) {
                            return;
                        }
                        try {
                            await emit(context, event);
                        } catch (error) {
                            event_errors.push(error);
                        }
                    });
                },
            });
            await event_writes;
            if (event_errors.length > 0) {
                throw event_errors[0];
            }
            return commandResult(output);
        },
    };
}
