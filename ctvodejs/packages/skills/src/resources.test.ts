import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { discoverSkills } from "./discovery.js";
import { listSkillResources, readSkillResource } from "./resources.js";

const cleanupPaths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
    );
});

async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-skill-resources-"));
    cleanupPaths.push(root);
    const skillPath = path.join(root, "review-code");
    await mkdir(path.join(skillPath, "references", "nested"), { recursive: true });
    await mkdir(path.join(skillPath, "scripts"));
    await mkdir(path.join(skillPath, "assets"));
    await writeFile(
        path.join(skillPath, "SKILL.md"),
        "---\nname: review-code\ndescription: Review code\n---\nRead references/checklist.md",
    );
    await writeFile(path.join(skillPath, "references", "checklist.md"), "Check correctness.\n");
    await writeFile(path.join(skillPath, "references", "nested", "notes.txt"), "Nested notes");
    await writeFile(path.join(skillPath, "scripts", "review.mjs"), "console.log('review')\n");
    await writeFile(path.join(skillPath, "assets", "logo.png"), Buffer.from([0, 1, 2, 3]));
    const discovery = await discoverSkills([{ path: root, scope: "repo", precedence: 30 }]);
    return { root, skillPath, skill: discovery.skills[0] as (typeof discovery.skills)[number] };
}

describe("skill resources", () => {
    it("inventories deterministic metadata without reading bodies", async () => {
        const { skill } = await fixture();

        await expect(listSkillResources(skill)).resolves.toEqual([
            { resource_path: "assets/logo.png", kind: "asset", size_bytes: 4 },
            { resource_path: "references/checklist.md", kind: "reference", size_bytes: 19 },
            { resource_path: "references/nested/notes.txt", kind: "reference", size_bytes: 12 },
            { resource_path: "scripts/review.mjs", kind: "script", size_bytes: 22 },
        ]);
    });

    it("reads UTF-8 resources and returns binary assets as metadata only", async () => {
        const { skill } = await fixture();

        await expect(readSkillResource(skill, "references/checklist.md")).resolves.toEqual({
            resource_path: "references/checklist.md",
            kind: "reference",
            size_bytes: 19,
            encoding: "utf8",
            content: "Check correctness.\n",
        });
        await expect(readSkillResource(skill, "assets/logo.png")).resolves.toEqual({
            resource_path: "assets/logo.png",
            kind: "asset",
            size_bytes: 4,
            encoding: "binary",
        });
    });

    it("rejects traversal, absolute paths, backslashes, and oversized reads", async () => {
        const { skill } = await fixture();

        for (const unsafePath of [
            "../SKILL.md",
            "references/../../SKILL.md",
            "/references/checklist.md",
            "references\\checklist.md",
            "SKILL.md",
        ]) {
            await expect(readSkillResource(skill, unsafePath)).rejects.toThrow(/resource path/);
        }
        await expect(
            readSkillResource(skill, "references/checklist.md", { max_read_bytes: 4 }),
        ).rejects.toThrow("exceeds 4 bytes");
        await expect(listSkillResources(skill, { max_files: 2 })).rejects.toThrow(
            "inventory exceeds 2 files",
        );
    });

    it("rejects linked entries and a skill directory replaced after discovery", async () => {
        const { root, skillPath, skill } = await fixture();
        const outside = path.join(root, "outside");
        await mkdir(outside);
        await writeFile(path.join(outside, "secret.txt"), "outside");
        await symlink(
            outside,
            path.join(skillPath, "references", "escape"),
            process.platform === "win32" ? "junction" : "dir",
        );

        await expect(listSkillResources(skill)).rejects.toThrow("symbolic link");
        await expect(readSkillResource(skill, "references/escape/secret.txt")).rejects.toThrow(
            "symbolic links",
        );

        await rm(skillPath, { recursive: true });
        await mkdir(skillPath);
        await writeFile(path.join(skillPath, "SKILL.md"), "replacement");
        await expect(listSkillResources(skill)).rejects.toThrow("replaced after discovery");
    });

    it("honors cancellation before inventory or reads", async () => {
        const { skill } = await fixture();
        const controller = new AbortController();
        controller.abort();

        await expect(
            listSkillResources(skill, { signal: controller.signal }),
        ).rejects.toMatchObject({ name: "AbortError" });
        await expect(
            readSkillResource(skill, "references/checklist.md", { signal: controller.signal }),
        ).rejects.toMatchObject({ name: "AbortError" });
    });
});
