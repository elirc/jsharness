import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandOutput } from "@ctvodejs/exec";
import type { ThreadEvent } from "@ctvodejs/exec-events";
import { discoverSkills } from "@ctvodejs/skills";

import { ToolRegistry } from "./registry.js";
import { createSkillToolSet } from "./skill-resource-tools.js";

const cleanupPaths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
    );
});

async function catalog() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-skill-tools-"));
    cleanupPaths.push(root);
    const skillPath = path.join(root, "review-code");
    await mkdir(path.join(skillPath, "references"), { recursive: true });
    await writeFile(
        path.join(skillPath, "SKILL.md"),
        "---\nname: review-code\ndescription: Review code\n---\nRead references/checklist.md",
    );
    await writeFile(path.join(skillPath, "references", "checklist.md"), "Check correctness.");
    return {
        ...(await discoverSkills([{ path: root, scope: "repo" as const, precedence: 30 }])),
        skillPath,
    };
}

async function scriptCatalog(content = "console.log(process.argv.slice(2).join(','));\n") {
    const result = await catalog();
    await mkdir(path.join(result.skillPath, "scripts"));
    await writeFile(path.join(result.skillPath, "scripts", "demo.mjs"), content);
    return result;
}

function call(toolName: string, args: Record<string, unknown>) {
    return {
        id: `call-${toolName}`,
        type: "function",
        function: { name: toolName, arguments: JSON.stringify(args) },
    };
}

const successfulOutput: CommandOutput = {
    stdout: "one,two\n",
    stderr: "",
    exit_code: 0,
    signal: null,
    duration_ms: 5,
    timed_out: false,
    cancelled: false,
    truncated: false,
    dry_run: true,
};

function executionDependencies(decision: "allow" | "deny" = "allow") {
    return {
        executor: { execute: vi.fn().mockResolvedValue(successfulOutput) },
        policy: {
            evaluate: vi
                .fn()
                .mockReturnValue({ outcome: "allow", reason: "interpreter allowed", risk: "none" }),
        },
        request_approval: vi.fn().mockResolvedValue(decision),
    };
}

function eventContext() {
    const events: ThreadEvent[] = [];
    return {
        events,
        context: {
            workspace_root: ".",
            emit: async (event: ThreadEvent) => {
                events.push(event);
            },
        },
    };
}

function registryFor(tools: ReturnType<typeof createSkillToolSet>): ToolRegistry {
    const registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);
    return registry;
}

