import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { SkillValidationError } from "./manifest.js";
import type {
    DiscoveredSkill,
    LoadedSkillResource,
    SkillResource,
    SkillResourceKind,
} from "./types.js";

const resourceRoots = new Map<string, SkillResourceKind>([
    ["assets", "asset"],
    ["references", "reference"],
    ["scripts", "script"],
]);

export interface SkillResourceOptions {
    signal?: AbortSignal;
    max_files?: number;
    max_read_bytes?: number;
}

const defaultMaxFiles = 256;
const defaultMaxReadBytes = 256 * 1_024;

function throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new DOMException("Skill resource access was cancelled", "AbortError");
    }
}

function isWithin(rootPath: string, candidatePath: string): boolean {
    const relative = path.relative(rootPath, candidatePath);
    return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved <= 0) {
        throw new RangeError(`${label} must be a positive safe integer`);
    }
    return resolved;
}

async function validatedSkillRoot(skill: DiscoveredSkill, signal?: AbortSignal): Promise<string> {
    throwIfCancelled(signal);
    const skillStat = await lstat(skill.skill_path);
    throwIfCancelled(signal);
    if (!skillStat.isDirectory() || skillStat.isSymbolicLink()) {
        throw new SkillValidationError("skill directory must remain a regular directory");
    }
    if (
        skillStat.dev !== skill.directory_identity.device ||
        skillStat.ino !== skill.directory_identity.inode ||
        skillStat.birthtimeMs !== skill.directory_identity.birthtime_ms
    ) {
        throw new SkillValidationError("skill directory was replaced after discovery");
    }
    const resolvedRoot = await realpath(skill.root_path);
    const resolvedSkill = await realpath(skill.skill_path);
    throwIfCancelled(signal);
    if (!isWithin(resolvedRoot, resolvedSkill)) {
        throw new SkillValidationError("skill directory resolves outside its discovery root");
    }
    return resolvedSkill;
}

function parseResourcePath(resourcePath: string): { segments: string[]; kind: SkillResourceKind } {
    if (resourcePath === "" || resourcePath.includes("\\") || path.posix.isAbsolute(resourcePath)) {
        throw new SkillValidationError("resource path must be a relative POSIX path");
    }
    const segments = resourcePath.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
        throw new SkillValidationError("resource path contains an unsafe segment");
    }
    const kind = resourceRoots.get(segments[0] ?? "");
    if (kind === undefined || segments.length < 2) {
        throw new SkillValidationError(
            "resource path must identify a file under assets, references, or scripts",
        );
    }
    return { segments, kind };
}

async function rejectLinkedComponents(
    skillRoot: string,
    segments: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    let current = skillRoot;
    for (const segment of segments) {
        throwIfCancelled(signal);
        current = path.join(current, segment);
        const stat = await lstat(current);
        if (stat.isSymbolicLink()) {
            throw new SkillValidationError("skill resources cannot contain symbolic links");
        }
    }
}

function posixPath(segments: readonly string[]): string {
    return segments.join("/");
}

