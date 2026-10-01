import {
    appendFile,
    mkdir,
    open,
    readFile,
    rename,
    rm,
    stat,
    truncate,
    writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
    parseVersionedThreadEvent,
    serializeVersionedThreadEvent,
    type ThreadEvent,
    wrapThreadEvent,
} from "@ctvodejs/exec-events";

import {
    type FlushOptions,
    type OpenSessionOptions,
    SessionCorruptionError,
    type SessionManifest,
    sessionDirectory,
    type SessionStatus,
    type TurnIndexFile,
} from "./types.js";

interface SessionPaths {
    directory: string;
    events: string;
    manifest: string;
    turn_index: string;
}

interface ParsedEventRecord {
    event: ThreadEvent;
    start_offset: number;
    end_offset: number;
}

interface ParsedLog {
    records: ParsedEventRecord[];
    valid_bytes: number;
    truncated_tail_bytes: number;
}

function pathsFor(workspace_root: string, session_id: string): SessionPaths {
    const directory = sessionDirectory(workspace_root, session_id);
    return {
        directory,
        events: path.join(directory, "events.jsonl"),
        manifest: path.join(directory, "manifest.json"),
        turn_index: path.join(directory, "index", "turns.json"),
    };
}

function encodeEvent(event: ThreadEvent): Buffer {
    const envelope = serializeVersionedThreadEvent(wrapThreadEvent(event));
    return Buffer.from(`${JSON.stringify(envelope)}\n`, "utf8");
}