describe("activated skill resource tools", () => {
    it("requires activation before listing or reading resources", async () => {
        const { skills } = await catalog();
        const registry = registryFor(createSkillToolSet(skills));

        await expect(
            registry.execute(call("list_skill_resources", { name: "review-code" }), {
                workspace_root: ".",
            }),
        ).resolves.toMatchObject({
            outcome: "invalid_tool",
            content: expect.stringContaining("read_skill"),
        });
        await expect(
            registry.execute(
                call("read_skill_resource", {
                    name: "review-code",
                    resource_path: "references/checklist.md",
                }),
                { workspace_root: "." },
            ),
        ).resolves.toMatchObject({ outcome: "invalid_tool" });
    });

    it("activates, inventories, and reads through one shared tool set", async () => {
        const { skills } = await catalog();
        const registry = registryFor(createSkillToolSet(skills));

        await expect(
            registry.execute(call("read_skill", { name: "review-code" }), {
                workspace_root: ".",
            }),
        ).resolves.toMatchObject({ outcome: "success" });
        await expect(
            registry.execute(call("list_skill_resources", { name: "review-code" }), {
                workspace_root: ".",
            }),
        ).resolves.toMatchObject({
            outcome: "success",
            metadata: { skill_name: "review-code", resource_count: 1 },
            content: expect.stringContaining("references/checklist.md"),
        });
        await expect(
            registry.execute(
                call("read_skill_resource", {
                    name: "review-code",
                    resource_path: "references/checklist.md",
                }),
                { workspace_root: "." },
            ),
        ).resolves.toEqual({
            content: "Check correctness.",
            is_error: false,
            outcome: "success",
            metadata: {
                skill_name: "review-code",
                resource_path: "references/checklist.md",
                resource_kind: "reference",
                size_bytes: 18,
                encoding: "utf8",
            },
        });
    });

    it("does not activate after a failed load and passes configured bounds", async () => {
        const { skills } = await catalog();
        const listResources = vi.fn().mockResolvedValue([]);
        const registry = registryFor(
            createSkillToolSet(skills, {
                load_skill: vi.fn().mockRejectedValue(new Error("changed")),
                list_resources: listResources,
                max_resource_files: 7,
            }),
        );

        await expect(
            registry.execute(call("read_skill", { name: "review-code" }), {
                workspace_root: ".",
            }),
        ).resolves.toMatchObject({ outcome: "error" });
        await expect(
            registry.execute(call("list_skill_resources", { name: "review-code" }), {
                workspace_root: ".",
            }),
        ).resolves.toMatchObject({ outcome: "invalid_tool" });
        expect(listResources).not.toHaveBeenCalled();
    });

    it("reports binary resources without returning their bytes", async () => {
        const { skills } = await catalog();
        const registry = registryFor(
            createSkillToolSet(skills, {
                read_resource: vi.fn().mockResolvedValue({
                    resource_path: "assets/image.png",
                    kind: "asset",
                    size_bytes: 3,
                    encoding: "binary",
                }),
            }),
        );
        await registry.execute(call("read_skill", { name: "review-code" }), {
            workspace_root: ".",
        });

        const result = await registry.execute(
            call("read_skill_resource", {
                name: "review-code",
                resource_path: "assets/image.png",
            }),
            { workspace_root: "." },
        );
        expect(result).toMatchObject({
            outcome: "success",
            content: expect.stringContaining("was not loaded"),
            metadata: { encoding: "binary", size_bytes: 3 },
        });
        expect(result.content).not.toContain("\u0000");
    });

    it("returns cancellation and unsafe resource failures as structured outcomes", async () => {
        const { skills } = await catalog();
        const registry = registryFor(createSkillToolSet(skills));
        await registry.execute(call("read_skill", { name: "review-code" }), {
            workspace_root: ".",
        });

        await expect(
            registry.execute(
                call("read_skill_resource", {
                    name: "review-code",
                    resource_path: "../../secret.txt",
                }),
                { workspace_root: "." },
            ),
        ).resolves.toMatchObject({ outcome: "error", is_error: true });

        const controller = new AbortController();
        controller.abort();
        await expect(
            registry.execute(call("list_skill_resources", { name: "review-code" }), {
                workspace_root: ".",
                signal: controller.signal,
            }),
        ).resolves.toMatchObject({ outcome: "cancelled", is_error: true });
    });

    it("omits script execution unless the host explicitly supplies dependencies", async () => {
        const { skills } = await scriptCatalog();
        const registry = registryFor(createSkillToolSet(skills));

        expect(registry.definitions().map((definition) => definition.function?.name)).not.toContain(
            "run_skill_script",
        );
    });

    it("upgrades allowlisted scripts to approval and executes exact argv after activation", async () => {
        const { skills, skillPath } = await scriptCatalog();
        const execution = executionDependencies();
        const registry = registryFor(createSkillToolSet(skills, { script_execution: execution }));
        const { context, events } = eventContext();

        await expect(
            registry.execute(
                call("run_skill_script", {
                    name: "review-code",
                    resource_path: "scripts/demo.mjs",
                }),
                context,
            ),
        ).resolves.toMatchObject({ outcome: "invalid_tool" });
        await registry.execute(call("read_skill", { name: "review-code" }), context);
        await expect(
            registry.execute(
                call("run_skill_script", {
                    name: "review-code",
                    resource_path: "scripts/demo.mjs",
                    arguments: ["one", "two"],
                }),
                context,
            ),
        ).resolves.toMatchObject({
            outcome: "success",
            content: "one,two\n",
            metadata: { skill_name: "review-code", resource_path: "scripts/demo.mjs" },
        });

        expect(execution.request_approval).toHaveBeenCalledWith(
            expect.objectContaining({
                reason: "skill-owned code requires explicit approval before execution",
                invocation: {
                    program: process.execPath,
                    args: [path.join(skillPath, "scripts", "demo.mjs"), "one", "two"],
                    cwd: skillPath,
                    timeout_ms: 30_000,
                    max_output_bytes: 1_048_576,
                },
            }),
            { signal: undefined },
        );
        expect(execution.executor.execute).toHaveBeenCalledWith(
            expect.objectContaining({ program: process.execPath }),
            expect.objectContaining({ approved: true }),
        );
        expect(events.map((event) => event.type)).toEqual([
            "permission.requested",
            "permission.resolved",
        ]);
    });

    it("does not execute denied or changed scripts", async () => {
        const deniedCatalog = await scriptCatalog();
        const deniedExecution = executionDependencies("deny");
        const deniedRegistry = registryFor(
            createSkillToolSet(deniedCatalog.skills, { script_execution: deniedExecution }),
        );
        const deniedContext = eventContext().context;
        await deniedRegistry.execute(call("read_skill", { name: "review-code" }), deniedContext);
        await expect(
            deniedRegistry.execute(
                call("run_skill_script", {
                    name: "review-code",
                    resource_path: "scripts/demo.mjs",
                }),
                deniedContext,
            ),
        ).resolves.toMatchObject({ outcome: "permission_rejected" });
        expect(deniedExecution.executor.execute).not.toHaveBeenCalled();

        const changedCatalog = await scriptCatalog();
        const changedExecution = executionDependencies();
        changedExecution.request_approval.mockImplementation(async () => {
            await writeFile(
                path.join(changedCatalog.skillPath, "scripts", "demo.mjs"),
                "console.log('changed');\n",
            );
            return "allow";
        });
        const changedRegistry = registryFor(
            createSkillToolSet(changedCatalog.skills, { script_execution: changedExecution }),
        );
        const changedContext = eventContext().context;
        await changedRegistry.execute(call("read_skill", { name: "review-code" }), changedContext);
        await expect(
            changedRegistry.execute(
                call("run_skill_script", {
                    name: "review-code",
                    resource_path: "scripts/demo.mjs",
                }),
                changedContext,
            ),
        ).resolves.toMatchObject({
            outcome: "error",
            content: expect.stringContaining("changed after approval"),
        });
        expect(changedExecution.executor.execute).not.toHaveBeenCalled();
    });

    it("rejects non-script paths, unsupported extensions, and binary scripts", async () => {
        const { skills, skillPath } = await scriptCatalog();
        await writeFile(path.join(skillPath, "scripts", "notes.txt"), "notes");
        await writeFile(path.join(skillPath, "scripts", "binary.mjs"), Buffer.from([0, 1, 2]));
        const execution = executionDependencies();
        const registry = registryFor(createSkillToolSet(skills, { script_execution: execution }));
        const context = eventContext().context;
        await registry.execute(call("read_skill", { name: "review-code" }), context);

        for (const resource_path of [
            "references/checklist.md",
            "scripts/notes.txt",
            "scripts/binary.mjs",
            "../scripts/demo.mjs",
        ]) {
            await expect(
                registry.execute(
                    call("run_skill_script", { name: "review-code", resource_path }),
                    context,
                ),
            ).resolves.toMatchObject({ outcome: "error", is_error: true });
        }
        expect(execution.request_approval).not.toHaveBeenCalled();
        expect(execution.executor.execute).not.toHaveBeenCalled();
    });
});
