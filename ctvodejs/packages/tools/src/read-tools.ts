import { open, readdir, stat } from "node:fs/promises";

import type { JsonValue } from "@ctvodejs/llm";
import { ensureWorkspaceContained } from "@ctvodejs/safety";

import { type RegisteredTool, type ToolExecutionResult, ToolRegistry } from "./registry.js";
import { createCodeSearchTool } from "./code-search-tool.js";

const default_max_bytes = 128 * 1024;
const hard_max_bytes = 1024 * 1024;
const default_max_entries = 200;
const hard_max_entries = 1000;

function stringArgument(args: Record<string, JsonValue>, name: string, fallback?: string): string {
    const value = args[name] ?? fallback;
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${name} must be a non-empty string`);
    }
    return value;
}

function limitedInteger(
    args: Record<string, JsonValue>,
    name: string,
    fallback: number,
    maximum: number,
): number {
    const value = args[name] ?? fallback;
    if (
        !Number.isSafeInteger(value) ||
        typeof value !== "number" ||
        value <= 0 ||
        value > maximum
    ) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
    return value;
}

function success(content: string, metadata?: Record<string, JsonValue>): ToolExecutionResult {
    return { content, is_error: false, outcome: "success", metadata };
}

export function createReadFileTool(): RegisteredTool {
    return {
        definition: {
            type: "function",
            function: {
                name: "read_file",
                description: "Read a UTF-8 text file inside the current workspace.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["path"],
                    properties: {
                        path: { type: "string" },
                        max_bytes: { type: "integer", minimum: 1, maximum: hard_max_bytes },
                    },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            const requested_path = stringArgument(args, "path");
            const max_bytes = limitedInteger(args, "max_bytes", default_max_bytes, hard_max_bytes);
            const canonical_path = await ensureWorkspaceContained(
                context.workspace_root,
                requested_path,
            );
            const details = await stat(canonical_path);
            if (!details.isFile()) {
                throw new Error(`not a file: ${requested_path}`);
            }
            const handle = await open(canonical_path, "r");
            try {
                const buffer = Buffer.alloc(max_bytes + 1);
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
                const truncated = bytesRead > max_bytes;
                const accepted = buffer.subarray(0, Math.min(bytesRead, max_bytes));
                if (accepted.includes(0)) {
                    throw new Error(`binary file is not supported: ${requested_path}`);
                }
                const content = accepted.toString("utf8");
                return success(truncated ? `${content}\n[output truncated]` : content, {
                    path: requested_path,
                    bytes_read: accepted.byteLength,
                    truncated,
                });
            } finally {
                await handle.close();
            }
        },
    };
}

export function createListDirectoryTool(): RegisteredTool {
    return {
        definition: {
            type: "function",
            function: {
                name: "list_directory",
                description: "List entries in a directory inside the current workspace.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        path: { type: "string" },
                        max_entries: { type: "integer", minimum: 1, maximum: hard_max_entries },
                    },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            const requested_path = stringArgument(args, "path", ".");
            const max_entries = limitedInteger(
                args,
                "max_entries",
                default_max_entries,
                hard_max_entries,
            );
            const canonical_path = await ensureWorkspaceContained(
                context.workspace_root,
                requested_path,
            );
            const entries = await readdir(canonical_path, { withFileTypes: true });
            entries.sort((left, right) => left.name.localeCompare(right.name));
            const accepted = entries.slice(0, max_entries);
            const lines = accepted.map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`);
            const truncated = entries.length > accepted.length;
            if (truncated) {
                lines.push("[entries truncated]");
            }
            return success(lines.join("\n"), {
                path: requested_path,
                entry_count: accepted.length,
                truncated,
            });
        },
    };
}

export function createReadOnlyToolRegistry() {
    return new ToolRegistry()
        .register(createReadFileTool())
        .register(createListDirectoryTool())
        .register(createCodeSearchTool());
}