async function readJsonIfPresent(file_path: string): Promise<unknown | undefined> {
    try {
        return JSON.parse(await readFile(file_path, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return undefined;
        }
        return undefined;
    }
}

function isNonNegativeInteger(value: unknown): value is number {
    return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function parseManifest(value: unknown, session_id: string): SessionManifest | undefined {
    if (value === null || typeof value !== "object") {
        return undefined;
    }
    const candidate = value as Partial<SessionManifest>;
    const valid_status = ["completed", "failed", "running"].includes(candidate.status ?? "");
    if (
        candidate.schema_version !== 1 ||
        !isNonNegativeInteger(candidate.generation) ||
        candidate.session_id !== session_id ||
        !valid_status ||
        !isNonNegativeInteger(candidate.event_count) ||
        !isNonNegativeInteger(candidate.turn_count) ||
        !isNonNegativeInteger(candidate.log_size_bytes) ||
        typeof candidate.created_at !== "string" ||
        typeof candidate.updated_at !== "string"
    ) {
        return undefined;
    }
    return candidate as SessionManifest;
}

function parseTurnIndex(value: unknown): TurnIndexFile | undefined {
    if (value === null || typeof value !== "object") {
        return undefined;
    }
    const candidate = value as Partial<TurnIndexFile>;
    if (
        candidate.schema_version !== 1 ||
        !isNonNegativeInteger(candidate.generation) ||
        typeof candidate.in_turn !== "boolean" ||
        !Array.isArray(candidate.entries)
    ) {
        return undefined;
    }
    for (const entry of candidate.entries) {
        if (
            entry === null ||
            typeof entry !== "object" ||
            !isNonNegativeInteger(entry.turn_number) ||
            !isNonNegativeInteger(entry.start_offset) ||
            !isNonNegativeInteger(entry.end_offset) ||
            !isNonNegativeInteger(entry.event_count) ||
            entry.end_offset < entry.start_offset
        ) {
            return undefined;
        }
    }
    return candidate as TurnIndexFile;
}

async function atomicWriteJson(file_path: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(file_path), { recursive: true });
    const temporary_path = `${file_path}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary_path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
        await rename(temporary_path, file_path);
    } finally {
        await rm(temporary_path, { force: true });
    }
}

function parseEventLine(
    line: Buffer,
    events_path: string,
    line_number: number,
    byte_offset: number,
): ThreadEvent {
    try {
        return parseVersionedThreadEvent(JSON.parse(line.toString("utf8"))).event;
    } catch (error) {
        throw new SessionCorruptionError(events_path, line_number, byte_offset, {
            cause: error,
        });
    }
}

function parseLogBuffer(buffer: Buffer, events_path: string): ParsedLog {
    const records: ParsedEventRecord[] = [];
    let line_start = 0;
    let line_number = 1;

    for (let index = 0; index < buffer.length; index += 1) {
        if (buffer[index] !== 0x0a) {
            continue;
        }
        const line = buffer.subarray(line_start, index);
        if (line.length > 0) {
            records.push({
                event: parseEventLine(line, events_path, line_number, line_start),
                start_offset: line_start,
                end_offset: index + 1,
            });
        }
        line_start = index + 1;
        line_number += 1;
    }

    return {
        records,
        valid_bytes: line_start,
        truncated_tail_bytes: buffer.length - line_start,
    };
}

function freshManifest(session_id: string, created_at: string): SessionManifest {
    return {
        schema_version: 1,
        generation: 0,
        session_id,
        status: "running",
        event_count: 0,
        turn_count: 0,
        log_size_bytes: 0,
        created_at,
        updated_at: created_at,
    };
}

function freshIndex(): TurnIndexFile {
    return { schema_version: 1, generation: 0, in_turn: false, entries: [] };
}

function eventStatus(event: ThreadEvent, current: SessionStatus): SessionStatus {
    if (event.type === "thread.started") {
        return "running";
    }
    if (event.type === "turn.failed") {
        return "failed";
    }
    if (event.type === "thread.completed") {
        return event.subtype === "success" ? "completed" : "failed";
    }
    return current;
}

function applyEvent(
    manifest: SessionManifest,
    turn_index: TurnIndexFile,
    event: ThreadEvent,
    start_offset: number,
    end_offset: number,
    updated_at: string,
): void {
    manifest.generation += 1;
    turn_index.generation = manifest.generation;
    manifest.event_count += 1;
    manifest.log_size_bytes = end_offset;
    manifest.updated_at = updated_at;
    manifest.status = eventStatus(event, manifest.status);

    if (event.type === "turn.started") {
        turn_index.in_turn = true;
        turn_index.entries.push({
            turn_number: turn_index.entries.length + 1,
            start_offset,
            end_offset,
            event_count: 1,
        });
        return;
    }

    const active_turn = turn_index.entries.at(-1);
    if (turn_index.in_turn && active_turn !== undefined) {
        active_turn.end_offset = end_offset;
        active_turn.event_count += 1;
    }

    if (event.type === "turn.completed" || event.type === "turn.failed") {
        turn_index.in_turn = false;
        manifest.turn_count = turn_index.entries.length;
    }
}

function derivedStateIsConsistent(
    manifest: SessionManifest,
    turn_index: TurnIndexFile,
    log_size_bytes: number,
): boolean {
    const expected_entry_count = manifest.turn_count + (turn_index.in_turn ? 1 : 0);
    const entries_are_ordered = turn_index.entries.every(
        (entry, index) =>
            entry.turn_number === index + 1 &&
            (index === 0 || entry.start_offset >= (turn_index.entries[index - 1]?.end_offset ?? 0)),
    );
    const last_entry = turn_index.entries.at(-1);
    return (
        manifest.log_size_bytes === log_size_bytes &&
        manifest.generation === turn_index.generation &&
        turn_index.entries.length === expected_entry_count &&
        entries_are_ordered &&
        manifest.event_count >=
            turn_index.entries.reduce((sum, entry) => sum + entry.event_count, 0) &&
        (last_entry === undefined || last_entry.end_offset <= log_size_bytes) &&
        (!turn_index.in_turn || last_entry?.end_offset === log_size_bytes)
    );
}

export class SessionEventStore {
    readonly events_path: string;
    readonly session_directory: string;

    private readonly paths: SessionPaths;
    private readonly clock: () => Date;
    private manifest_state: SessionManifest;
    private turn_index_state: TurnIndexFile;
    private write_tail: Promise<void> = Promise.resolve();
    private closed = false;

    private constructor(
        paths: SessionPaths,
        clock: () => Date,
        manifest: SessionManifest,
        turn_index: TurnIndexFile,
    ) {
        this.paths = paths;
        this.clock = clock;
        this.manifest_state = manifest;
        this.turn_index_state = turn_index;
        this.events_path = paths.events;
        this.session_directory = paths.directory;
    }

    static async open(options: OpenSessionOptions): Promise<SessionEventStore> {
        const paths = pathsFor(options.workspace_root, options.session_id);
        const clock = options.clock ?? (() => new Date());
        await mkdir(path.dirname(paths.turn_index), { recursive: true });
        const file_handle = await open(paths.events, "a");
        await file_handle.close();

        const file_stats = await stat(paths.events);
        const stored_manifest = parseManifest(
            await readJsonIfPresent(paths.manifest),
            options.session_id,
        );
        const stored_index = parseTurnIndex(await readJsonIfPresent(paths.turn_index));
        if (
            stored_manifest !== undefined &&
            stored_index !== undefined &&
            derivedStateIsConsistent(stored_manifest, stored_index, file_stats.size)
        ) {
            return new SessionEventStore(paths, clock, stored_manifest, stored_index);
        }

        const buffer = await readFile(paths.events);
        const parsed = parseLogBuffer(buffer, paths.events);
        if (parsed.truncated_tail_bytes > 0) {
            await truncate(paths.events, parsed.valid_bytes);
        }
        const created_at = file_stats.birthtime.toISOString();
        const updated_at = file_stats.mtime.toISOString();
        const manifest = freshManifest(options.session_id, created_at);
        const turn_index = freshIndex();
        for (const record of parsed.records) {
            applyEvent(
                manifest,
                turn_index,
                record.event,
                record.start_offset,
                record.end_offset,
                updated_at,
            );
        }
        manifest.log_size_bytes = parsed.valid_bytes;
        const store = new SessionEventStore(paths, clock, manifest, turn_index);
        await store.persistDerived();
        return store;
    }

    manifest(): SessionManifest {
        return structuredClone(this.manifest_state);
    }

    turnIndex(): TurnIndexFile {
        return structuredClone(this.turn_index_state);
    }

    append(event: ThreadEvent): Promise<void> {
        if (this.closed) {
            return Promise.reject(new Error("session event store is closed"));
        }
        const task = this.write_tail.then(async () => {
            const line = encodeEvent(event);
            const start_offset = this.manifest_state.log_size_bytes;
            await appendFile(this.paths.events, line);
            applyEvent(
                this.manifest_state,
                this.turn_index_state,
                event,
                start_offset,
                start_offset + line.byteLength,
                this.clock().toISOString(),
            );
            await this.persistDerived();
        });
        this.write_tail = task.catch(() => undefined);
        return task;
    }

    async appendMany(events: Iterable<ThreadEvent>): Promise<void> {
        for (const event of events) {
            await this.append(event);
        }
    }

    async replay(): Promise<ThreadEvent[]> {
        await this.flush();
        return parseLogBuffer(await readFile(this.paths.events), this.paths.events).records.map(
            (record) => record.event,
        );
    }

    async reconstructTurn(turn_number: number): Promise<ThreadEvent[]> {
        await this.flush();
        const entry = this.turn_index_state.entries.find(
            (candidate) => candidate.turn_number === turn_number,
        );
        if (entry === undefined) {
            throw new RangeError(`turn ${turn_number} does not exist`);
        }
        const length = entry.end_offset - entry.start_offset;
        const buffer = Buffer.alloc(length);
        const file_handle = await open(this.paths.events, "r");
        try {
            await file_handle.read(buffer, 0, length, entry.start_offset);
        } finally {
            await file_handle.close();
        }
        return parseLogBuffer(buffer, this.paths.events).records.map((record) => record.event);
    }

    async flush(options: FlushOptions = {}): Promise<void> {
        await this.write_tail;
        await this.persistDerived();
        if (options.durable === true) {
            const file_handle = await open(this.paths.events, "r+");
            try {
                await file_handle.sync();
            } finally {
                await file_handle.close();
            }
        }
    }

    async close(options: FlushOptions = {}): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        await this.flush(options);
    }

    private async persistDerived(): Promise<void> {
        await atomicWriteJson(this.paths.manifest, this.manifest_state);
        await atomicWriteJson(this.paths.turn_index, this.turn_index_state);
    }
}

export async function readSessionManifest(
    workspace_root: string,
    session_id: string,
): Promise<SessionManifest> {
    const paths = pathsFor(workspace_root, session_id);
    const manifest = parseManifest(await readJsonIfPresent(paths.manifest), session_id);
    if (manifest === undefined) {
        throw new Error(`session manifest is missing or invalid: ${session_id}`);
    }
    return manifest;
}
