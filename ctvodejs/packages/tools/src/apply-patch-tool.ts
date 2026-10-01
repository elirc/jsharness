import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import type { PatchChangeKind, PermissionDecision, ThreadEvent } from "@ctvodejs/exec-events";
import type { PolicyDecision } from "@ctvodejs/safety";
import { resolveWorkspaceWriteTarget, WorkspaceWriteSymlinkError } from "@ctvodejs/safety";

import {
    hard_max_patch_bytes,
    parsePatch,
    patchSourceFromArguments,
    renderUpdatedContent,
    type PatchOperation,
} from "./apply-patch.js";
import type { RegisteredTool, ToolContext, ToolExecutionResult } from "./registry.js";

const permission_decisions = new Set<PermissionDecision>([
    "allow",
    "cancelled",
    "deny",
    "followup",
]);

interface FileSnapshot {
    bytes: number;
    content: string | null;
    exists: boolean;
    mode: number;
    sha256: string | null;
}

export interface PatchFilePreview {
    after_bytes: number;
    after_content: string | null;
    after_sha256: string | null;
    before_bytes: number;
    before_content: string | null;
    before_sha256: string | null;
    kind: PatchChangeKind;
    path: string;
}

export interface ApplyPatchApprovalRequest {
    previews: PatchFilePreview[];
    reason: string;
    risk: PolicyDecision["risk"];
    tool_name: "apply_patch";
}

export interface ApplyPatchPolicy {
    evaluate(previews: readonly PatchFilePreview[]): PolicyDecision;
}

export class DefaultApplyPatchPolicy implements ApplyPatchPolicy {
    evaluate(previews: readonly PatchFilePreview[]): PolicyDecision {
        return {
            outcome: "needs_approval",
            reason: `applying ${previews.length} file change${previews.length === 1 ? "" : "s"} requires explicit approval`,
            risk: "filesystem",
        };
    }
}

export type ApplyPatchApprovalResolver = (
    request: ApplyPatchApprovalRequest,
    options: { signal?: AbortSignal },
) => Promise<PermissionDecision>;

export interface ApplyPatchToolDependencies {
    before_commit_step?: (index: number, path: string) => Promise<void> | void;
    id_factory?: () => string;
    now?: () => number;
    policy?: ApplyPatchPolicy;
    request_approval: ApplyPatchApprovalResolver;
}

interface ResolvedPathState {
    canonical_path: string;
    relative_path: string;
    requested_path: string;
    snapshot: FileSnapshot;
}

interface PlannedMutation {
    after: Buffer | null;
    change_kind: PatchChangeKind;
    destination: ResolvedPathState;
    source: ResolvedPathState;
}

interface StagedMutation {
    backup_path?: string;
    committed: boolean;
    mutation: PlannedMutation;
    staged_path?: string;
}

class StalePatchPreviewError extends Error {
    constructor(readonly path: string) {
        super(`file changed after patch preview: ${path}`);
        this.name = "StalePatchPreviewError";
    }
}

function hash(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function decodeUtf8(buffer: Buffer, requested_path: string): string {
    if (buffer.includes(0)) {
        throw new TypeError(`binary file is not supported: ${requested_path}`);
    }
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
        throw new TypeError(`file is not valid UTF-8: ${requested_path}`);
    }
}

