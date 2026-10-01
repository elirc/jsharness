import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";

import type { JsonValue } from "@ctvodejs/llm";
import { ensureWorkspaceContainedWithoutLinks } from "@ctvodejs/safety";

import type { RegisteredTool, ToolExecutionResult } from "./registry.js";

const argument_names = new Set(["glob", "max_results", "path", "query"]);
const ignored_directory_names = new Set([
    ".git",
    ".vtcode",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "target",
]);

export interface CodeSearchLimits {
    max_entries: number;
    max_file_bytes: number;
    max_files: number;
    max_output_bytes: number;
    max_query_bytes: number;
    max_results: number;
    timeout_ms: number;
}

export interface CodeSearchDependencies {
    limits?: Partial<CodeSearchLimits>;
    now?: () => number;
    on_file_visited?: (path: string) => Promise<void> | void;
}

export interface CodeSearchMatch {
    column: number;
    line: number;
    path: string;
    snippet: string;
}

const default_limits: CodeSearchLimits = {
    max_entries: 10_000,
    max_file_bytes: 1024 * 1024,
    max_files: 5000,
    max_output_bytes: 64 * 1024,
    max_query_bytes: 1024,
    max_results: 100,
    timeout_ms: 5000,
};

type TruncationReason =
    | "max_entries"
    | "max_file_bytes"
    | "max_files"
    | "max_output_bytes"
    | "max_results"
    | "timeout_ms";

interface SearchState {
    binary_files_skipped: number;
    entries_visited: number;
    files_searched: number;
    files_visited: number;
    matches: CodeSearchMatch[];
    oversized_files_skipped: number;
    truncation_reason?: TruncationReason;
}

function success(content: string, metadata: Record<string, JsonValue>): ToolExecutionResult {
    return { content, is_error: false, outcome: "success", metadata };
}

function requiredString(args: Record<string, JsonValue>, name: string): string {
    const value = args[name];
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${name} must be a non-empty string`);
    }
    return value;
}

function optionalString(args: Record<string, JsonValue>, name: string, fallback: string): string {
    const value = args[name] ?? fallback;
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${name} must be a non-empty string`);
    }
    return value;
}

function requestedResultLimit(args: Record<string, JsonValue>, hard_maximum: number): number {
    const value = args.max_results ?? Math.min(20, hard_maximum);
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > hard_maximum
    ) {
        throw new RangeError(`max_results must be an integer from 1 to ${hard_maximum}`);
    }
    return value;
}

function effectiveLimits(overrides: Partial<CodeSearchLimits> | undefined): CodeSearchLimits {
    const limits = { ...default_limits, ...overrides };
    for (const [name, value] of Object.entries(limits)) {
        if (!Number.isSafeInteger(value) || value < 1) {
            throw new RangeError(`code search limit ${name} must be a positive safe integer`);
        }
    }
    return limits;
}

function validateRequestedPath(requested_path: string): void {
    const normalized = requested_path.replaceAll("\\", "/");
    const requested_bytes = Buffer.from(requested_path, "utf8");
    if (
        requested_path.length > 4096 ||
        requested_path.includes("\0") ||
        new TextDecoder("utf-8", { fatal: true }).decode(requested_bytes) !== requested_path ||
        path.isAbsolute(requested_path) ||
        path.win32.isAbsolute(requested_path) ||
        normalized.split("/").some((part) => part === "..")
    ) {
        throw new TypeError(
            `search path must be workspace-relative without traversal: ${requested_path}`,
        );
    }
}

function globExpression(glob: string | undefined): RegExp | undefined {
    if (glob === undefined) {
        return undefined;
    }
    if (glob.trim() === "") {
        throw new TypeError("glob must be a non-empty string");
    }
    const normalized = glob.replaceAll("\\", "/");
    let source = normalized.includes("/") ? "^" : "^(?:.*/)?";
    for (let index = 0; index < normalized.length; index += 1) {
        const character = normalized[index] ?? "";
        if (character === "*" && normalized[index + 1] === "*") {
            source += ".*";
            index += 1;
        } else if (character === "*") {
            source += "[^/]*";
        } else if (character === "?") {
            source += "[^/]";
        } else {
            source += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
        }
    }
    return new RegExp(`${source}$`);
}

function checkStopped(
    signal: AbortSignal | undefined,
    state: SearchState,
    now: () => number,
    started_at: number,
    timeout_ms: number,
): boolean {
    if (signal?.aborted) {
        const error = new Error("Code search cancelled.");
        error.name = "AbortError";
        throw error;
    }
    if (now() - started_at >= timeout_ms) {
        state.truncation_reason = "timeout_ms";
        return true;
    }
    return false;
}

