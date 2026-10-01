import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import type { PermissionDecision, ThreadEvent } from "@ctvodejs/exec-events";
import type { JsonValue } from "@ctvodejs/llm";
import {
    DefaultFileWritePolicy,
    type FileWritePolicy,
    type FileWriteSpec,
    type PolicyDecision,
    resolveWorkspaceWriteTarget,
    WorkspaceWriteSymlinkError,
} from "@ctvodejs/safety";

import type { RegisteredTool, ToolContext, ToolExecutionResult } from "./registry.js";

const hard_max_file_bytes = 1024 * 1024;
const argument_names = new Set(["content", "path"]);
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

export interface FileWritePreview extends FileWriteSpec {
    after_content: string;
    before_content: string | null;
}

export interface FileWriteApprovalRequest {
    tool_name: "write_file";
    preview: FileWritePreview;
    reason: string;
    risk: PolicyDecision["risk"];
}

export type FileWriteApprovalResolver = (
    request: FileWriteApprovalRequest,
    options: { signal?: AbortSignal },
) => Promise<PermissionDecision>;

export interface WriteFileToolDependencies {
    id_factory?: () => string;
    now?: () => number;
    policy?: FileWritePolicy;
    request_approval: FileWriteApprovalResolver;
}

class StaleFilePreviewError extends Error {
    constructor(readonly path: string) {
        super(`file changed after preview: ${path}`);
        this.name = "StaleFilePreviewError";
    }
}

function hash(buffer: Uint8Array): string {
    return createHash("sha256").update(buffer).digest("hex");
}

function requiredString(args: Record<string, JsonValue>, name: string): string {
    const value = args[name];
    if (typeof value !== "string" || (name === "path" && value.trim() === "")) {
        throw new TypeError(`${name} must be ${name === "path" ? "a non-empty" : "a"} string`);
    }
    return value;
}

