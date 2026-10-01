import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
    ensureWorkspaceContained,
    ensureWorkspaceContainedWithoutLinks,
    resolveWorkspaceWriteTarget,
    WorkspaceEscapeError,
    WorkspaceSymlinkError,
    WorkspaceWriteSymlinkError,
} from "./workspace.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

describe("ensureWorkspaceContainedWithoutLinks", () => {
    it("accepts ordinary descendants and rejects internal directory links", async () => {
        const { workspace } = await fixture();
        await writeFile(path.join(workspace, "src", "file.txt"), "text");
        await symlink(
            path.join(workspace, "src"),
            path.join(workspace, "source-link"),
            process.platform === "win32" ? "junction" : "dir",
        );

        await expect(ensureWorkspaceContainedWithoutLinks(workspace, "src/file.txt")).resolves.toBe(
            path.join(workspace, "src", "file.txt"),
        );
        await expect(
            ensureWorkspaceContainedWithoutLinks(workspace, "source-link/file.txt"),
        ).rejects.toBeInstanceOf(WorkspaceSymlinkError);
    });
});

async function fixture(): Promise<{ outside: string; workspace: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-safety-"));
    cleanup_paths.push(root);
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await Promise.all([mkdir(path.join(workspace, "src"), { recursive: true }), mkdir(outside)]);
    return { outside, workspace };
}

describe("ensureWorkspaceContained", () => {
    it("accepts a canonical directory inside the workspace", async () => {
        const { workspace } = await fixture();
        await expect(ensureWorkspaceContained(workspace, "src/../src")).resolves.toBe(
            path.join(workspace, "src"),
        );
    });

    it("rejects lexical traversal outside the workspace", async () => {
        const { workspace } = await fixture();
        await expect(ensureWorkspaceContained(workspace, "..")).rejects.toBeInstanceOf(
            WorkspaceEscapeError,
        );
    });

    it("rejects a symlink or junction resolving outside the workspace", async () => {
        const { outside, workspace } = await fixture();
        const link = path.join(workspace, "outside-link");
        await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

        await expect(ensureWorkspaceContained(workspace, link)).rejects.toBeInstanceOf(
            WorkspaceEscapeError,
        );
    });
});

describe("resolveWorkspaceWriteTarget", () => {
    it("resolves existing and new files through a canonical parent", async () => {
        const { workspace } = await fixture();
        await writeFile(path.join(workspace, "src", "existing.txt"), "before");

        await expect(
            resolveWorkspaceWriteTarget(workspace, "src/existing.txt"),
        ).resolves.toMatchObject({
            canonical_path: path.join(workspace, "src", "existing.txt"),
            exists: true,
            relative_path: "src/existing.txt",
        });
        await expect(
            resolveWorkspaceWriteTarget(workspace, path.join("src", "new.txt")),
        ).resolves.toMatchObject({
            canonical_path: path.join(workspace, "src", "new.txt"),
            exists: false,
            relative_path: "src/new.txt",
        });
    });

    it("rejects traversal, escaped parents, and symbolic-link targets", async () => {
        const { outside, workspace } = await fixture();
        await writeFile(path.join(outside, "secret.txt"), "secret");
        await symlink(
            outside,
            path.join(workspace, "outside-link"),
            process.platform === "win32" ? "junction" : "dir",
        );
        await expect(resolveWorkspaceWriteTarget(workspace, "../new.txt")).rejects.toBeInstanceOf(
            WorkspaceEscapeError,
        );
        await expect(
            resolveWorkspaceWriteTarget(workspace, "outside-link/new.txt"),
        ).rejects.toBeInstanceOf(WorkspaceEscapeError);
        await expect(resolveWorkspaceWriteTarget(workspace, "outside-link")).rejects.toBeInstanceOf(
            WorkspaceWriteSymlinkError,
        );
    });
});
