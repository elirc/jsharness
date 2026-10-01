import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { applyRetention, listSessions } from "./retention.js";
import { SessionEventStore } from "./session-store.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function workspace(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-retention-"));
    cleanup_paths.push(root);
    return root;
}

async function createSession(root: string, session_id: string, updated_at: string): Promise<void> {
    const store = await SessionEventStore.open({
        workspace_root: root,
        session_id,
        clock: () => new Date(updated_at),
    });
    await store.append({ type: "thread.started", thread_id: session_id });
    await store.close();
}

describe("session retention", () => {
    it("lists newest sessions first and applies count retention", async () => {
        const root = await workspace();
        await createSession(root, "oldest", "2026-01-01T00:00:00.000Z");
        await createSession(root, "middle", "2026-01-02T00:00:00.000Z");
        await createSession(root, "newest", "2026-01-03T00:00:00.000Z");

        expect((await listSessions(root)).map((session) => session.session_id)).toEqual([
            "newest",
            "middle",
            "oldest",
        ]);
        await expect(applyRetention(root, { max_sessions: 2 })).resolves.toEqual(["oldest"]);
        expect((await listSessions(root)).map((session) => session.session_id)).toEqual([
            "newest",
            "middle",
        ]);
    });

    it("removes aged sessions while preserving explicitly protected sessions", async () => {
        const root = await workspace();
        await createSession(root, "protected", "2025-01-01T00:00:00.000Z");
        await createSession(root, "expired", "2025-01-02T00:00:00.000Z");

        await expect(
            applyRetention(root, {
                max_age_days: 30,
                now: new Date("2026-01-01T00:00:00.000Z"),
                protected_session_ids: new Set(["protected"]),
            }),
        ).resolves.toEqual(["expired"]);
        expect((await listSessions(root)).map((session) => session.session_id)).toEqual([
            "protected",
        ]);
    });
});
