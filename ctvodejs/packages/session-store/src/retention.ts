import { readdir, rm } from "node:fs/promises";
import type { Dirent } from "node:fs";

import { readSessionManifest } from "./session-store.js";
import {
    type SessionManifest,
    sessionDirectory,
    sessionsRoot,
    validateSessionId,
} from "./types.js";

export interface ListSessionsOptions {
    limit?: number;
}

export interface RetentionPolicy {
    max_sessions?: number;
    max_age_days?: number;
    now?: Date;
    protected_session_ids?: ReadonlySet<string>;
}

function validateOptionalCount(name: string, value: number | undefined): void {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError(`${name} must be a non-negative safe integer`);
    }
}

export async function listSessions(
    workspace_root: string,
    options: ListSessionsOptions = {},
): Promise<SessionManifest[]> {
    validateOptionalCount("limit", options.limit);
    let entries: Dirent[];
    try {
        entries = await readdir(sessionsRoot(workspace_root), { withFileTypes: true });
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return [];
        }
        throw error;
    }

    const manifests = await Promise.all(
        entries
            .filter((entry) => entry.isDirectory())
            .map(async (entry) => {
                try {
                    validateSessionId(entry.name);
                    return await readSessionManifest(workspace_root, entry.name);
                } catch {
                    return undefined;
                }
            }),
    );
    const sorted = manifests
        .filter((manifest): manifest is SessionManifest => manifest !== undefined)
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
    return options.limit === undefined ? sorted : sorted.slice(0, options.limit);
}

export async function applyRetention(
    workspace_root: string,
    policy: RetentionPolicy,
): Promise<string[]> {
    validateOptionalCount("max_sessions", policy.max_sessions);
    validateOptionalCount("max_age_days", policy.max_age_days);
    const protected_ids = policy.protected_session_ids ?? new Set<string>();
    const sessions = await listSessions(workspace_root);
    const now_ms = (policy.now ?? new Date()).getTime();
    const max_age_ms =
        policy.max_age_days === undefined ? undefined : policy.max_age_days * 24 * 60 * 60 * 1000;

    const removal_ids = new Set<string>();
    if (max_age_ms !== undefined) {
        for (const session of sessions) {
            if (
                !protected_ids.has(session.session_id) &&
                now_ms - new Date(session.updated_at).getTime() > max_age_ms
            ) {
                removal_ids.add(session.session_id);
            }
        }
    }

    if (policy.max_sessions !== undefined) {
        const retained = sessions.filter(
            (session) =>
                !removal_ids.has(session.session_id) && !protected_ids.has(session.session_id),
        );
        for (const session of retained.slice(policy.max_sessions)) {
            removal_ids.add(session.session_id);
        }
    }

    for (const session_id of removal_ids) {
        await rm(sessionDirectory(workspace_root, session_id), { recursive: true });
    }
    return [...removal_ids];
}
