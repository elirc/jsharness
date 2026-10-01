import type { Dirent } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { parseSkillDocument, parseSkillMetadata, SkillValidationError } from "./manifest.js";
import type {
    DiscoveredSkill,
    LoadedSkill,
    SkillDiagnostic,
    SkillDiscoveryResult,
    SkillRoot,
} from "./types.js";

const metadataReadLimit = 64 * 1_024;
const chunkSize = 4 * 1_024;

function isWithin(rootPath: string, candidatePath: string): boolean {
    const relative = path.relative(rootPath, candidatePath);
    return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

async function readMetadataPrefix(manifestPath: string): Promise<string> {
    const handle = await open(manifestPath, "r");
    const decoder = new TextDecoder();
    let source = "";
    let offset = 0;
    try {
        while (offset < metadataReadLimit) {
            const buffer = new Uint8Array(Math.min(chunkSize, metadataReadLimit - offset));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
            source += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
            if (/^---\r?$/m.test(source.replace(/^---\r?\n/, ""))) break;
        }
        source += decoder.decode();
    } finally {
        await handle.close();
    }
    return source;
}

function diagnostic(
    code: SkillDiagnostic["code"],
    targetPath: string,
    error: unknown,
): SkillDiagnostic {
    return {
        code,
        path: targetPath,
        message: error instanceof Error ? error.message : String(error),
    };
}

export async function discoverSkills(roots: readonly SkillRoot[]): Promise<SkillDiscoveryResult> {
    const diagnostics: SkillDiagnostic[] = [];
    const skillsByName = new Map<string, DiscoveredSkill>();
    const orderedRoots = [...roots].sort(
        (left, right) => left.precedence - right.precedence || left.path.localeCompare(right.path),
    );

    for (const root of orderedRoots) {
        let resolvedRoot: string;
        let entries: Dirent<string>[];
        try {
            const rootStat = await lstat(root.path);
            if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
                diagnostics.push(
                    diagnostic("unsafe_path", root.path, "skill root must be a regular directory"),
                );
                continue;
            }
            resolvedRoot = await realpath(root.path);
            entries = await readdir(resolvedRoot, { withFileTypes: true, encoding: "utf8" });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            diagnostics.push(diagnostic("io_error", root.path, error));
            continue;
        }

        for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
            const skillPath = path.join(resolvedRoot, entry.name);
            const manifestPath = path.join(skillPath, "SKILL.md");
            if (entry.isSymbolicLink()) {
                diagnostics.push(
                    diagnostic(
                        "unsafe_path",
                        skillPath,
                        "symbolic-link skill directories are ignored",
                    ),
                );
                continue;
            }
            if (!entry.isDirectory()) continue;
            try {
                const skillStat = await lstat(skillPath);
                if (!skillStat.isDirectory() || skillStat.isSymbolicLink()) {
                    diagnostics.push(
                        diagnostic("unsafe_path", skillPath, "skill must be a regular directory"),
                    );
                    continue;
                }
                const manifestStat = await lstat(manifestPath);
                if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
                    diagnostics.push(
                        diagnostic("unsafe_path", manifestPath, "SKILL.md must be a regular file"),
                    );
                    continue;
                }
                const resolvedManifest = await realpath(manifestPath);
                if (!isWithin(resolvedRoot, resolvedManifest)) {
                    diagnostics.push(
                        diagnostic(
                            "unsafe_path",
                            manifestPath,
                            "SKILL.md resolves outside its root",
                        ),
                    );
                    continue;
                }
                const source = await readMetadataPrefix(resolvedManifest);
                const manifest = parseSkillMetadata(source, entry.name);
                const discovered: DiscoveredSkill = {
                    manifest,
                    root_path: resolvedRoot,
                    skill_path: skillPath,
                    manifest_path: resolvedManifest,
                    directory_identity: {
                        device: skillStat.dev,
                        inode: skillStat.ino,
                        birthtime_ms: skillStat.birthtimeMs,
                    },
                    scope: root.scope,
                    precedence: root.precedence,
                };
                const previous = skillsByName.get(manifest.name);
                if (previous === undefined || discovered.precedence > previous.precedence) {
                    if (previous !== undefined) {
                        diagnostics.push(
                            diagnostic(
                                "duplicate_name",
                                previous.manifest_path,
                                `skill '${manifest.name}' was replaced by ${resolvedManifest}`,
                            ),
                        );
                    }
                    skillsByName.set(manifest.name, discovered);
                } else {
                    diagnostics.push(
                        diagnostic(
                            "duplicate_name",
                            resolvedManifest,
                            `skill '${manifest.name}' is already provided by ${previous.manifest_path}`,
                        ),
                    );
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
                diagnostics.push(
                    diagnostic(
                        error instanceof SkillValidationError ? "invalid_manifest" : "io_error",
                        manifestPath,
                        error,
                    ),
                );
            }
        }
    }

    return {
        skills: [...skillsByName.values()].sort((left, right) =>
            left.manifest.name.localeCompare(right.manifest.name),
        ),
        diagnostics: diagnostics.sort(
            (left, right) =>
                left.path.localeCompare(right.path) || left.code.localeCompare(right.code),
        ),
    };
}

export interface LoadSkillOptions {
    signal?: AbortSignal;
}

function throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new DOMException("Skill activation was cancelled", "AbortError");
    }
}

export async function loadSkill(
    skill: DiscoveredSkill,
    options: LoadSkillOptions = {},
): Promise<LoadedSkill> {
    throwIfCancelled(options.signal);
    const skillStat = await lstat(skill.skill_path);
    throwIfCancelled(options.signal);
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
    const skillRoot = await realpath(skill.skill_path);
    throwIfCancelled(options.signal);
    if (!isWithin(skill.root_path, skillRoot)) {
        throw new SkillValidationError("skill directory resolves outside its discovery root");
    }
    const manifestStat = await lstat(skill.manifest_path);
    throwIfCancelled(options.signal);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
        throw new SkillValidationError("SKILL.md must remain a regular file during activation");
    }
    const resolvedManifest = await realpath(skill.manifest_path);
    throwIfCancelled(options.signal);
    if (!isWithin(skillRoot, resolvedManifest)) {
        throw new SkillValidationError("SKILL.md resolves outside its skill directory");
    }
    const source = await readFile(resolvedManifest, { encoding: "utf8", signal: options.signal });
    throwIfCancelled(options.signal);
    const { manifest, instructions } = parseSkillDocument(source, path.basename(skillRoot));
    return { ...skill, manifest, instructions };
}
