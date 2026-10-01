import type { JsonValue } from "@ctvodejs/llm";

export const hard_max_patch_bytes = 1024 * 1024;

export type PatchLineKind = "addition" | "context" | "removal";

export interface PatchLine {
    kind: PatchLineKind;
    text: string;
}

export interface PatchHunk {
    anchor?: string;
    end_of_file: boolean;
    line: number;
    lines: PatchLine[];
}

export type PatchOperation =
    | { content: string; line: number; path: string; type: "add" }
    | { line: number; path: string; type: "delete" }
    | { hunks: PatchHunk[]; line: number; move_to?: string; path: string; type: "update" };

export class PatchFormatError extends Error {
    constructor(
        message: string,
        readonly line?: number,
    ) {
        super(line === undefined ? message : `line ${line}: ${message}`);
        this.name = "PatchFormatError";
    }
}

function isVtPatch(value: string): boolean {
    return value.includes("*** Begin Patch") && /\*\*\* (?:Add|Delete|Update) File: /.test(value);
}

function strictBase64(value: string): Buffer {
    const encoded = value.slice("base64:".length).trim();
    if (
        encoded === "" ||
        encoded.length % 4 !== 0 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
    ) {
        throw new PatchFormatError("base64 patch payload is malformed");
    }
    return Buffer.from(encoded, "base64");
}

function decodePatchSource(value: string): string {
    const bytes = value.startsWith("base64:") ? strictBase64(value) : Buffer.from(value, "utf8");
    if (bytes.byteLength > hard_max_patch_bytes) {
        throw new PatchFormatError(`decoded patch must not exceed ${hard_max_patch_bytes} bytes`);
    }
    if (bytes.includes(0)) {
        throw new PatchFormatError("patch must be UTF-8 text without NUL bytes");
    }
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        throw new PatchFormatError("patch is not valid UTF-8 text");
    }
}

export function patchSourceFromArguments(args: Record<string, JsonValue>): string {
    for (const name of Object.keys(args)) {
        if (name !== "input" && name !== "patch") {
            throw new PatchFormatError(`unexpected apply_patch argument: ${name}`);
        }
    }
    const input = args.input;
    const patch = args.patch;
    if (input !== undefined && typeof input !== "string") {
        throw new PatchFormatError("input must be a string");
    }
    if (patch !== undefined && typeof patch !== "string") {
        throw new PatchFormatError("patch must be a string");
    }
    if (input === undefined && patch === undefined) {
        throw new PatchFormatError("apply_patch requires an input or patch string");
    }

    let selected = input ?? patch ?? "";
    if (typeof input === "string" && typeof patch === "string") {
        const decoded_input = decodePatchSource(input);
        const decoded_patch = decodePatchSource(patch);
        selected = isVtPatch(decoded_input) || !isVtPatch(decoded_patch) ? input : patch;
    }
    return decodePatchSource(selected);
}

function validatePatchPath(operation: string, value: string, line: number): string {
    const candidate = value.trim();
    if (candidate === "") {
        throw new PatchFormatError(`${operation} path must not be empty`, line);
    }
    if (candidate.includes("\0")) {
        throw new PatchFormatError(`${operation} path must not contain NUL bytes`, line);
    }
    return candidate;
}

function boundaryError(lines: string[]): never {
    const joined = lines.join("\n");
    if (/^--- |^\+\+\+ |^diff --git /m.test(joined)) {
        throw new PatchFormatError(
            "input looks like a standard unified diff (---/+++ format); reformat it with *** Begin Patch, *** Update File: <path>, @@, and *** End Patch",
        );
    }
    throw new PatchFormatError(
        "apply_patch requires a VT patch envelope beginning with *** Begin Patch and ending with *** End Patch",
    );
}