async function boundedText(
    canonical_path: string,
    relative_path: string,
    max_file_bytes: number,
): Promise<{ content?: string; kind: "binary" | "oversized" | "text" }> {
    const no_follow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
    const handle = await open(canonical_path, constants.O_RDONLY | no_follow);
    try {
        const details = await handle.stat();
        if (!details.isFile()) {
            return { kind: "binary" };
        }
        if (details.size > max_file_bytes) {
            return { kind: "oversized" };
        }
        const bytes = await handle.readFile();
        if (bytes.includes(0)) {
            return { kind: "binary" };
        }
        try {
            return {
                kind: "text",
                content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            };
        } catch {
            return { kind: "binary" };
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ELOOP") {
            return { kind: "binary" };
        }
        throw new Error(
            `failed to read ${relative_path}: ${error instanceof Error ? error.message : String(error)}`,
        );
    } finally {
        await handle.close();
    }
}

function lineMatches(
    line_text: string,
    query: string,
    case_sensitive: boolean,
): Array<{ column: number; index: number }> {
    const haystack = case_sensitive ? line_text : line_text.toLocaleLowerCase("en-US");
    const needle = case_sensitive ? query : query.toLocaleLowerCase("en-US");
    const matches: Array<{ column: number; index: number }> = [];
    let cursor = 0;
    while (cursor <= haystack.length - needle.length) {
        const index = haystack.indexOf(needle, cursor);
        if (index < 0) {
            break;
        }
        matches.push({ column: [...line_text.slice(0, index)].length + 1, index });
        cursor = index + Math.max(1, needle.length);
    }
    return matches;
}

function snippetFor(line_text: string, match_index: number, query_length: number): string {
    const start = Math.max(0, match_index - 80);
    const end = Math.min(line_text.length, match_index + query_length + 160);
    return `${start > 0 ? "..." : ""}${line_text.slice(start, end)}${end < line_text.length ? "..." : ""}`;
}

