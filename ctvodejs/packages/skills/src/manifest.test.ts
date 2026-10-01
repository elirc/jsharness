import { describe, expect, it } from "vitest";

import { parseSkillDocument, validateSkillManifest } from "./manifest.js";

describe("skill manifest", () => {
    it("parses current Agent Skills frontmatter and keeps instructions separate", () => {
        const parsed = parseSkillDocument(
            [
                "---",
                "name: code-review",
                "description: Review a change. Use when asked for code review.",
                "license: MIT",
                "compatibility: Requires git",
                "allowed-tools: Read Bash(git:*)",
                "metadata:",
                "  author: example",
                '  version: "1.0"',
                "---",
                "# Review workflow",
                "Inspect the diff.",
            ].join("\n"),
            "code-review",
        );

        expect(parsed.manifest).toEqual({
            name: "code-review",
            description: "Review a change. Use when asked for code review.",
            license: "MIT",
            compatibility: "Requires git",
            allowed_tools: "Read Bash(git:*)",
            metadata: { author: "example", version: "1.0" },
        });
        expect(parsed.instructions).toBe("# Review workflow\nInspect the diff.");
    });

    it.each([
        [{ description: "missing name" }, "name is required"],
        [{ name: "Bad_Name", description: "bad" }, "lowercase"],
        [{ name: "bad--name", description: "bad" }, "single hyphens"],
        [{ name: "good", description: "" }, "description"],
        [{ name: "good", description: "ok", compatibility: "" }, "compatibility"],
        [{ name: "good", description: "ok", "allowed-tools": "" }, "allowed-tools"],
        [{ name: "good", description: "ok", typo: true }, "unsupported"],
    ])("rejects an invalid manifest", (manifest, expected) => {
        expect(() => validateSkillManifest(manifest)).toThrow(expected as string);
    });

    it("requires the name to match its parent directory", () => {
        expect(() => validateSkillManifest({ name: "one", description: "valid" }, "two")).toThrow(
            "must match parent directory",
        );
    });
});
