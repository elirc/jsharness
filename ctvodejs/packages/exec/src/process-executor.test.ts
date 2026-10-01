import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ThreadEvent } from "@ctvodejs/exec-events";
import { DefaultCommandPolicy } from "@ctvodejs/safety";

import { DryRunCommandExecutor, ProcessCommandExecutor } from "./process-executor.js";
import { ApprovalRequiredError, CommandForbiddenError } from "./types.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function workspace(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-exec-"));
    cleanup_paths.push(root);
    await mkdir(path.join(root, "nested"));
    return root;
}

function nodeInvocation(root: string, source: string) {
    return { program: process.execPath, args: ["-e", source], cwd: root };
}

describe("ProcessCommandExecutor", () => {
    it("captures stdout and stderr separately and emits ordered lifecycle events", async () => {
        const root = await workspace();
        const executor = new ProcessCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });
        const events: ThreadEvent[] = [];

        const output = await executor.execute(
            nodeInvocation(root, "process.stdout.write('out'); process.stderr.write('err')"),
            { approved: true, emit: (event) => events.push(event) },
        );

        expect(output).toMatchObject({
            stdout: "out",
            stderr: "err",
            exit_code: 0,
            timed_out: false,
            cancelled: false,
        });
        expect(events[0]?.type).toBe("item.started");
        expect(events.at(-1)).toMatchObject({
            type: "item.completed",
            item: { type: "command_execution", status: "completed", exit_code: 0 },
        });
        expect(events.slice(1, -1).every((event) => event.type === "item.updated")).toBe(true);
    });

    it("requires approval and refuses forbidden commands before spawning", async () => {
        const root = await workspace();
        const executor = new ProcessCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });

        await expect(
            executor.execute(nodeInvocation(root, "process.exit(0)")),
        ).rejects.toBeInstanceOf(ApprovalRequiredError);
        await expect(
            executor.execute(
                { program: "rm", args: ["-rf", "cache"], cwd: root },
                { approved: true },
            ),
        ).rejects.toBeInstanceOf(CommandForbiddenError);
    });

    it("terminates commands at their timeout", async () => {
        const root = await workspace();
        const executor = new ProcessCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });

        const output = await executor.execute(
            { ...nodeInvocation(root, "setInterval(() => {}, 1_000)"), timeout_ms: 100 },
            { approved: true },
        );
        expect(output).toMatchObject({ timed_out: true, cancelled: false });
        expect(output.duration_ms).toBeLessThan(5_000);
    });

    it("terminates commands when the caller aborts", async () => {
        const root = await workspace();
        const executor = new ProcessCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 50);

        const output = await executor.execute(
            nodeInvocation(root, "setInterval(() => {}, 1_000)"),
            { approved: true, signal: controller.signal },
        );
        expect(output).toMatchObject({ cancelled: true, timed_out: false });
    });

    it("caps captured output while continuing to drain the process", async () => {
        const root = await workspace();
        const executor = new ProcessCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });

        const output = await executor.execute(
            {
                ...nodeInvocation(root, "process.stdout.write('x'.repeat(10_000))"),
                max_output_bytes: 128,
            },
            { approved: true },
        );
        expect(Buffer.byteLength(output.stdout)).toBe(128);
        expect(output.truncated).toBe(true);
        expect(output.exit_code).toBe(0);
    });

    it("rejects a working directory outside the workspace", async () => {
        const root = await workspace();
        const outside = await workspace();
        const executor = new ProcessCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });

        await expect(
            executor.execute(nodeInvocation(outside, "process.exit(0)"), { approved: true }),
        ).rejects.toThrow("escapes workspace root");
    });
});

describe("DryRunCommandExecutor", () => {
    it("evaluates policy and events without starting a process", async () => {
        const root = await workspace();
        const executor = new DryRunCommandExecutor({
            workspace_root: root,
            policy: new DefaultCommandPolicy(),
        });
        const events: ThreadEvent[] = [];

        const output = await executor.execute(
            { program: "git", args: ["status"], cwd: root },
            { emit: (event) => events.push(event) },
        );
        expect(output).toMatchObject({ dry_run: true, exit_code: 0 });
        expect(events.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    });
});
