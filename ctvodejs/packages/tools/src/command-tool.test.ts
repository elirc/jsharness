import { describe, expect, it, vi } from "vitest";

import type { CommandExecutor, CommandOutput, ExecutionOptions } from "@ctvodejs/exec";
import type { ThreadEvent } from "@ctvodejs/exec-events";
import type { CommandPolicy, PolicyDecision } from "@ctvodejs/safety";

import { createCommandTool } from "./command-tool.js";
import { ToolRegistry } from "./registry.js";

const successful_output: CommandOutput = {
    stdout: "done",
    stderr: "",
    exit_code: 0,
    signal: null,
    duration_ms: 12,
    timed_out: false,
    cancelled: false,
    truncated: false,
    dry_run: true,
};

function fixedPolicy(decision: PolicyDecision): CommandPolicy {
    return { evaluate: vi.fn().mockReturnValue(decision) };
}

function recordingExecutor(output: CommandOutput = successful_output) {
    const execute = vi.fn(
        async (
            invocation: Parameters<CommandExecutor["execute"]>[0],
            options: ExecutionOptions = {},
        ) => {
            options.emit?.({
                type: "item.started",
                item: {
                    id: "command-1",
                    type: "command_execution",
                    command: invocation.program,
                    aggregated_output: "",
                    status: "in_progress",
                },
            });
            options.emit?.({
                type: "item.completed",
                item: {
                    id: "command-1",
                    type: "command_execution",
                    command: invocation.program,
                    aggregated_output: output.stdout,
                    status: "completed",
                    exit_code: output.exit_code ?? undefined,
                },
            });
            return output;
        },
    );
    return { execute } satisfies CommandExecutor;
}

function toolCall(args: object) {
    return {
        id: "call-command",
        type: "function",
        function: { name: "execute_command", arguments: JSON.stringify(args) },
    };
}

function eventContext() {
    const events: ThreadEvent[] = [];
    return {
        context: {
            workspace_root: process.cwd(),
            emit: async (event: ThreadEvent) => {
                events.push(event);
            },
        },
        events,
    };
}