async function snapshot(canonical_path: string, requested_path: string): Promise<FileSnapshot> {
    try {
        const details = await lstat(canonical_path);
        if (details.isSymbolicLink()) {
            throw new WorkspaceWriteSymlinkError(requested_path);
        }
        if (!details.isFile()) {
            throw new TypeError(`not a regular file: ${requested_path}`);
        }
        if (details.size > hard_max_patch_bytes) {
            throw new RangeError(
                `file must not exceed ${hard_max_patch_bytes} bytes: ${requested_path}`,
            );
        }
        const no_follow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
        const handle = await open(canonical_path, constants.O_RDONLY | no_follow);
        try {
            const bytes = await handle.readFile();
            const handle_details = await handle.stat();
            return {
                bytes: bytes.byteLength,
                content: decodeUtf8(bytes, requested_path),
                exists: true,
                mode: handle_details.mode & 0o777,
                sha256: hash(bytes),
            };
        } finally {
            await handle.close();
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
        return { bytes: 0, content: null, exists: false, mode: 0o666, sha256: null };
    }
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
    return left.exists === right.exists && left.sha256 === right.sha256;
}

function validateRelativePath(value: string): void {
    const normalized = value.replaceAll("\\", "/");
    if (
        path.isAbsolute(value) ||
        path.win32.isAbsolute(value) ||
        normalized.split("/").some((part) => part === "..")
    ) {
        throw new TypeError(`patch path must be workspace-relative without traversal: ${value}`);
    }
}

function operationPaths(operation: PatchOperation): string[] {
    if (
        operation.type === "update" &&
        operation.move_to !== undefined &&
        operation.move_to !== operation.path
    ) {
        return [operation.path, operation.move_to];
    }
    return [operation.path];
}

async function resolveStates(
    operations: readonly PatchOperation[],
    workspace_root: string,
): Promise<Map<string, ResolvedPathState>> {
    const requested_paths = operations
        .flatMap(operationPaths)
        .sort((left, right) => left.localeCompare(right));
    const unique_paths = [...new Set(requested_paths)];
    if (unique_paths.length !== requested_paths.length) {
        throw new TypeError(
            "patch paths conflict: each source and destination may appear only once",
        );
    }

    const states = new Map<string, ResolvedPathState>();
    const canonical_keys = new Set<string>();
    for (const requested_path of unique_paths) {
        validateRelativePath(requested_path);
        const target = await resolveWorkspaceWriteTarget(workspace_root, requested_path);
        const canonical_key =
            process.platform === "win32"
                ? target.canonical_path.toLowerCase()
                : target.canonical_path;
        if (canonical_keys.has(canonical_key)) {
            throw new TypeError(`patch paths resolve to the same file: ${requested_path}`);
        }
        canonical_keys.add(canonical_key);
        states.set(requested_path, {
            canonical_path: target.canonical_path,
            relative_path: target.relative_path,
            requested_path,
            snapshot: await snapshot(target.canonical_path, requested_path),
        });
    }
    return states;
}

function stateFor(
    states: Map<string, ResolvedPathState>,
    requested_path: string,
): ResolvedPathState {
    const value = states.get(requested_path);
    if (value === undefined) {
        throw new Error(`internal error: unresolved patch path ${requested_path}`);
    }
    return value;
}

function contentBuffer(content: string, requested_path: string): Buffer {
    const bytes = Buffer.from(content, "utf8");
    if (bytes.byteLength > hard_max_patch_bytes) {
        throw new RangeError(
            `patched file must not exceed ${hard_max_patch_bytes} bytes: ${requested_path}`,
        );
    }
    return bytes;
}

function planMutations(
    operations: readonly PatchOperation[],
    states: Map<string, ResolvedPathState>,
): PlannedMutation[] {
    return operations.map((operation) => {
        const source = stateFor(states, operation.path);
        if (operation.type === "add") {
            if (source.snapshot.exists) {
                throw new TypeError(`add target already exists: ${operation.path}`);
            }
            return {
                after: contentBuffer(operation.content, operation.path),
                change_kind: "add",
                destination: source,
                source,
            };
        }
        if (!source.snapshot.exists || source.snapshot.content === null) {
            throw new TypeError(`source file does not exist: ${operation.path}`);
        }
        if (operation.type === "delete") {
            return { after: null, change_kind: "delete", destination: source, source };
        }
        const destination = stateFor(states, operation.move_to ?? operation.path);
        if (destination !== source && destination.snapshot.exists) {
            throw new TypeError(`move destination already exists: ${destination.requested_path}`);
        }
        const content = renderUpdatedContent(
            source.snapshot.content,
            operation.hunks,
            operation.path,
        );
        return {
            after: contentBuffer(content, destination.requested_path),
            change_kind: "update",
            destination,
            source,
        };
    });
}

function previewsFor(mutations: readonly PlannedMutation[]): PatchFilePreview[] {
    const previews: PatchFilePreview[] = [];
    for (const mutation of mutations) {
        if (mutation.source !== mutation.destination) {
            previews.push({
                path: mutation.source.relative_path,
                kind: "delete",
                before_bytes: mutation.source.snapshot.bytes,
                after_bytes: 0,
                before_sha256: mutation.source.snapshot.sha256,
                after_sha256: null,
                before_content: mutation.source.snapshot.content,
                after_content: null,
            });
        }
        previews.push({
            path: mutation.destination.relative_path,
            kind: mutation.source !== mutation.destination ? "add" : mutation.change_kind,
            before_bytes: mutation.destination.snapshot.bytes,
            after_bytes: mutation.after?.byteLength ?? 0,
            before_sha256: mutation.destination.snapshot.sha256,
            after_sha256: mutation.after === null ? null : hash(mutation.after),
            before_content: mutation.destination.snapshot.content,
            after_content:
                mutation.after === null
                    ? null
                    : decodeUtf8(mutation.after, mutation.destination.requested_path),
        });
    }
    return previews.sort((left, right) => left.path.localeCompare(right.path));
}

async function emit(context: ToolContext, event: ThreadEvent): Promise<void> {
    if (context.emit === undefined) {
        throw new Error("apply_patch requires a persisted event sink");
    }
    await context.emit(event);
}

function permissionOutcome(
    decision: Exclude<PermissionDecision, "allow">,
    detail?: string,
): ToolExecutionResult {
    return {
        content: detail ?? `Patch ${decision}.`,
        is_error: true,
        outcome:
            decision === "deny"
                ? "permission_rejected"
                : decision === "followup"
                  ? "followup"
                  : "permission_cancelled",
        metadata: { decision },
    };
}

async function resolveApproval(
    dependencies: ApplyPatchToolDependencies,
    previews: PatchFilePreview[],
    policy: PolicyDecision,
    context: ToolContext,
): Promise<"allow" | ToolExecutionResult> {
    if (policy.outcome === "allow") {
        return "allow";
    }
    if (policy.outcome === "forbidden") {
        return {
            content: policy.reason,
            is_error: true,
            outcome: "error",
            metadata: { policy_outcome: policy.outcome, risk: policy.risk },
        };
    }
    await emit(context, { type: "permission.requested", tool_name: "apply_patch" });
    const now = dependencies.now ?? (() => performance.now());
    const started_at = now();
    let decision: PermissionDecision = "cancelled";
    let resolver_error: string | undefined;
    if (!context.signal?.aborted) {
        try {
            decision = await dependencies.request_approval(
                { tool_name: "apply_patch", previews, reason: policy.reason, risk: policy.risk },
                { signal: context.signal },
            );
            if (!permission_decisions.has(decision)) {
                resolver_error = `approval resolver returned an invalid decision: ${String(decision)}`;
                decision = "cancelled";
            } else if (context.signal?.aborted) {
                decision = "cancelled";
            }
        } catch (error) {
            resolver_error = error instanceof Error ? error.message : String(error);
            decision = "cancelled";
        }
    }
    await emit(context, {
        type: "permission.resolved",
        tool_name: "apply_patch",
        decision,
        wait_ms: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(now() - started_at))),
    });
    return decision === "allow"
        ? "allow"
        : permissionOutcome(
              decision,
              resolver_error === undefined
                  ? undefined
                  : `Approval resolution failed safely: ${resolver_error}`,
          );
}

