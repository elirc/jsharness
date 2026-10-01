import path from "node:path";

export type SessionStatus = "completed" | "failed" | "running";

export interface SessionManifest {
    schema_version: 1;
    generation: number;
    session_id: string;
    status: SessionStatus;
    event_count: number;
    turn_count: number;
    log_size_bytes: number;
    created_at: string;
    updated_at: string;
}

export interface TurnIndexEntry {
    turn_number: number;
    start_offset: number;
    end_offset: number;
    event_count: number;
}

export interface TurnIndexFile {
    schema_version: 1;
    generation: number;
    in_turn: boolean;
    entries: TurnIndexEntry[];
}

export interface OpenSessionOptions {
    workspace_root: string;
    session_id: string;
    clock?: () => Date;
}

export interface FlushOptions {
    durable?: boolean;
}

export class InvalidSessionIdError extends Error {
    constructor(readonly session_id: string) {
        super(`invalid session id: ${JSON.stringify(session_id)}`);
        this.name = "InvalidSessionIdError";
    }
}

export class SessionCorruptionError extends Error {
    constructor(
        readonly events_path: string,
        readonly line_number: number,
        readonly byte_offset: number,
        options?: ErrorOptions,
    ) {
        super(
            `corrupt session event at line ${line_number}, byte ${byte_offset} in ${JSON.stringify(events_path)}`,
            options,
        );
        this.name = "SessionCorruptionError";
    }
}

const windows_reserved_name = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function validateSessionId(session_id: string): void {
    const valid =
        session_id.length > 0 &&
        session_id.length <= 128 &&
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(session_id) &&
        !session_id.endsWith(".") &&
        !windows_reserved_name.test(session_id);
    if (!valid) {
        throw new InvalidSessionIdError(session_id);
    }
}

export function sessionsRoot(workspace_root: string): string {
    return path.join(path.resolve(workspace_root), ".ctvodejs", "sessions");
}

export function sessionDirectory(workspace_root: string, session_id: string): string {
    validateSessionId(session_id);
    return path.join(sessionsRoot(workspace_root), session_id);
}