export function createCodeSearchTool(dependencies: CodeSearchDependencies = {}): RegisteredTool {
    const limits = effectiveLimits(dependencies.limits);
    return {
        definition: {
            type: "function",
            function: {
                name: "code_search",
                description:
                    "Search for one literal string in bounded UTF-8 workspace files. Lowercase queries use case-insensitive smart-case matching; uppercase queries are case-sensitive.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["query"],
                    properties: {
                        query: { type: "string", minLength: 1, maxLength: limits.max_query_bytes },
                        path: { type: "string", maxLength: 4096 },
                        glob: { type: "string", maxLength: limits.max_query_bytes },
                        max_results: {
                            type: "integer",
                            minimum: 1,
                            maximum: limits.max_results,
                        },
                    },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            for (const name of Object.keys(args)) {
                if (!argument_names.has(name)) {
                    throw new TypeError(`unexpected code_search argument: ${name}`);
                }
            }
            const query = requiredString(args, "query");
            const query_bytes = Buffer.from(query, "utf8");
            if (
                query_bytes.byteLength > limits.max_query_bytes ||
                query.includes("\0") ||
                new TextDecoder("utf-8", { fatal: true }).decode(query_bytes) !== query
            ) {
                throw new RangeError(
                    `query must be UTF-8 text without NUL bytes and at most ${limits.max_query_bytes} bytes`,
                );
            }
            const requested_path = optionalString(args, "path", ".");
            validateRequestedPath(requested_path);
            const requested_glob = args.glob;
            if (requested_glob !== undefined && typeof requested_glob !== "string") {
                throw new TypeError("glob must be a string");
            }
            if (
                typeof requested_glob === "string" &&
                (Buffer.byteLength(requested_glob, "utf8") > limits.max_query_bytes ||
                    requested_glob.includes("\0") ||
                    new TextDecoder("utf-8", { fatal: true }).decode(
                        Buffer.from(requested_glob, "utf8"),
                    ) !== requested_glob)
            ) {
                throw new RangeError(
                    `glob must be valid UTF-8 without NUL bytes and at most ${limits.max_query_bytes} bytes`,
                );
            }
            const matches_glob = globExpression(requested_glob);
            const max_results = requestedResultLimit(args, limits.max_results);
            const workspace_root = await realpath(context.workspace_root);
            const scope = await ensureWorkspaceContainedWithoutLinks(
                workspace_root,
                requested_path,
            );
            const scope_details = await lstat(scope);
            const state: SearchState = {
                binary_files_skipped: 0,
                entries_visited: 0,
                files_searched: 0,
                files_visited: 0,
                matches: [],
                oversized_files_skipped: 0,
            };
            const now = dependencies.now ?? (() => performance.now());
            const started_at = now();
            const case_sensitive = query.toLocaleLowerCase("en-US") !== query;

            const visitFile = async (canonical_path: string): Promise<boolean> => {
                if (checkStopped(context.signal, state, now, started_at, limits.timeout_ms)) {
                    return false;
                }
                if (state.files_visited >= limits.max_files) {
                    state.truncation_reason = "max_files";
                    return false;
                }
                const relative_path = path
                    .relative(workspace_root, canonical_path)
                    .split(path.sep)
                    .join("/");
                state.files_visited += 1;
                await dependencies.on_file_visited?.(relative_path);
                if (checkStopped(context.signal, state, now, started_at, limits.timeout_ms)) {
                    return false;
                }
                if (matches_glob !== undefined && !matches_glob.test(relative_path)) {
                    return true;
                }
                const bounded = await boundedText(
                    canonical_path,
                    relative_path,
                    limits.max_file_bytes,
                );
                if (bounded.kind === "binary") {
                    state.binary_files_skipped += 1;
                    return true;
                }
                if (bounded.kind === "oversized") {
                    state.oversized_files_skipped += 1;
                    state.truncation_reason ??= "max_file_bytes";
                    return true;
                }
                state.files_searched += 1;
                const content = bounded.content ?? "";
                const lines = content.split(/\r\n|\n|\r/);
                for (const [line_index, line_text] of lines.entries()) {
                    if (checkStopped(context.signal, state, now, started_at, limits.timeout_ms)) {
                        return false;
                    }
                    for (const match of lineMatches(line_text, query, case_sensitive)) {
                        state.matches.push({
                            path: relative_path,
                            line: line_index + 1,
                            column: match.column,
                            snippet: snippetFor(line_text, match.index, query.length),
                        });
                        if (state.matches.length >= max_results) {
                            state.truncation_reason = "max_results";
                            return false;
                        }
                    }
                }
                return true;
            };

            const visitDirectory = async (canonical_directory: string): Promise<boolean> => {
                if (checkStopped(context.signal, state, now, started_at, limits.timeout_ms)) {
                    return false;
                }
                const directory = await opendir(canonical_directory);
                const entries = [];
                for await (const entry of directory) {
                    if (state.entries_visited >= limits.max_entries) {
                        state.truncation_reason ??= "max_entries";
                        return false;
                    }
                    state.entries_visited += 1;
                    entries.push(entry);
                }
                entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
                for (const entry of entries) {
                    if (entry.isSymbolicLink()) {
                        continue;
                    }
                    const child = path.join(canonical_directory, entry.name);
                    if (entry.isDirectory()) {
                        if (
                            !ignored_directory_names.has(entry.name) &&
                            !(await visitDirectory(child))
                        ) {
                            return false;
                        }
                    } else if (entry.isFile() && !(await visitFile(child))) {
                        return false;
                    }
                }
                return true;
            };

            if (scope_details.isFile()) {
                await visitFile(scope);
            } else if (scope_details.isDirectory()) {
                await visitDirectory(scope);
            } else {
                throw new TypeError(
                    `search scope is not a regular file or directory: ${requested_path}`,
                );
            }

            state.matches.sort(
                (left, right) =>
                    left.path.localeCompare(right.path, "en") ||
                    left.line - right.line ||
                    left.column - right.column,
            );
            const output_lines: string[] = [];
            let output_bytes = 0;
            for (const match of state.matches) {
                const line = `${match.path}:${match.line}:${match.column}: ${match.snippet}`;
                const separator_bytes = output_lines.length === 0 ? 0 : 1;
                const next_bytes = Buffer.byteLength(line, "utf8") + separator_bytes;
                if (output_bytes + next_bytes > limits.max_output_bytes) {
                    state.truncation_reason ??= "max_output_bytes";
                    break;
                }
                output_lines.push(line);
                output_bytes += next_bytes;
            }
            const returned_count = output_lines.length;
            return success(output_lines.join("\n"), {
                query,
                path: requested_path,
                case_sensitive,
                match_count: returned_count,
                entries_visited: state.entries_visited,
                files_visited: state.files_visited,
                files_searched: state.files_searched,
                binary_files_skipped: state.binary_files_skipped,
                oversized_files_skipped: state.oversized_files_skipped,
                truncated: state.truncation_reason !== undefined,
                truncation_reason: state.truncation_reason ?? null,
                elapsed_ms: Math.max(0, Math.round(now() - started_at)),
                bounds: {
                    max_entries: limits.max_entries,
                    max_file_bytes: limits.max_file_bytes,
                    max_files: limits.max_files,
                    max_output_bytes: limits.max_output_bytes,
                    max_query_bytes: limits.max_query_bytes,
                    max_results,
                    timeout_ms: limits.timeout_ms,
                },
            });
        },
    };
}