describe("execute_command tool", () => {
    it("executes allowlisted policy decisions without requesting approval", async () => {
        const executor = recordingExecutor();
        const request_approval = vi.fn();
        const registry = new ToolRegistry().register(
            createCommandTool({
                executor,
                policy: fixedPolicy({ outcome: "allow", reason: "reviewed", risk: "none" }),
                request_approval,
            }),
        );
        const { context, events } = eventContext();

        await expect(
            registry.execute(toolCall({ program: "rg", args: ["--version"] }), context),
        ).resolves.toMatchObject({ outcome: "success", content: "done" });

        expect(request_approval).not.toHaveBeenCalled();
        expect(executor.execute).toHaveBeenCalledTimes(1);
        expect(events.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    });

    it("persists approval before executing an approved command exactly once", async () => {
        const executor = recordingExecutor({ ...successful_output, truncated: true });
        const request_approval = vi.fn().mockResolvedValue("allow");
        const before_execute = vi.fn().mockResolvedValue(undefined);
        const now = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(125);
        const registry = new ToolRegistry().register(
            createCommandTool({
                executor,
                policy: fixedPolicy({
                    outcome: "needs_approval",
                    reason: "unknown program",
                    risk: "unknown",
                }),
                request_approval,
                before_execute,
                now,
            }),
        );
        const { context, events } = eventContext();

        const result = await registry.execute(
            toolCall({ program: "custom-tool", args: ["run"], cwd: "." }),
            context,
        );

        expect(result).toMatchObject({
            outcome: "success",
            content: "done\n[output truncated]",
            metadata: { truncated: true },
        });
        expect(request_approval).toHaveBeenCalledWith(
            expect.objectContaining({
                tool_name: "execute_command",
                reason: "unknown program",
                invocation: expect.objectContaining({
                    program: "custom-tool",
                    args: ["run"],
                    cwd: ".",
                }),
            }),
            { signal: undefined },
        );
        expect(before_execute).toHaveBeenCalledWith(
            expect.objectContaining({ program: "custom-tool", args: ["run"], cwd: "." }),
            { signal: undefined },
        );
        expect(executor.execute).toHaveBeenCalledTimes(1);
        expect(events).toMatchObject([
            { type: "permission.requested", tool_name: "execute_command" },
            {
                type: "permission.resolved",
                tool_name: "execute_command",
                decision: "allow",
                wait_ms: 25,
            },
            { type: "item.started", item: { type: "command_execution" } },
            { type: "item.completed", item: { type: "command_execution" } },
        ]);
    });

    it("fails without execution when post-approval validation detects a stale command", async () => {
        const executor = recordingExecutor();
        const registry = new ToolRegistry().register(
            createCommandTool({
                executor,
                policy: fixedPolicy({
                    outcome: "needs_approval",
                    reason: "review required",
                    risk: "unknown",
                }),
                request_approval: vi.fn().mockResolvedValue("allow"),
                before_execute: vi.fn().mockRejectedValue(new Error("approved input changed")),
            }),
        );
        const { context, events } = eventContext();

        await expect(
            registry.execute(toolCall({ program: "custom-tool" }), context),
        ).resolves.toMatchObject({
            outcome: "error",
            content: "approved input changed",
        });
        expect(executor.execute).not.toHaveBeenCalled();
        expect(events.map((event) => event.type)).toEqual([
            "permission.requested",
            "permission.resolved",
        ]);
    });

    it.each([
        ["deny", "permission_rejected"],
        ["cancelled", "permission_cancelled"],
        ["followup", "followup"],
    ] as const)("returns %s without executing", async (decision, outcome) => {
        const executor = recordingExecutor();
        const registry = new ToolRegistry().register(
            createCommandTool({
                executor,
                policy: fixedPolicy({
                    outcome: "needs_approval",
                    reason: "review required",
                    risk: "unknown",
                }),
                request_approval: vi.fn().mockResolvedValue(decision),
            }),
        );

        await expect(
            registry.execute(toolCall({ program: "custom-tool" }), eventContext().context),
        ).resolves.toMatchObject({ outcome, is_error: true });
        expect(executor.execute).not.toHaveBeenCalled();
    });

    it("fails closed when approval resolution throws or the caller is cancelled", async () => {
        const executor = recordingExecutor();
        const request_approval = vi.fn().mockRejectedValue(new Error("prompt disconnected"));
        const registry = new ToolRegistry().register(
            createCommandTool({
                executor,
                policy: fixedPolicy({
                    outcome: "needs_approval",
                    reason: "review required",
                    risk: "unknown",
                }),
                request_approval,
            }),
        );
        const first = eventContext();

        await expect(
            registry.execute(toolCall({ program: "custom-tool" }), first.context),
        ).resolves.toMatchObject({
            outcome: "permission_cancelled",
            content: "Approval resolution failed safely: prompt disconnected",
        });
        expect(first.events.at(-1)).toMatchObject({
            type: "permission.resolved",
            decision: "cancelled",
        });

        const controller = new AbortController();
        controller.abort();
        await expect(
            registry.execute(toolCall({ program: "custom-tool" }), {
                ...eventContext().context,
                signal: controller.signal,
            }),
        ).resolves.toMatchObject({ outcome: "cancelled" });
        expect(executor.execute).not.toHaveBeenCalled();
    });

    it("rejects forbidden policy decisions and invalid arguments before execution", async () => {
        const executor = recordingExecutor();
        const request_approval = vi.fn();
        const registry = new ToolRegistry().register(
            createCommandTool({
                executor,
                policy: fixedPolicy({
                    outcome: "forbidden",
                    reason: "never run this",
                    risk: "destructive",
                }),
                request_approval,
            }),
        );
        const context = eventContext().context;

        await expect(
            registry.execute(toolCall({ program: "danger" }), context),
        ).resolves.toMatchObject({ outcome: "error", content: "never run this" });
        await expect(
            registry.execute(toolCall({ program: "danger", args: "not-an-array" }), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(toolCall({ program: "danger", timeout_ms: 600_001 }), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(toolCall({ program: "danger", extra: true }), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        expect(request_approval).not.toHaveBeenCalled();
        expect(executor.execute).not.toHaveBeenCalled();
    });
});