function contentBuffer(content: string): Buffer {
    const buffer = Buffer.from(content, "utf8");
    if (buffer.byteLength > hard_max_file_bytes) {
        throw new RangeError(`content must not exceed ${hard_max_file_bytes} UTF-8 bytes`);
    }
    if (buffer.includes(0)) {
        throw new TypeError("content must be UTF-8 text without NUL bytes");
    }
    if (new TextDecoder("utf-8", { fatal: true }).decode(buffer) !== content) {
        throw new TypeError("content must contain valid Unicode scalar values");
    }
    return buffer;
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
        const path_details = await lstat(canonical_path);
        if (path_details.isSymbolicLink()) {
            throw new WorkspaceWriteSymlinkError(requested_path);
        }
        if (!path_details.isFile()) {
            throw new TypeError(`not a regular file: ${requested_path}`);
        }
        if (path_details.size > hard_max_file_bytes) {
            throw new RangeError(
                `existing file must not exceed ${hard_max_file_bytes} bytes: ${requested_path}`,
            );
        }

        const no_follow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
        const handle = await open(canonical_path, constants.O_RDONLY | no_follow);
        try {
            const handle_details = await handle.stat();
            if (!handle_details.isFile()) {
                throw new TypeError(`not a regular file: ${requested_path}`);
            }
            if (handle_details.size > hard_max_file_bytes) {
                throw new RangeError(
                    `existing file must not exceed ${hard_max_file_bytes} bytes: ${requested_path}`,
                );
            }
            const buffer = await handle.readFile();
            return {
                bytes: buffer.byteLength,
                content: decodeUtf8(buffer, requested_path),
                exists: true,
                mode: handle_details.mode & 0o777,
                sha256: hash(buffer),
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

async function emit(context: ToolContext, event: ThreadEvent): Promise<void> {
    if (context.emit === undefined) {
        throw new Error("write_file requires a persisted event sink");
    }
    await context.emit(event);
}

function permissionOutcome(
    decision: Exclude<PermissionDecision, "allow">,
    detail?: string,
): ToolExecutionResult {
    return {
        content: detail ?? `File write ${decision}.`,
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
    dependencies: WriteFileToolDependencies,
    preview: FileWritePreview,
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

    await emit(context, { type: "permission.requested", tool_name: "write_file" });
    const now = dependencies.now ?? (() => performance.now());
    const started_at = now();
    let decision: PermissionDecision;
    let resolver_error: string | undefined;
    if (context.signal?.aborted) {
        decision = "cancelled";
    } else {
        try {
            decision = await dependencies.request_approval(
                { tool_name: "write_file", preview, reason: policy.reason, risk: policy.risk },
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
    const wait_ms = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(now() - started_at)));
    await emit(context, {
        type: "permission.resolved",
        tool_name: "write_file",
        decision,
        wait_ms,
    });
    if (decision === "allow") {
        return decision;
    }
    return permissionOutcome(
        decision,
        resolver_error === undefined
            ? undefined
            : `Approval resolution failed safely: ${resolver_error}`,
    );
}

async function commitAtomically(
    canonical_path: string,
    requested_path: string,
    content_buffer: Buffer,
    expected_snapshot: FileSnapshot,
): Promise<void> {
    const temp_path = path.join(
        path.dirname(canonical_path),
        `.${path.basename(canonical_path)}.ctvodejs-${randomUUID()}.tmp`,
    );
    let committed = false;
    try {
        const handle = await open(temp_path, "wx", expected_snapshot.mode);
        try {
            await handle.writeFile(content_buffer);
            await handle.sync();
        } finally {
            await handle.close();
        }

        const current_snapshot = await snapshot(canonical_path, requested_path);
        if (!sameSnapshot(current_snapshot, expected_snapshot)) {
            throw new StaleFilePreviewError(requested_path);
        }

        if (expected_snapshot.exists) {
            await rename(temp_path, canonical_path);
            committed = true;
        } else {
            try {
                await link(temp_path, canonical_path);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                    throw new StaleFilePreviewError(requested_path);
                }
                throw error;
            }
            committed = true;
            await unlink(temp_path).catch(() => undefined);
        }
    } finally {
        if (!committed) {
            await unlink(temp_path).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") {
                    throw error;
                }
            });
        }
    }
}

function fileChangeEvent(
    id: string,
    relative_path: string,
    kind: FileWritePreview["kind"],
    status: "completed" | "failed",
): ThreadEvent {
    return {
        type: "item.completed",
        item: {
            id,
            type: "file_change",
            changes: [{ path: relative_path, kind: kind === "create" ? "add" : "update" }],
            status,
        },
    };
}

export function createWriteFileTool(dependencies: WriteFileToolDependencies): RegisteredTool {
    return {
        definition: {
            type: "function",
            function: {
                name: "write_file",
                description: "Create or replace one bounded UTF-8 file inside the workspace.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["path", "content"],
                    properties: {
                        path: { type: "string" },
                        content: { type: "string", maxLength: hard_max_file_bytes },
                    },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            if (context.emit === undefined) {
                throw new Error("write_file requires a persisted event sink");
            }
            for (const name of Object.keys(args)) {
                if (!argument_names.has(name)) {
                    throw new TypeError(`unexpected write_file argument: ${name}`);
                }
            }
            const requested_path = requiredString(args, "path");
            const content = requiredString(args, "content");
            const content_buffer = contentBuffer(content);
            const target = await resolveWorkspaceWriteTarget(
                context.workspace_root,
                requested_path,
            );
            const before = await snapshot(target.canonical_path, requested_path);
            const preview: FileWritePreview = {
                path: target.relative_path,
                kind: before.exists ? "replace" : "create",
                before_bytes: before.bytes,
                after_bytes: content_buffer.byteLength,
                before_sha256: before.sha256,
                after_sha256: hash(content_buffer),
                before_content: before.content,
                after_content: content,
            };
            const policy = (dependencies.policy ?? new DefaultFileWritePolicy()).evaluate(preview);
            const approval = await resolveApproval(dependencies, preview, policy, context);
            if (approval !== "allow") {
                return approval;
            }
            if (context.signal?.aborted) {
                return {
                    content: "File write cancelled.",
                    is_error: true,
                    outcome: "cancelled",
                };
            }

            const item_id = (dependencies.id_factory ?? randomUUID)();
            try {
                const current_target = await resolveWorkspaceWriteTarget(
                    context.workspace_root,
                    requested_path,
                );
                if (current_target.canonical_path !== target.canonical_path) {
                    throw new StaleFilePreviewError(requested_path);
                }
                await commitAtomically(
                    target.canonical_path,
                    requested_path,
                    content_buffer,
                    before,
                );
            } catch (error) {
                await emit(
                    context,
                    fileChangeEvent(item_id, target.relative_path, preview.kind, "failed"),
                );
                if (error instanceof StaleFilePreviewError) {
                    return {
                        content: error.message,
                        is_error: true,
                        outcome: "error",
                        metadata: {
                            error_code: "stale_preview",
                            path: target.relative_path,
                            before_sha256: before.sha256,
                        },
                    };
                }
                throw error;
            }

            await emit(
                context,
                fileChangeEvent(item_id, target.relative_path, preview.kind, "completed"),
            );
            return {
                content: `${preview.kind === "create" ? "Created" : "Replaced"} ${target.relative_path} (${content_buffer.byteLength} bytes).`,
                is_error: false,
                outcome: "success",
                metadata: {
                    path: target.relative_path,
                    kind: preview.kind,
                    bytes_written: content_buffer.byteLength,
                    before_sha256: before.sha256,
                    after_sha256: preview.after_sha256,
                },
            };
        },
    };
}
