import type { ThreadEventEmitter } from "@ctvodejs/exec-events";
import type { CommandPolicy } from "@ctvodejs/safety";

export interface CommandInvocation {
    program: string;
    args: readonly string[];
    cwd: string;
    env?: Readonly<Record<string, string | undefined>>;
    timeout_ms?: number;
    max_output_bytes?: number;
}

export interface ExecutionOptions {
    approved?: boolean;
    signal?: AbortSignal;
    emit?: ThreadEventEmitter;
}

export interface CommandOutput {
    stdout: string;
    stderr: string;
    exit_code: number | null;
    signal: NodeJS.Signals | null;
    duration_ms: number;
    timed_out: boolean;
    cancelled: boolean;
    truncated: boolean;
    dry_run: boolean;
}

export interface CommandExecutor {
    execute(invocation: CommandInvocation, options?: ExecutionOptions): Promise<CommandOutput>;
}

export interface ExecutorDependencies {
    workspace_root: string;
    policy: CommandPolicy;
}

export class ApprovalRequiredError extends Error {
    constructor(readonly reason: string) {
        super(reason);
        this.name = "ApprovalRequiredError";
    }
}

export class CommandForbiddenError extends Error {
    constructor(readonly reason: string) {
        super(reason);
        this.name = "CommandForbiddenError";
    }
}
