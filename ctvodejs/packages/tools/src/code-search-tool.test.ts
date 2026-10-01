import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCodeSearchTool, type CodeSearchDependencies } from "./code-search-tool.js";
import { ToolRegistry } from "./registry.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-search-"));
    cleanup_paths.push(root);
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await Promise.all([
        mkdir(path.join(workspace, "nested"), { recursive: true }),
        mkdir(path.join(workspace, "node_modules", "ignored"), { recursive: true }),
        mkdir(outside),
    ]);
    await Promise.all([
        writeFile(path.join(workspace, "a.ts"), "α needle\r\nNeedle exact\r\n"),
        writeFile(path.join(workspace, "nested", "b.ts"), "needle twice needle\n"),
        writeFile(path.join(workspace, "nested", "notes.md"), "needle markdown\n"),
        writeFile(path.join(workspace, ".hidden.txt"), "needle hidden\n"),
        writeFile(path.join(workspace, "binary.dat"), Buffer.from([0, 1, 2, 3])),
        writeFile(path.join(workspace, "large.txt"), "x".repeat(128)),
        writeFile(
            path.join(workspace, "node_modules", "ignored", "package.js"),
            "needle ignored\n",
        ),
        writeFile(path.join(outside, "secret.txt"), "needle secret\n"),
    ]);
    await symlink(
        outside,
        path.join(workspace, "outside-link"),
        process.platform === "win32" ? "junction" : "dir",
    );
    await symlink(
        path.join(workspace, "nested"),
        path.join(workspace, "nested-link"),
        process.platform === "win32" ? "junction" : "dir",
    );
    return { outside, workspace };
}

function call(query: string, extra: object = {}) {
    return {
        id: "search-call",
        type: "function",
        function: {
            name: "code_search",
            arguments: JSON.stringify({ query, ...extra }),
        },
    };
}

function registry(dependencies: CodeSearchDependencies = {}) {
    return new ToolRegistry().register(createCodeSearchTool(dependencies));
}

describe("code_search tool", () => {
    it("returns deterministic smart-case Unicode matches with CRLF positions", async () => {
        const { workspace } = await fixture();

        const result = await registry().execute(call("needle"), { workspace_root: workspace });

        expect(result).toMatchObject({
            outcome: "success",
            metadata: {
                case_sensitive: false,
                match_count: 6,
                binary_files_skipped: 1,
                truncated: false,
            },
        });
        expect(result.content.split("\n")).toEqual([
            ".hidden.txt:1:1: needle hidden",
            "a.ts:1:3: α needle",
            "a.ts:2:1: Needle exact",
            "nested/b.ts:1:1: needle twice needle",
            "nested/b.ts:1:14: needle twice needle",
            "nested/notes.md:1:1: needle markdown",
        ]);
        expect(result.content).not.toContain("ignored");
        expect(result.content).not.toContain("secret");
    });

    it("uses case-sensitive matching when the query contains uppercase", async () => {
        const { workspace } = await fixture();

        await expect(
            registry().execute(call("Needle"), { workspace_root: workspace }),
        ).resolves.toMatchObject({
            content: "a.ts:2:1: Needle exact",
            metadata: { case_sensitive: true, match_count: 1 },
        });
    });

    it("filters workspace-relative paths with simple globs", async () => {
        const { workspace } = await fixture();

        const result = await registry().execute(call("needle", { glob: "nested/*.ts" }), {
            workspace_root: workspace,
        });
        expect(result.content.split("\n")).toEqual([
            "nested/b.ts:1:1: needle twice needle",
            "nested/b.ts:1:14: needle twice needle",
        ]);
    });

    it("reports result, entry, file, output, per-file-byte, and time bounds", async () => {
        const { workspace } = await fixture();

        await expect(
            registry().execute(call("needle", { max_results: 1 }), { workspace_root: workspace }),
        ).resolves.toMatchObject({
            metadata: { truncated: true, truncation_reason: "max_results" },
        });
        await expect(
            registry({ limits: { max_entries: 1 } }).execute(call("needle"), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({
            metadata: { truncated: true, truncation_reason: "max_entries" },
        });
        await expect(
            registry({ limits: { max_files: 1 } }).execute(call("needle"), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({ metadata: { truncated: true, truncation_reason: "max_files" } });
        await expect(
            registry({ limits: { max_output_bytes: 5 } }).execute(call("needle"), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({
            content: "",
            metadata: { truncated: true, truncation_reason: "max_output_bytes" },
        });
        await expect(
            registry({ limits: { max_file_bytes: 10 } }).execute(call("needle"), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({
            metadata: {
                oversized_files_skipped: 5,
                truncated: true,
                truncation_reason: "max_file_bytes",
            },
        });

        const now = vi.fn().mockReturnValueOnce(0).mockReturnValue(10);
        await expect(
            registry({ limits: { timeout_ms: 5 }, now }).execute(call("needle"), {
                workspace_root: workspace,
            }),
        ).resolves.toMatchObject({
            metadata: { truncated: true, truncation_reason: "timeout_ms" },
        });
    });

    it("honors cancellation during traversal", async () => {
        const { workspace } = await fixture();
        const controller = new AbortController();
        const search = registry({
            on_file_visited: () => controller.abort(),
        });

        await expect(
            search.execute(call("needle"), {
                workspace_root: workspace,
                signal: controller.signal,
            }),
        ).resolves.toMatchObject({ outcome: "cancelled", is_error: true });
    });

    it("rejects traversal, absolute paths, linked scopes, invalid arguments, and oversized queries", async () => {
        const { outside, workspace } = await fixture();
        const search = registry({ limits: { max_query_bytes: 8 } });

        for (const invocation of [
            call("needle", { path: ".." }),
            call("needle", { path: outside }),
            call("needle", { path: "C:\\outside" }),
            call("needle", { path: "outside-link" }),
            call("needle", { path: "nested-link" }),
            call("123456789"),
            call("\ud800"),
            call("needle", { max_results: 101 }),
            call("needle", { unexpected: true }),
        ]) {
            await expect(
                search.execute(invocation, { workspace_root: workspace }),
            ).resolves.toMatchObject({
                outcome: "error",
                is_error: true,
            });
        }
    });

    it("advertises a strict literal-search schema", () => {
        const [definition] = registry().definitions();
        expect(definition).toMatchObject({
            strict: true,
            function: {
                name: "code_search",
                parameters: {
                    additionalProperties: false,
                    required: ["query"],
                },
            },
        });
    });
});
