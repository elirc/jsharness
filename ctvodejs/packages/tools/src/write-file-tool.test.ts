import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ThreadEvent } from "@ctvodejs/exec-events";
import type { FileWritePolicy, PolicyDecision } from "@ctvodejs/safety";

import { ToolRegistry } from "./registry.js";
import { createWriteFileTool } from "./write-file-tool.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-write-tool-"));
    cleanup_paths.push(root);
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await Promise.all([
        mkdir(path.join(workspace, "src"), { recursive: true }),
        mkdir(outside, { recursive: true }),
    ]);
    await writeFile(path.join(workspace, "src", "existing.txt"), "before\n");
    await writeFile(path.join(outside, "secret.txt"), "outside\n");
    return { outside, root, workspace };
}

function fixedPolicy(decision: PolicyDecision): FileWritePolicy {
    return { evaluate: vi.fn().mockReturnValue(decision) };
}

function call(path_value: string, content: string, extra: object = {}) {
    return {
        id: "call-write",
        type: "function",
        function: {
            name: "write_file",
            arguments: JSON.stringify({ path: path_value, content, ...extra }),
        },
    };
}

function eventContext(workspace_root: string) {
    const events: ThreadEvent[] = [];
    return {
        context: {
            workspace_root,
            emit: async (event: ThreadEvent) => {
                events.push(event);
            },
        },
        events,
    };
}

async function tempArtifacts(directory: string): Promise<string[]> {
    return (await readdir(directory)).filter(
        (name) => name.includes(".ctvodejs-") && name.endsWith(".tmp"),
    );
}

