import { parse } from "yaml";

import type { SkillManifest } from "./types.js";

const allowedFields = new Set([
    "name",
    "description",
    "license",
    "compatibility",
    "metadata",
    "allowed-tools",
]);

export class SkillValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SkillValidationError";
    }
}

interface ParsedSkillDocument {
    manifest: SkillManifest;
    instructions: string;
}

function parseFrontmatter(frontmatter: string, directoryName?: string): SkillManifest {
    let rawManifest: unknown;
    try {
        rawManifest = parse(frontmatter);
    } catch (error) {
        throw new SkillValidationError(
            `invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    return validateSkillManifest(rawManifest, directoryName);
}

function fail(message: string): never {
    throw new SkillValidationError(message);
}

function splitDocument(source: string): { frontmatter: string; instructions: string } {
    const normalized = source.replace(/^\uFEFF/, "");
    const lines = normalized.split(/\r?\n/);
    if (lines[0] !== "---") fail("SKILL.md must start with YAML frontmatter");
    const closingIndex = lines.findIndex((line, index) => index > 0 && line === "---");
    if (closingIndex === -1) fail("SKILL.md frontmatter is missing its closing delimiter");
    return {
        frontmatter: lines.slice(1, closingIndex).join("\n"),
        instructions: lines
            .slice(closingIndex + 1)
            .join("\n")
            .replace(/^\n/, ""),
    };
}

function object(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return fail(`${label} must be a mapping`);
    }
    return value as Record<string, unknown>;
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
    const field = value[key];
    if (field === undefined) return undefined;
    if (typeof field !== "string") fail(`${key} must be a string`);
    return field;
}

function assertJsonCompatible(value: unknown, path: string): void {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
    ) {
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((entry, index) => {
            assertJsonCompatible(entry, `${path}[${index}]`);
        });
        return;
    }
    if (typeof value === "object") {
        for (const [key, entry] of Object.entries(value)) {
            assertJsonCompatible(entry, `${path}.${key}`);
        }
        return;
    }
    fail(`${path} must contain only JSON-compatible values`);
}

export function validateSkillManifest(rawManifest: unknown, directoryName?: string): SkillManifest {
    const raw = object(rawManifest, "frontmatter");
    const unexpected = Object.keys(raw).filter((key) => !allowedFields.has(key));
    if (unexpected.length > 0) fail(`unsupported frontmatter field: ${unexpected.sort()[0]}`);

    const name = optionalString(raw, "name") ?? fail("name is required");
    if (name.length === 0 || name.length > 64) fail("name must contain 1-64 characters");
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        fail("name must use lowercase letters, numbers, and single hyphens");
    }
    if (directoryName !== undefined && name !== directoryName) {
        fail(`name '${name}' must match parent directory '${directoryName}'`);
    }

    const description = optionalString(raw, "description") ?? fail("description is required");
    if (description.length === 0 || description.length > 1_024) {
        fail("description must contain 1-1024 characters");
    }
    const compatibility = optionalString(raw, "compatibility");
    if (compatibility !== undefined && (compatibility.length === 0 || compatibility.length > 500)) {
        fail("compatibility must contain 1-500 characters");
    }
    const allowedTools = optionalString(raw, "allowed-tools");
    if (allowedTools !== undefined && allowedTools.trim() === "") {
        fail("allowed-tools must not be empty");
    }
    const metadata = raw.metadata === undefined ? undefined : object(raw.metadata, "metadata");
    if (metadata !== undefined) assertJsonCompatible(metadata, "metadata");

    return {
        name,
        description,
        ...(optionalString(raw, "license") === undefined
            ? {}
            : { license: optionalString(raw, "license") }),
        ...(compatibility === undefined ? {} : { compatibility }),
        ...(metadata === undefined ? {} : { metadata }),
        ...(allowedTools === undefined ? {} : { allowed_tools: allowedTools }),
    };
}

export function parseSkillDocument(source: string, directoryName?: string): ParsedSkillDocument {
    const { frontmatter, instructions } = splitDocument(source);
    return { manifest: parseFrontmatter(frontmatter, directoryName), instructions };
}

/** Parse the discovery layer without retaining the Markdown instruction body. */
export function parseSkillMetadata(source: string, directoryName?: string): SkillManifest {
    return parseFrontmatter(splitDocument(source).frontmatter, directoryName);
}
