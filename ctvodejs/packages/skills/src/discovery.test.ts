import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { discoverSkills, loadSkill } from "./discovery.js";
import type { SkillScope } from "./types.js";

const cleanupPaths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
    );
});

async function temporaryDirectory(prefix: string): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), prefix));
    cleanupPaths.push(directory);
    return directory;
}

async function writeSkill(
    root: string,
    name: string,
    description: string,
    instructions = "Follow the workflow.",
): Promise<string> {
    const directory = path.join(root, name);
    await mkdir(directory, { recursive: true });
    await writeFile(
        path.join(directory, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${description}\n---\n${instructions}`,
    );
    return directory;
}

function root(rootPath: string, scope: SkillScope, precedence: number) {
    return { path: rootPath, scope, precedence };
}

describe("skill discovery and activation boundary", () => {
    it("discovers metadata deterministically and loads instructions only on activation", async () => {
        const skillsRoot = await temporaryDirectory("ctvodejs-skills-");
        await writeSkill(skillsRoot, "z-last", "Last skill", "Z instructions");
        await writeSkill(
            skillsRoot,
            "a-first",
            "First skill",
            `A instructions\n${"large body\n".repeat(10_000)}`,
        );

        const discovered = await discoverSkills([root(skillsRoot, "repo", 30)]);

        expect(discovered.diagnostics).toEqual([]);
        expect(discovered.skills.map((skill) => skill.manifest.name)).toEqual([
            "a-first",
            "z-last",
        ]);
        expect(discovered.skills[0]).not.toHaveProperty("instructions");
        const loaded = await loadSkill(discovered.skills[0] as (typeof discovered.skills)[number]);
        expect(loaded.instructions).toContain("A instructions");
        expect(loaded.instructions.length).toBeGreaterThan(64 * 1_024);
    });

    it("keeps valid siblings while reporting malformed manifests", async () => {
        const skillsRoot = await temporaryDirectory("ctvodejs-skills-");
        await writeSkill(skillsRoot, "valid", "Valid skill");
        const invalidDirectory = path.join(skillsRoot, "invalid");
        await mkdir(invalidDirectory);
        await writeFile(path.join(invalidDirectory, "SKILL.md"), "---\nname: INVALID\n---\n");

        const result = await discoverSkills([root(skillsRoot, "repo", 30)]);

        expect(result.skills.map((skill) => skill.manifest.name)).toEqual(["valid"]);
        expect(result.diagnostics).toMatchObject([
            { code: "invalid_manifest", path: path.join(invalidDirectory, "SKILL.md") },
        ]);
    });

    it("uses explicit precedence for duplicate names", async () => {
        const userRoot = await temporaryDirectory("ctvodejs-user-skills-");
        const repoRoot = await temporaryDirectory("ctvodejs-repo-skills-");
        await writeSkill(userRoot, "shared", "User description");
        await writeSkill(repoRoot, "shared", "Repo description");

        const result = await discoverSkills([
            root(repoRoot, "repo", 30),
            root(userRoot, "user", 20),
        ]);

        expect(result.skills).toMatchObject([
            { manifest: { name: "shared", description: "Repo description" }, scope: "repo" },
        ]);
        expect(result.diagnostics).toMatchObject([{ code: "duplicate_name" }]);
    });

    it("does not traverse symbolic-link or junction skill directories", async () => {
        const skillsRoot = await temporaryDirectory("ctvodejs-skills-");
        const outsideRoot = await temporaryDirectory("ctvodejs-outside-");
        const outsideSkill = await writeSkill(outsideRoot, "escaped", "Must not load");
        await symlink(
            outsideSkill,
            path.join(skillsRoot, "escaped"),
            process.platform === "win32" ? "junction" : "dir",
        );

        const result = await discoverSkills([root(skillsRoot, "repo", 30)]);

        expect(result.skills).toEqual([]);
        expect(result.diagnostics).toMatchObject([{ code: "unsafe_path" }]);
    });

    it("rejects a directory replaced by a junction after discovery", async () => {
        const skillsRoot = await temporaryDirectory("ctvodejs-skills-");
        const outsideRoot = await temporaryDirectory("ctvodejs-outside-");
        const skillPath = await writeSkill(skillsRoot, "replaceable", "Original skill");
        const result = await discoverSkills([root(skillsRoot, "repo", 30)]);
        const discovered = result.skills[0] as (typeof result.skills)[number];
        await rm(skillPath, { recursive: true });
        const outsideSkill = await writeSkill(outsideRoot, "replaceable", "Escaped skill");
        await symlink(outsideSkill, skillPath, process.platform === "win32" ? "junction" : "dir");

        await expect(loadSkill(discovered)).rejects.toThrow("regular directory");
    });

    it("honors cancellation before loading an instruction body", async () => {
        const skillsRoot = await temporaryDirectory("ctvodejs-skills-");
        await writeSkill(skillsRoot, "cancelled", "Cancelled skill", "SECRET SKILL BODY");
        const result = await discoverSkills([root(skillsRoot, "repo", 30)]);
        const discovered = result.skills[0] as (typeof result.skills)[number];
        const controller = new AbortController();
        controller.abort();

        await expect(loadSkill(discovered, { signal: controller.signal })).rejects.toMatchObject({
            name: "AbortError",
        });
    });
});