async function revalidate(
    states: Map<string, ResolvedPathState>,
    workspace_root: string,
): Promise<void> {
    for (const state of states.values()) {
        const target = await resolveWorkspaceWriteTarget(workspace_root, state.requested_path);
        const current = await snapshot(target.canonical_path, state.requested_path);
        if (
            target.canonical_path !== state.canonical_path ||
            !sameSnapshot(current, state.snapshot)
        ) {
            throw new StalePatchPreviewError(state.relative_path);
        }
    }
}

function artifactPath(canonical_path: string, label: string): string {
    return path.join(
        path.dirname(canonical_path),
        `.${path.basename(canonical_path)}.ctvodejs-${randomUUID()}.${label}`,
    );
}

async function stageMutations(mutations: readonly PlannedMutation[]): Promise<StagedMutation[]> {
    const staged: StagedMutation[] = [];
    try {
        for (const mutation of mutations) {
            const entry: StagedMutation = { committed: false, mutation };
            staged.push(entry);
            if (mutation.after !== null) {
                entry.staged_path = artifactPath(mutation.destination.canonical_path, "stage");
                const handle = await open(entry.staged_path, "wx", mutation.source.snapshot.mode);
                try {
                    await handle.writeFile(mutation.after);
                    await handle.sync();
                } finally {
                    await handle.close();
                }
                await chmod(entry.staged_path, mutation.source.snapshot.mode);
            }
        }
        return staged;
    } catch (error) {
        await cleanupArtifacts(staged);
        throw error;
    }
}

async function cleanupArtifacts(entries: readonly StagedMutation[]): Promise<void> {
    for (const entry of entries) {
        for (const candidate of [entry.staged_path, entry.backup_path]) {
            if (candidate !== undefined) {
                await unlink(candidate).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") {
                        throw error;
                    }
                });
            }
        }
    }
}