/** Inventory metadata without admitting resource bodies into model context. */
export async function listSkillResources(
    skill: DiscoveredSkill,
    options: SkillResourceOptions = {},
): Promise<SkillResource[]> {
    const maxFiles = positiveInteger(options.max_files, defaultMaxFiles, "max_files");
    const skillRoot = await validatedSkillRoot(skill, options.signal);
    const resources: SkillResource[] = [];

    const visit = async (segments: string[], kind: SkillResourceKind): Promise<void> => {
        throwIfCancelled(options.signal);
        const directoryPath = path.join(skillRoot, ...segments);
        await rejectLinkedComponents(skillRoot, segments, options.signal);
        const resolvedDirectory = await realpath(directoryPath);
        if (!isWithin(skillRoot, resolvedDirectory)) {
            throw new SkillValidationError(
                `skill resource directory resolves outside its skill: ${posixPath(segments)}`,
            );
        }
        const entries = await readdir(directoryPath, { withFileTypes: true, encoding: "utf8" });
        for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
            throwIfCancelled(options.signal);
            const entrySegments = [...segments, entry.name];
            const entryPath = path.join(skillRoot, ...entrySegments);
            if (entry.isSymbolicLink()) {
                throw new SkillValidationError(
                    `skill resource is a symbolic link: ${posixPath(entrySegments)}`,
                );
            }
            if (entry.isDirectory()) {
                await visit(entrySegments, kind);
                continue;
            }
            if (!entry.isFile()) {
                throw new SkillValidationError(
                    `skill resource is not a regular file: ${posixPath(entrySegments)}`,
                );
            }
            const stat = await lstat(entryPath);
            if (!stat.isFile() || stat.isSymbolicLink()) {
                throw new SkillValidationError(
                    `skill resource changed during inventory: ${posixPath(entrySegments)}`,
                );
            }
            const resolvedEntry = await realpath(entryPath);
            if (!isWithin(skillRoot, resolvedEntry)) {
                throw new SkillValidationError(
                    `skill resource resolves outside its skill: ${posixPath(entrySegments)}`,
                );
            }
            resources.push({
                resource_path: posixPath(entrySegments),
                kind,
                size_bytes: stat.size,
            });
            if (resources.length > maxFiles) {
                throw new SkillValidationError(
                    `skill resource inventory exceeds ${maxFiles} files`,
                );
            }
        }
    };

    for (const [rootName, kind] of resourceRoots) {
        const rootPath = path.join(skillRoot, rootName);
        try {
            const stat = await lstat(rootPath);
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
                throw new SkillValidationError(`${rootName} must be a regular directory`);
            }
            await visit([rootName], kind);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
        }
    }
    return resources.sort((left, right) => left.resource_path.localeCompare(right.resource_path));
}

/** Read one bounded resource after revalidating every filesystem component. */
export async function readSkillResource(
    skill: DiscoveredSkill,
    resourcePath: string,
    options: SkillResourceOptions = {},
): Promise<LoadedSkillResource> {
    const maxReadBytes = positiveInteger(
        options.max_read_bytes,
        defaultMaxReadBytes,
        "max_read_bytes",
    );
    const { segments, kind } = parseResourcePath(resourcePath);
    const skillRoot = await validatedSkillRoot(skill, options.signal);
    await rejectLinkedComponents(skillRoot, segments, options.signal);
    const candidatePath = path.join(skillRoot, ...segments);
    const handle = await open(candidatePath, "r");
    try {
        const openedStat = await handle.stat();
        const resolvedPath = await realpath(candidatePath);
        throwIfCancelled(options.signal);
        if (!isWithin(skillRoot, resolvedPath)) {
            throw new SkillValidationError("skill resource resolves outside its skill directory");
        }
        const canonicalStat = await lstat(resolvedPath);
        if (!canonicalStat.isFile() || canonicalStat.isSymbolicLink()) {
            throw new SkillValidationError("skill resource must be a regular file");
        }
        if (
            openedStat.ino !== canonicalStat.ino ||
            openedStat.birthtimeMs !== canonicalStat.birthtimeMs
        ) {
            throw new SkillValidationError("skill resource changed while it was being opened");
        }
        const metadata: SkillResource = {
            resource_path: posixPath(segments),
            kind,
            size_bytes: openedStat.size,
        };
        if (openedStat.size > maxReadBytes) {
            throw new SkillValidationError(`skill resource exceeds ${maxReadBytes} bytes`);
        }
        const bytes = await handle.readFile({ signal: options.signal });
        throwIfCancelled(options.signal);
        if (bytes.length > maxReadBytes) {
            throw new SkillValidationError(`skill resource exceeds ${maxReadBytes} bytes`);
        }
        if (bytes.includes(0)) return { ...metadata, encoding: "binary" };
        try {
            return {
                ...metadata,
                encoding: "utf8",
                content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            };
        } catch {
            return { ...metadata, encoding: "binary" };
        }
    } finally {
        await handle.close();
    }
}
