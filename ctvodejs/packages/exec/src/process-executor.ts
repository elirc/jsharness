import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

import type { ThreadEvent, ThreadEventEmitter } from "@ctvodejs/exec-events";
import { ensureWorkspaceContained } from "@ctvodejs/safety";

import {
    ApprovalRequiredError,
    CommandForbiddenError,
    type CommandExecutor,
    type CommandInvocation,
    type CommandOutput,
    type ExecutionOptions,
    type ExecutorDependencies,
} from "./types.js";

const default_timeout_ms = 30_000;
const default_max_output_bytes = 1024 * 1024;

interface PreparedCommand {
    invocation: CommandInvocation;
    canonical_cwd: string;
}

function displayCommand(invocation: CommandInvocation): string {
    return [invocation.program, ...invocation.args.map((arg) => JSON.stringify(arg))].join(" ");
}

function validateLimit(name: string, value: number): void {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer`);
    }
}

function emitCommandEvent(
    emit: ThreadEventEmitter | undefined,
    type: "item.started" | "item.updated" | "item.completed",
    id: string,
    invocation: CommandInvocation,
    aggregated_output: string,
    status: "completed" | "failed" | "in_progress",
    exit_code?: number,
): void {
    const event: ThreadEvent = {
        type,
        item: {
            id,
            type: "command_execution",
            command: displayCommand(invocation),
            arguments: {
                program: invocation.program,
                args: [...invocation.args],
                cwd: invocation.cwd,
            },
            aggregated_output,
            ...(exit_code === undefined ? {} : { exit_code }),
            status,
        },
    };
    emit?.(event);
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
    }

    if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
                shell: false,
                stdio: "ignore",
                windowsHide: true,
            });
            killer.once("error", () => {
                child.kill();
                resolve();
            });
            killer.once("close", () => resolve());
        });
        return;
    }

    try {
        process.kill(-child.pid, "SIGTERM");
    } catch {
        child.kill("SIGTERM");
    }

    const force_kill_timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
            try {
                process.kill(-child.pid, "SIGKILL");
            } catch {
                child.kill("SIGKILL");
            }
        }
    }, 250);
    force_kill_timer.unref();
}

export class ProcessCommandExecutor implements CommandExecutor {
    constructor(private readonly dependencies: ExecutorDependencies) {}

    private async prepare(
        invocation: CommandInvocation,
        options: ExecutionOptions,
    ): Promise<PreparedCommand> {
        const decision = this.dependencies.policy.evaluate(invocation);
        if (decision.outcome === "forbidden") {
            throw new CommandForbiddenError(decision.reason);
        }
        if (decision.outcome === "needs_approval" && options.approved !== true) {
            throw new ApprovalRequiredError(decision.reason);
        }

        return {
            invocation,
            canonical_cwd: await ensureWorkspaceContained(
                this.dependencies.workspace_root,
                invocation.cwd,
            ),
        };
    }

    async execute(
        invocation: CommandInvocation,
        options: ExecutionOptions = {},
    ): Promise<CommandOutput> {
        const prepared = await this.prepare(invocation, options);
        const timeout_ms = invocation.timeout_ms ?? default_timeout_ms;
        const max_output_bytes = invocation.max_output_bytes ?? default_max_output_bytes;
        validateLimit("timeout_ms", timeout_ms);
        validateLimit("max_output_bytes", max_output_bytes);

        const item_id = randomUUID();
        const started_at = performance.now();
        let stdout = "";
        let stderr = "";
        let aggregated_output = "";
        let captured_bytes = 0;
        let timed_out = false;
        let cancelled = options.signal?.aborted ?? false;
        let truncated = false;

        emitCommandEvent(options.emit, "item.started", item_id, invocation, "", "in_progress");

        const child = spawn(invocation.program, [...invocation.args], {
            cwd: prepared.canonical_cwd,
            detached: process.platform !== "win32",
            env: { ...process.env, ...invocation.env },
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        });

        const record = (stream: "stdout" | "stderr", chunk: Buffer): void => {
            const remaining = Math.max(0, max_output_bytes - captured_bytes);
            const accepted = chunk.subarray(0, remaining);
            captured_bytes += accepted.byteLength;
            if (accepted.byteLength < chunk.byteLength) {
                truncated = true;
            }
            if (accepted.byteLength === 0) {
                return;
            }

            const text = accepted.toString("utf8");
            if (stream === "stdout") {
                stdout += text;
            } else {
                stderr += text;
            }
            aggregated_output += text;
            emitCommandEvent(
                options.emit,
                "item.updated",
                item_id,
                invocation,
                aggregated_output,
                "in_progress",
            );
        };

        child.stdout?.on("data", (chunk: Buffer) => record("stdout", chunk));
        child.stderr?.on("data", (chunk: Buffer) => record("stderr", chunk));

        const abort = (): void => {
            cancelled = true;
            void terminateProcessTree(child);
        };
        options.signal?.addEventListener("abort", abort, { once: true });
        if (cancelled) {
            abort();
        }

        const timeout = setTimeout(() => {
            timed_out = true;
            void terminateProcessTree(child);
        }, timeout_ms);
        timeout.unref();

        return await new Promise<CommandOutput>((resolve) => {
            let settled = false;
            const finish = (
                exit_code: number | null,
                signal: NodeJS.Signals | null,
                spawn_error?: Error,
            ): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                options.signal?.removeEventListener("abort", abort);
                if (spawn_error !== undefined) {
                    stderr += spawn_error.message;
                    aggregated_output += spawn_error.message;
                }

                const succeeded =
                    exit_code === 0 && !timed_out && !cancelled && spawn_error === undefined;
                emitCommandEvent(
                    options.emit,
                    "item.completed",
                    item_id,
                    invocation,
                    aggregated_output,
                    succeeded ? "completed" : "failed",
                    exit_code ?? undefined,
                );
                resolve({
                    stdout,
                    stderr,
                    exit_code,
                    signal,
                    duration_ms: Math.max(0, performance.now() - started_at),
                    timed_out,
                    cancelled,
                    truncated,
                    dry_run: false,
                });
            };

            child.once("error", (error) => finish(null, null, error));
            child.once("close", (exit_code, signal) => finish(exit_code, signal));
        });
    }
}

export class DryRunCommandExecutor implements CommandExecutor {
    constructor(private readonly dependencies: ExecutorDependencies) {}

    async execute(
        invocation: CommandInvocation,
        options: ExecutionOptions = {},
    ): Promise<CommandOutput> {
        const decision = this.dependencies.policy.evaluate(invocation);
        if (decision.outcome === "forbidden") {
            throw new CommandForbiddenError(decision.reason);
        }
        if (decision.outcome === "needs_approval" && options.approved !== true) {
            throw new ApprovalRequiredError(decision.reason);
        }
        await ensureWorkspaceContained(this.dependencies.workspace_root, invocation.cwd);

        const item_id = randomUUID();
        const output = `Dry run: ${displayCommand(invocation)}`;
        emitCommandEvent(options.emit, "item.started", item_id, invocation, "", "in_progress");
        emitCommandEvent(
            options.emit,
            "item.completed",
            item_id,
            invocation,
            output,
            "completed",
            0,
        );
        return {
            stdout: output,
            stderr: "",
            exit_code: 0,
            signal: null,
            duration_ms: 0,
            timed_out: false,
            cancelled: false,
            truncated: false,
            dry_run: true,
        };
    }
}