export function parsePatch(source: string): PatchOperation[] {
    const normalized = source.replace(/\r\n?/g, "\n").trim();
    if (normalized === "") {
        throw new PatchFormatError("patch input is empty");
    }
    const lines = normalized.split("\n");
    if (lines[0]?.trim() !== "*** Begin Patch" || lines.at(-1)?.trim() !== "*** End Patch") {
        boundaryError(lines);
    }

    const operations: PatchOperation[] = [];
    let index = 1;
    const end_index = lines.length - 1;
    while (index < end_index) {
        const header = lines[index]?.trim() ?? "";
        if (header === "") {
            index += 1;
            continue;
        }
        const line = index + 1;
        if (header.startsWith("*** Add File: ")) {
            const path = validatePatchPath("Add File", header.slice(14), line);
            index += 1;
            const content_lines: string[] = [];
            while (index < end_index && lines[index]?.startsWith("+")) {
                content_lines.push((lines[index] ?? "").slice(1));
                index += 1;
            }
            operations.push({
                type: "add",
                path,
                content: content_lines.length === 0 ? "" : `${content_lines.join("\n")}\n`,
                line,
            });
            continue;
        }
        if (header.startsWith("*** Delete File: ")) {
            operations.push({
                type: "delete",
                path: validatePatchPath("Delete File", header.slice(17), line),
                line,
            });
            index += 1;
            continue;
        }
        if (!header.startsWith("*** Update File: ")) {
            throw new PatchFormatError(
                "expected *** Add File, *** Delete File, or *** Update File (unified ---/+++ headers are not supported)",
                line,
            );
        }

        const path = validatePatchPath("Update File", header.slice(17), line);
        index += 1;
        let move_to: string | undefined;
        if (lines[index]?.trim().startsWith("*** Move to: ")) {
            move_to = validatePatchPath(
                "Move to",
                (lines[index] ?? "").trim().slice(13),
                index + 1,
            );
            index += 1;
        }
        const hunks: PatchHunk[] = [];
        let first_hunk = true;
        while (index < end_index && !lines[index]?.trim().startsWith("*** ")) {
            if (lines[index]?.trim() === "") {
                index += 1;
                continue;
            }
            const hunk_line = index + 1;
            let anchor: string | undefined;
            const marker = lines[index] ?? "";
            if (marker === "@@") {
                index += 1;
            } else if (marker.startsWith("@@ ")) {
                anchor =
                    marker
                        .slice(3)
                        .replace(/\s*@@\s*$/, "")
                        .trim() || undefined;
                index += 1;
            } else if (!first_hunk) {
                throw new PatchFormatError(
                    `expected @@ marker, found ${JSON.stringify(marker)}`,
                    hunk_line,
                );
            }
            const patch_lines: PatchLine[] = [];
            let end_of_file = false;
            while (index < end_index) {
                const current = lines[index] ?? "";
                if (current === "*** End of File") {
                    end_of_file = true;
                    index += 1;
                    break;
                }
                if (
                    current.startsWith("*** ") ||
                    (current.startsWith("@@") && patch_lines.length > 0)
                ) {
                    break;
                }
                const prefix = current[0];
                if (prefix !== " " && prefix !== "+" && prefix !== "-") {
                    break;
                }
                patch_lines.push({
                    kind: prefix === "+" ? "addition" : prefix === "-" ? "removal" : "context",
                    text: current.slice(1),
                });
                index += 1;
            }
            if (patch_lines.length === 0) {
                throw new PatchFormatError(
                    "update hunk does not contain any diff lines",
                    hunk_line,
                );
            }
            hunks.push({ anchor, end_of_file, line: hunk_line, lines: patch_lines });
            first_hunk = false;
        }
        if (hunks.length === 0) {
            throw new PatchFormatError(`update for ${JSON.stringify(path)} is empty`, line);
        }
        operations.push({ type: "update", path, move_to, hunks, line });
    }
    if (operations.length === 0) {
        throw new PatchFormatError("patch contains no operations");
    }
    return operations;
}

interface TextShape {
    ending: "\n" | "\r\n";
    lines: string[];
    trailing_newline: boolean;
}

function splitText(content: string): TextShape {
    const ending = content.includes("\r\n") ? "\r\n" : "\n";
    const trailing_newline = content.endsWith("\n");
    const normalized = content.replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");
    if (trailing_newline) {
        lines.pop();
    }
    return { ending, lines, trailing_newline };
}

function sequenceMatches(lines: string[], pattern: string[], start: number): boolean {
    return pattern.every((value, offset) => lines[start + offset] === value);
}

function uniqueSequenceIndex(
    lines: string[],
    pattern: string[],
    start: number,
    eof: boolean,
): number {
    if (pattern.length === 0) {
        return eof ? lines.length : start;
    }
    const matches: number[] = [];
    const first = eof ? Math.max(0, lines.length - pattern.length) : start;
    for (let index = first; index <= lines.length - pattern.length; index += 1) {
        if (sequenceMatches(lines, pattern, index)) {
            matches.push(index);
        }
    }
    if (matches.length !== 1) {
        throw new Error(
            matches.length === 0
                ? "context lines were not found"
                : `context lines are ambiguous (${matches.length} matches)`,
        );
    }
    return matches[0] ?? start;
}

export function renderUpdatedContent(
    content: string,
    hunks: PatchHunk[],
    requested_path: string,
): string {
    const shape = splitText(content);
    const lines = [...shape.lines];
    let cursor = 0;
    for (const hunk of hunks) {
        const old_lines = hunk.lines
            .filter((entry) => entry.kind !== "addition")
            .map((entry) => entry.text);
        const new_lines = hunk.lines
            .filter((entry) => entry.kind !== "removal")
            .map((entry) => entry.text);
        let search_start = cursor;
        if (hunk.anchor !== undefined) {
            const anchors = lines
                .map((value, index) => ({ index, value }))
                .filter(({ value }) => value.includes(hunk.anchor ?? ""));
            if (anchors.length !== 1) {
                throw new PatchFormatError(
                    `semantic anchor ${JSON.stringify(hunk.anchor)} matched ${anchors.length} lines in ${requested_path}`,
                    hunk.line,
                );
            }
            search_start = anchors[0]?.index ?? cursor;
        }
        try {
            const replace_at = uniqueSequenceIndex(
                lines,
                old_lines,
                search_start,
                hunk.end_of_file,
            );
            lines.splice(replace_at, old_lines.length, ...new_lines);
            cursor = replace_at + new_lines.length;
        } catch (error) {
            throw new PatchFormatError(
                `${requested_path}: ${error instanceof Error ? error.message : String(error)}`,
                hunk.line,
            );
        }
    }
    const trailing = shape.trailing_newline || hunks.some((hunk) => hunk.end_of_file);
    return `${lines.join(shape.ending)}${trailing ? shape.ending : ""}`;
}
