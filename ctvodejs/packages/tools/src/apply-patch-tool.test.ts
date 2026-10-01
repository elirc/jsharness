import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ThreadEvent } from "@ctvodejs/exec-events";

import { createApplyPatchTool, type ApplyPatchPolicy } from "./apply-patch-tool.js";
import { ToolRegistry } from "./registry.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-patch-tool-"));
    cleanup_paths.push(root);
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await Promise.all([mkdir(path.join(workspace, "src"), { recursive: true }), mkdir(outside)]);
    await Promise.all([
        writeFile(path.join(workspace, "src", "update.txt"), "before\r\n"),
        writeFile(path.join(workspace, "src", "delete.txt"), "delete me\n"),
        writeFile(path.join(workspace, "src", "move.txt"), "move me\n"),
        writeFile(path.join(outside, "secret.txt"), "outside\n"),
    ]);
    return { outside, workspace };
}

function patchCall(patch: string, name: "input" | "patch" = "input") {
    return {
        id: "patch-call",
        type: "function",
        function: { name: "apply_patch", arguments: JSON.stringify({ [name]: patch }) },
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

function allowPolicy(): ApplyPatchPolicy {
    return { evaluate: () => ({ outcome: "allow", reason: "test", risk: "none" }) };
}

async function artifacts(directory: string): Promise<string[]> {
    return (await readdir(directory)).filter((name) => name.includes(".ctvodejs-"));
}

describe("apply_patch tool", () => {
    it("previews and applies add, update, delete, and move with one approval and one event", async () => {
        const { workspace } = await fixture();
        const request_approval = vi.fn().mockResolvedValue("allow");
        const registry = new ToolRegistry().register(
            createApplyPatchTool({ request_approval, id_factory: () => "patch-1" }),
        );
        const { context, events } = eventContext(workspace);
        const patch = [
            "*** Begin Patch",
            "*** Add File: src/added.txt",
            "+hello 🌍",
            "*** Update File: src/update.txt",
            "-before",
            "+after",
            "*** Delete File: src/delete.txt",
            "*** Update File: src/move.txt",
            "*** Move to: src/moved.txt",
            "-move me",
            "+moved",
            "*** End Patch",
        ].join("\n");

        await expect(registry.execute(patchCall(patch, "patch"), context)).resolves.toMatchObject({
            outcome: "success",
            metadata: {
                operation_count: 4,
                paths: [
                    "src/added.txt",
                    "src/delete.txt",
                    "src/move.txt",
                    "src/moved.txt",
                    "src/update.txt",
                ],
            },
        });

        expect(await readFile(path.join(workspace, "src", "added.txt"), "utf8")).toBe("hello 🌍\n");
        expect(await readFile(path.join(workspace, "src", "update.txt"), "utf8")).toBe("after\r\n");
        expect(await readFile(path.join(workspace, "src", "moved.txt"), "utf8")).toBe("moved\n");
        await expect(readFile(path.join(workspace, "src", "delete.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });
        await expect(readFile(path.join(workspace, "src", "move.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });

        expect(request_approval).toHaveBeenCalledTimes(1);
        expect(request_approval.mock.calls[0]?.[0]).toMatchObject({
            tool_name: "apply_patch",
            previews: [
                {
                    path: "src/added.txt",
                    kind: "add",
                    before_content: null,
                    after_content: "hello 🌍\n",
                },
                {
                    path: "src/delete.txt",
                    kind: "delete",
                    before_content: "delete me\n",
                    after_content: null,
                },
                {
                    path: "src/move.txt",
                    kind: "delete",
                    before_content: "move me\n",
                    after_content: null,
                },
                {
                    path: "src/moved.txt",
                    kind: "add",
                    before_content: null,
                    after_content: "moved\n",
                },
                {
                    path: "src/update.txt",
                    kind: "update",
                    before_content: "before\r\n",
                    after_content: "after\r\n",
                },
            ],
        });
        expect(events.map((event) => event.type)).toEqual([
            "permission.requested",
            "permission.resolved",
            "item.completed",
        ]);
        expect(events.at(-1)).toMatchObject({
            item: { id: "patch-1", type: "file_change", status: "completed" },
        });
        expect(await artifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it("does not mutate when approval is denied", async () => {
        const { workspace } = await fixture();
        const registry = new ToolRegistry().register(
            createApplyPatchTool({ request_approval: vi.fn().mockResolvedValue("deny") }),
        );

        await expect(
            registry.execute(
                patchCall("*** Begin Patch\n*** Delete File: src/delete.txt\n*** End Patch"),
                eventContext(workspace).context,
            ),
        ).resolves.toMatchObject({ outcome: "permission_rejected" });
        expect(await readFile(path.join(workspace, "src", "delete.txt"), "utf8")).toBe(
            "delete me\n",
        );
    });

    it("aborts every change when any preview becomes stale", async () => {
        const { workspace } = await fixture();
        const source = path.join(workspace, "src", "update.txt");
        const { context, events } = eventContext(workspace);
        const registry = new ToolRegistry().register(
            createApplyPatchTool({
                request_approval: async () => {
                    await writeFile(source, "concurrent\n");
                    return "allow";
                },
                id_factory: () => "stale-patch",
            }),
        );
        const patch =
            "*** Begin Patch\n*** Add File: src/new.txt\n+new\n*** Update File: src/update.txt\n-before\n+after\n*** End Patch";

        await expect(registry.execute(patchCall(patch), context)).resolves.toMatchObject({
            outcome: "error",
            metadata: { error_code: "stale_preview", path: "src/update.txt" },
        });
        expect(await readFile(source, "utf8")).toBe("concurrent\n");
        await expect(readFile(path.join(workspace, "src", "new.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });
        expect(events.at(-1)).toMatchObject({ item: { id: "stale-patch", status: "failed" } });
    });

    it("rolls back earlier changes when a later filesystem step fails", async () => {
        const { workspace } = await fixture();
        const registry = new ToolRegistry().register(
            createApplyPatchTool({
                policy: allowPolicy(),
                request_approval: vi.fn(),
                before_commit_step: (index) => {
                    if (index === 1) {
                        throw new Error("injected filesystem failure");
                    }
                },
            }),
        );
        const patch =
            "*** Begin Patch\n*** Update File: src/update.txt\n-before\n+after\n*** Delete File: src/delete.txt\n*** End Patch";

        await expect(
            registry.execute(patchCall(patch), eventContext(workspace).context),
        ).resolves.toMatchObject({ outcome: "error", content: "injected filesystem failure" });
        expect(await readFile(path.join(workspace, "src", "update.txt"), "utf8")).toBe(
            "before\r\n",
        );
        expect(await readFile(path.join(workspace, "src", "delete.txt"), "utf8")).toBe(
            "delete me\n",
        );
        expect(await artifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it("does not overwrite a destination created after final validation", async () => {
        const { workspace } = await fixture();
        const destination = path.join(workspace, "src", "raced.txt");
        const registry = new ToolRegistry().register(
            createApplyPatchTool({
                policy: allowPolicy(),
                request_approval: vi.fn(),
                before_commit_step: async () => {
                    await writeFile(destination, "concurrent\n");
                },
            }),
        );

        await expect(
            registry.execute(
                patchCall("*** Begin Patch\n*** Add File: src/raced.txt\n+agent\n*** End Patch"),
                eventContext(workspace).context,
            ),
        ).resolves.toMatchObject({
            outcome: "error",
            metadata: { error_code: "stale_preview", path: "src/raced.txt" },
        });
        expect(await readFile(destination, "utf8")).toBe("concurrent\n");
        expect(await artifacts(path.join(workspace, "src"))).toEqual([]);
    });

    it("rejects traversal, absolute paths, links, collisions, and missing sources before approval", async () => {
        const { outside, workspace } = await fixture();
        await symlink(
            outside,
            path.join(workspace, "linked"),
            process.platform === "win32" ? "junction" : "dir",
        );
        const request_approval = vi.fn();
        const registry = new ToolRegistry().register(createApplyPatchTool({ request_approval }));
        const context = eventContext(workspace).context;

        for (const patch of [
            "*** Begin Patch\n*** Add File: ../escape.txt\n+x\n*** End Patch",
            "*** Begin Patch\n*** Add File: C:\\escape.txt\n+x\n*** End Patch",
            "*** Begin Patch\n*** Add File: linked/escape.txt\n+x\n*** End Patch",
            "*** Begin Patch\n*** Delete File: src/missing.txt\n*** End Patch",
            "*** Begin Patch\n*** Delete File: src/delete.txt\n*** Add File: src/delete.txt\n+x\n*** End Patch",
        ]) {
            await expect(registry.execute(patchCall(patch), context)).resolves.toMatchObject({
                outcome: "error",
                is_error: true,
            });
        }
        expect(request_approval).not.toHaveBeenCalled();
        expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("outside\n");
    });

    it("requires the persisted event sink before mutation", async () => {
        const { workspace } = await fixture();
        const registry = new ToolRegistry().register(
            createApplyPatchTool({ policy: allowPolicy(), request_approval: vi.fn() }),
        );
        await expect(
            registry.execute(
                patchCall("*** Begin Patch\n*** Add File: src/new.txt\n+x\n*** End Patch"),
                {
                    workspace_root: workspace,
                },
            ),
        ).resolves.toMatchObject({ outcome: "error" });
        await expect(readFile(path.join(workspace, "src", "new.txt"))).rejects.toMatchObject({
            code: "ENOENT",
        });
    });
});