describe("write_file tool", () => {
    it("creates a file only after approving an exact deterministic preview", async () => {
        const { workspace } = await fixture();
        const request_approval = vi.fn().mockResolvedValue("allow");
        const now = vi.fn().mockReturnValueOnce(20).mockReturnValueOnce(27);
        const registry = new ToolRegistry().register(
            createWriteFileTool({ request_approval, now, id_factory: () => "change-1" }),
        );
        const { context, events } = eventContext(workspace);

        await expect(
            registry.execute(call(path.join("src", "new.txt"), "after\n"), context),
        ).resolves.toMatchObject({
            outcome: "success",
            metadata: { path: "src/new.txt", kind: "create", bytes_written: 6 },
        });

        expect(await readFile(path.join(workspace, "src", "new.txt"), "utf8")).toBe("after\n");
        expect(request_approval).toHaveBeenCalledWith(
            {
                tool_name: "write_file",
                reason: "creating src/new.txt requires explicit approval",
                risk: "filesystem",
                preview: {
                    path: "src/new.txt",
                    kind: "create",
                    before_bytes: 0,
                    after_bytes: 6,
                    before_sha256: null,
                    after_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
                    before_content: null,
                    after_content: "after\n",
                },
            },
            { signal: undefined },
        );
        expect(events).toMatchObject([
            { type: "permission.requested", tool_name: "write_file" },
            {
                type: "permission.resolved",
                tool_name: "write_file",
                decision: "allow",
                wait_ms: 7,
            },
            {
                type: "item.completed",
                item: {
                    id: "change-1",
                    type: "file_change",
                    changes: [{ path: "src/new.txt", kind: "add" }],
                    status: "completed",
                },
            },
        ]);
        expect(await tempArtifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it("replaces a file atomically when policy allows without prompting", async () => {
        const { workspace } = await fixture();
        const request_approval = vi.fn();
        const registry = new ToolRegistry().register(
            createWriteFileTool({
                policy: fixedPolicy({ outcome: "allow", reason: "full auto", risk: "none" }),
                request_approval,
                id_factory: () => "change-2",
            }),
        );
        const { context, events } = eventContext(workspace);

        await expect(
            registry.execute(call("src/existing.txt", "replacement\n"), context),
        ).resolves.toMatchObject({
            outcome: "success",
            metadata: { kind: "replace", path: "src/existing.txt" },
        });

        expect(await readFile(path.join(workspace, "src", "existing.txt"), "utf8")).toBe(
            "replacement\n",
        );
        expect(request_approval).not.toHaveBeenCalled();
        expect(events).toMatchObject([
            {
                type: "item.completed",
                item: {
                    id: "change-2",
                    changes: [{ path: "src/existing.txt", kind: "update" }],
                    status: "completed",
                },
            },
        ]);
        expect(await tempArtifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it.each([
        ["deny", "permission_rejected"],
        ["cancelled", "permission_cancelled"],
        ["followup", "followup"],
    ] as const)("returns %s without changing bytes", async (decision, outcome) => {
        const { workspace } = await fixture();
        const registry = new ToolRegistry().register(
            createWriteFileTool({ request_approval: vi.fn().mockResolvedValue(decision) }),
        );
        const { context, events } = eventContext(workspace);

        await expect(
            registry.execute(call("src/existing.txt", "not written"), context),
        ).resolves.toMatchObject({ outcome, is_error: true });
        expect(await readFile(path.join(workspace, "src", "existing.txt"), "utf8")).toBe(
            "before\n",
        );
        expect(events.map((event) => event.type)).toEqual([
            "permission.requested",
            "permission.resolved",
        ]);
        expect(await tempArtifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it("fails closed on forbidden policy and approval resolver failure", async () => {
        const { workspace } = await fixture();
        const forbidden_approval = vi.fn();
        const forbidden = new ToolRegistry().register(
            createWriteFileTool({
                policy: fixedPolicy({
                    outcome: "forbidden",
                    reason: "protected path",
                    risk: "filesystem",
                }),
                request_approval: forbidden_approval,
            }),
        );

        await expect(
            forbidden.execute(
                call("src/existing.txt", "not written"),
                eventContext(workspace).context,
            ),
        ).resolves.toMatchObject({ outcome: "error", content: "protected path" });
        expect(forbidden_approval).not.toHaveBeenCalled();

        const failed_context = eventContext(workspace);
        const resolver_failure = new ToolRegistry().register(
            createWriteFileTool({
                request_approval: vi.fn().mockRejectedValue(new Error("prompt closed")),
            }),
        );
        await expect(
            resolver_failure.execute(
                call("src/existing.txt", "not written"),
                failed_context.context,
            ),
        ).resolves.toMatchObject({
            outcome: "permission_cancelled",
            content: "Approval resolution failed safely: prompt closed",
        });
        expect(failed_context.events.at(-1)).toMatchObject({
            type: "permission.resolved",
            decision: "cancelled",
        });
        expect(await readFile(path.join(workspace, "src", "existing.txt"), "utf8")).toBe(
            "before\n",
        );
    });

    it("detects replace and create races after approval without overwriting them", async () => {
        const { workspace } = await fixture();
        const existing_path = path.join(workspace, "src", "existing.txt");
        const replace_context = eventContext(workspace);
        const replace = new ToolRegistry().register(
            createWriteFileTool({
                request_approval: async () => {
                    await writeFile(existing_path, "concurrent replacement\n");
                    return "allow";
                },
                id_factory: () => "stale-replace",
            }),
        );

        await expect(
            replace.execute(call("src/existing.txt", "agent bytes\n"), replace_context.context),
        ).resolves.toMatchObject({
            outcome: "error",
            metadata: { error_code: "stale_preview", path: "src/existing.txt" },
        });
        expect(await readFile(existing_path, "utf8")).toBe("concurrent replacement\n");
        expect(replace_context.events.at(-1)).toMatchObject({
            type: "item.completed",
            item: { id: "stale-replace", status: "failed" },
        });

        const new_path = path.join(workspace, "src", "raced-create.txt");
        const create = new ToolRegistry().register(
            createWriteFileTool({
                request_approval: async () => {
                    await writeFile(new_path, "concurrent create\n");
                    return "allow";
                },
            }),
        );
        await expect(
            create.execute(
                call("src/raced-create.txt", "agent bytes\n"),
                eventContext(workspace).context,
            ),
        ).resolves.toMatchObject({
            outcome: "error",
            metadata: { error_code: "stale_preview", path: "src/raced-create.txt" },
        });
        expect(await readFile(new_path, "utf8")).toBe("concurrent create\n");
        expect(await tempArtifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it("rejects traversal, linked targets, invalid text, and oversized input before approval", async () => {
        const { outside, workspace } = await fixture();
        await symlink(
            outside,
            path.join(workspace, "outside-link"),
            process.platform === "win32" ? "junction" : "dir",
        );
        await writeFile(path.join(workspace, "src", "binary.dat"), Buffer.from([0xff, 0xfe]));
        const request_approval = vi.fn();
        const registry = new ToolRegistry().register(createWriteFileTool({ request_approval }));
        const context = eventContext(workspace).context;

        await expect(
            registry.execute(call("../outside.txt", "escape"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("outside-link/secret.txt", "escape"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("outside-link", "escape"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("src/binary.dat", "text"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("src/huge.txt", "x".repeat(1024 * 1024 + 1)), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("src/new.txt", "contains\0nul"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("src/new.txt", "lone surrogate: \ud800"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(
            registry.execute(call("src/new.txt", "text", { unexpected: true }), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        expect(request_approval).not.toHaveBeenCalled();
        expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("outside\n");
    });

    it("revalidates the canonical parent after approval", async () => {
        const { outside, workspace } = await fixture();
        const swapped_parent = path.join(workspace, "swapped");
        await mkdir(swapped_parent);
        const { context, events } = eventContext(workspace);
        const registry = new ToolRegistry().register(
            createWriteFileTool({
                request_approval: async () => {
                    await rm(swapped_parent, { recursive: true });
                    await symlink(
                        outside,
                        swapped_parent,
                        process.platform === "win32" ? "junction" : "dir",
                    );
                    return "allow";
                },
                id_factory: () => "parent-race",
            }),
        );

        await expect(
            registry.execute(call("swapped/new.txt", "agent bytes"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(readFile(path.join(outside, "new.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });
        expect(events.at(-1)).toMatchObject({
            type: "item.completed",
            item: { id: "parent-race", status: "failed" },
        });
        expect(await tempArtifacts(outside)).toEqual([]);
    });

    it("records a failed file lifecycle when the parent disappears after approval", async () => {
        const { workspace } = await fixture();
        const volatile_directory = path.join(workspace, "volatile");
        await mkdir(volatile_directory);
        const { context, events } = eventContext(workspace);
        const registry = new ToolRegistry().register(
            createWriteFileTool({
                request_approval: async () => {
                    await rm(volatile_directory, { recursive: true });
                    return "allow";
                },
                id_factory: () => "failed-write",
            }),
        );

        await expect(
            registry.execute(call("volatile/new.txt", "content"), context),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        expect(events.at(-1)).toMatchObject({
            type: "item.completed",
            item: { id: "failed-write", type: "file_change", status: "failed" },
        });
        await expect(readFile(path.join(volatile_directory, "new.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });
    });

    it("requires an event sink before any mutation", async () => {
        const { workspace } = await fixture();
        const registry = new ToolRegistry().register(
            createWriteFileTool({ request_approval: vi.fn().mockResolvedValue("allow") }),
        );

        await expect(
            registry.execute(call("src/new.txt", "content"), { workspace_root: workspace }),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });
        await expect(readFile(path.join(workspace, "src", "new.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });
    });
});
