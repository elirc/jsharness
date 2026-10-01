import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

export class WorkspaceEscapeError extends Error {
    readonly workspace_root: string;
    readonly candidate: string;

    constructor(workspace_root: string, candidate: string) {
        super(
            `path ${JSON.stringify(candidate)} escapes workspace root ${JSON.stringify(workspace_root)}`,
        );
        this.name = "WorkspaceEscapeError";
        this.workspace_root = workspace_root;
        this.candidate = candidate;
    }
}

export class WorkspaceWriteSymlinkError extends Error {
    constructor(readonly candidate: string) {
        super(`refusing to write through symbolic link: ${JSON.stringify(candidate)}`);
        this.name = "WorkspaceWriteSymlinkError";
    }
}

export class WorkspaceSymlinkError extends Error {
    constructor(readonly candidate: string) {
        super(`refusing to access path through symbolic link: ${JSON.stringify(candidate)}`);
        this.name = "WorkspaceSymlinkError";
    }
}

export interface WorkspaceWriteTarget {
    canonical_path: string;
    canonical_root: string;
    exists: boolean;
    relative_path: string;
}

function isContained(canonical_root: string, canonical_candidate: string): boolean {
    const relative = path.relative(canonical_root, canonical_candidate);
    return (
        relative === "" ||
        (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    );
}

function requireContained(canonical_root: string, canonical_candidate: string): void {
    if (!isContained(canonical_root, canonical_candidate)) {
        throw new WorkspaceEscapeError(canonical_root, canonical_candidate);
    }
}

export async function ensureWorkspaceContained(
    workspace_root: string,
    candidate: string,
): Promise<string> {
    const canonical_root = await realpath(workspace_root);
    const resolved_candidate = path.resolve(canonical_root, candidate);
    const canonical_candidate = await realpath(resolved_candidate);
    requireContained(canonical_root, canonical_candidate);
    return canonical_candidate;
}

export async function ensureWorkspaceContainedWithoutLinks(
    workspace_root: string,
    candidate: string,
): Promise<string> {
    const canonical_root = await realpath(workspace_root);
    const resolved_candidate = path.resolve(canonical_root, candidate);
    requireContained(canonical_root, resolved_candidate);

    const relative = path.relative(canonical_root, resolved_candidate);
    let cursor = canonical_root;
    for (const segment of relative.split(path.sep).filter((part) => part !== "")) {
        cursor = path.join(cursor, segment);
        if ((await lstat(cursor)).isSymbolicLink()) {
            throw new WorkspaceSymlinkError(candidate);
        }
    }

    const canonical_candidate = await realpath(cursor);
    requireContained(canonical_root, canonical_candidate);
    return canonical_candidate;
}

export async function resolveWorkspaceWriteTarget(
    workspace_root: string,
    candidate: string,
): Promise<WorkspaceWriteTarget> {
    const canonical_root = await realpath(workspace_root);
    const resolved_candidate = path.resolve(canonical_root, candidate);
    requireContained(canonical_root, resolved_candidate);
    if (resolved_candidate === canonical_root) {
        throw new Error("workspace root cannot be used as a file target");
    }

    const canonical_parent = await realpath(path.dirname(resolved_candidate));
    requireContained(canonical_root, canonical_parent);
    const canonical_path = path.join(canonical_parent, path.basename(resolved_candidate));
    requireContained(canonical_root, canonical_path);

    let exists = true;
    try {
        const details = await lstat(canonical_path);
        if (details.isSymbolicLink()) {
            throw new WorkspaceWriteSymlinkError(candidate);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
        exists = false;
    }

    return {
        canonical_path,
        canonical_root,
        exists,
        relative_path: path.relative(canonical_root, canonical_path).split(path.sep).join("/"),
    };
}
