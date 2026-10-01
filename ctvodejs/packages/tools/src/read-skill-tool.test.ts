import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { discoverSkills, loadSkill } from "@ctvodejs/skills";

import { createReadSkillTool } from "./read-skill-tool.js";
import { ToolRegistry } from "./registry.js";

const cleanupPaths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
    );
});

async function catalog() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-read-skill-"));
    cleanupPaths.push(root);
    for (const name of ["review-code", "write-tests"]) {
        const directory = path.join(root, name);
        await mkdir(directory);
        await writeFile(
            path.join(directory, "SKILL.md"),
            `---\nname: ${name}\ndescription: ${name} description\n---\n${name} instructions`,
        );
    }
    return await discoverSkills([{ path: root, scope: "repo" as const, precedence: 30 }]);
}

function call(name: string) {
    return {
        id: "call-skill",
        type: "function",
        function: { name: "read_skill", arguments: JSON.stringify({ name }) },
    };
}

describe("read_skill activation tool", () => {
    it("advertises exact catalog names and loads only after execution", async () => {
        const { skills } = await catalog();
        const loader = vi.fn(loadSkill);
        const tool = createReadSkillTool(skills, { load_skill: loader });
        const registry = new ToolRegistry().register(tool);

        expect(loader).not.toHaveBeenCalled();
        expect(tool.definition.function.parameters).toMatchObject({
            additionalProperties: false,
            required: ["name"],
            properties: { name: { enum: ["review-code", "write-tests"] } },
        });
        await expect(
            registry.execute(call("review-code"), { workspace_root: "." }),
        ).resolves.toEqual({
            content: "review-code instructions",
            is_error: false,
            outcome: "success",
            metadata: {
                skill_name: "review-code",
                scope: "repo",
                instruction_characters: 24,
            },
        });
        expect(loader).toHaveBeenCalledOnce();
        expect(loader.mock.calls[0]?.[0].manifest.name).toBe("review-code");
    });

    it("rejects arbitrary names without treating them as paths", async () => {
        const { skills } = await catalog();
        const loader = vi.fn(loadSkill);
        const registry = new ToolRegistry().register(
            createReadSkillTool(skills, { load_skill: loader }),
        );

        await expect(
            registry.execute(call("../../outside/SKILL.md"), { workspace_root: "." }),
        ).resolves.toMatchObject({ outcome: "invalid_tool", is_error: true });
        expect(loader).not.toHaveBeenCalled();
    });

    it("returns stale activation failures and cancellation as structured data", async () => {
        const { skills } = await catalog();
        const staleRegistry = new ToolRegistry().register(
            createReadSkillTool(skills, {
                load_skill: vi.fn().mockRejectedValue(new Error("skill directory changed")),
            }),
        );
        await expect(
            staleRegistry.execute(call("review-code"), { workspace_root: "." }),
        ).resolves.toMatchObject({
            outcome: "error",
            content: "Skill activation failed: skill directory changed",
        });

        const controller = new AbortController();
        controller.abort();
        await expect(
            staleRegistry.execute(call("review-code"), {
                workspace_root: ".",
                signal: controller.signal,
            }),
        ).resolves.toMatchObject({ outcome: "cancelled", is_error: true });
    });
});