async function rollback(entries: readonly StagedMutation[]): Promise<void> {
    const failures: string[] = [];
    for (const entry of [...entries].reverse()) {
        try {
            if (entry.committed && entry.mutation.after !== null) {
                await unlink(entry.mutation.destination.canonical_path).catch(
                    (error: NodeJS.ErrnoException) => {
                        if (error.code !== "ENOENT") {
                            throw error;
                        }
                    },
                );
            }
            if (entry.backup_path !== undefined) {
                await rename(entry.backup_path, entry.mutation.source.canonical_path);
                entry.backup_path = undefined;
            }
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
        }
    }
    await cleanupArtifacts(entries);
    if (failures.length > 0) {
        throw new Error(`patch rollback failed: ${failures.join("; ")}`);
    }
}

async function commitTransaction(
    entries: StagedMutation[],
    dependencies: ApplyPatchToolDependencies,
): Promise<void> {
    try {
        for (const [index, entry] of entries.entries()) {
            await dependencies.before_commit_step?.(
                index,
                entry.mutation.destination.relative_path,
            );
            if (entry.mutation.source.snapshot.exists) {
                const backup_path = artifactPath(entry.mutation.source.canonical_path, "backup");
                await rename(entry.mutation.source.canonical_path, backup_path);
                entry.backup_path = backup_path;
            }
            if (entry.staged_path !== undefined) {
                try {
                    await link(entry.staged_path, entry.mutation.destination.canonical_path);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                        throw new StalePatchPreviewError(entry.mutation.destination.relative_path);
                    }
                    throw error;
                }
                entry.committed = true;
                await unlink(entry.staged_path);
                entry.staged_path = undefined;
            }
            entry.committed = true;
        }
        await cleanupArtifacts(entries);
    } catch (error) {
        try {
            await rollback(entries);
        } catch (rollback_error) {
            throw new AggregateError(
                [error, rollback_error],
                "patch commit and rollback both failed",
            );
        }
        throw error;
    }
}

function fileChangeEvent(
    id: string,
    previews: readonly PatchFilePreview[],
    status: "completed" | "failed",
): ThreadEvent {
    return {
        type: "item.completed",
        item: {
            id,
            type: "file_change",
            changes: previews.map(({ path, kind }) => ({ path, kind })),
            status,
        },
    };
}

export function createApplyPatchTool(dependencies: ApplyPatchToolDependencies): RegisteredTool {
    return {
        definition: {
            type: "function",
            function: {
                name: "apply_patch",
                description:
                    "Apply one transactional VT patch inside the workspace. Use *** Begin Patch / *** Add|Delete|Update File / optional *** Move to / @@ / *** End Patch, not unified diff.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        input: { type: "string", maxLength: hard_max_patch_bytes * 2 },
                        patch: { type: "string", maxLength: hard_max_patch_bytes * 2 },
                    },
                    anyOf: [{ required: ["input"] }, { required: ["patch"] }],
                },
            },
            strict: true,
        },
        async execute(args, context) {
            if (context.emit === undefined) {
                throw new Error("apply_patch requires a persisted event sink");
            }
            const operations = parsePatch(patchSourceFromArguments(args));
            const states = await resolveStates(operations, context.workspace_root);
            const mutations = planMutations(operations, states);
            const previews = previewsFor(mutations);
            const policy = (dependencies.policy ?? new DefaultApplyPatchPolicy()).evaluate(
                previews,
            );
            const approval = await resolveApproval(dependencies, previews, policy, context);
            if (approval !== "allow") {
                return approval;
            }
            if (context.signal?.aborted) {
                return { content: "Patch cancelled.", is_error: true, outcome: "cancelled" };
            }

            const item_id = (dependencies.id_factory ?? randomUUID)();
            try {
                await revalidate(states, context.workspace_root);
                const staged = await stageMutations(mutations);
                await revalidate(states, context.workspace_root);
                await commitTransaction(staged, dependencies);
            } catch (error) {
                await emit(context, fileChangeEvent(item_id, previews, "failed"));
                if (error instanceof StalePatchPreviewError) {
                    return {
                        content: error.message,
                        is_error: true,
                        outcome: "error",
                        metadata: { error_code: "stale_preview", path: error.path },
                    };
                }
                throw error;
            }

            await emit(context, fileChangeEvent(item_id, previews, "completed"));
            return {
                content: `Applied patch with ${operations.length} operation${operations.length === 1 ? "" : "s"} across ${previews.length} file change${previews.length === 1 ? "" : "s"}.`,
                is_error: false,
                outcome: "success",
                metadata: {
                    operation_count: operations.length,
                    paths: previews.map((preview) => preview.path),
                },
            };
        },
    };
}
