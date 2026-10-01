import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createReadOnlyToolRegistry } from "./read-tools.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-tools-"));
    cleanup_paths.push(root);
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    await writeFile(path.join(workspace, "hello.txt"), "hello world");
    await writeFile(path.join(workspace, "large.txt"), "x".repeat(64));
    await writeFile(path.join(outside, "secret.txt"), "secret");
    return { outside, workspace };
}

function call(name: string, args: object) {
    return {
        id: "call-1",
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
    };
}

describe("read-only tools", () => {
    it("reads text with a byte cap and lists entries deterministically", async () => {
        const { workspace } = await fixture();
        const registry = createReadOnlyToolRegistry();

        await expect(
            registry.execute(call("read_file", { path: "large.txt", max_bytes: 8 }), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({
            is_error: false,
            content: "xxxxxxxx\n[output truncated]",
            metadata: { bytes_read: 8, truncated: true },
        });
        const listing = await registry.execute(
            call("list_directory", { path: ".", max_entries: 1 }),
            {
                workspace_root: workspace,
            },
        );
        expect(listing.content.split("\n")).toEqual(["hello.txt", "[entries truncated]"]);
    });

    it("rejects traversal and symlink or junction escapes as tool errors", async () => {
        const { outside, workspace } = await fixture();
        await symlink(
            outside,
            path.join(workspace, "outside-link"),
            process.platform === "win32" ? "junction" : "dir",
        );
        const registry = createReadOnlyToolRegistry();

        await expect(
            registry.execute(call("read_file", { path: "../outside/secret.txt" }), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({ is_error: true, outcome: "error" });
        await expect(
            registry.execute(call("read_file", { path: "outside-link/secret.txt" }), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({ is_error: true, outcome: "error" });
    });
});
