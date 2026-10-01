import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    serializeVersionedThreadEvent,
    type ThreadEvent,
    wrapThreadEvent,
} from "@ctvodejs/exec-events";
import { afterEach, describe, expect, it } from "vitest";

import { SessionEventStore } from "./session-store.js";
import { InvalidSessionIdError, SessionCorruptionError } from "./types.js";

const cleanup_paths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanup_paths.splice(0).map((entry) => rm(entry, { force: true, recursive: true })),
    );
});

async function workspace(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-session-"));
    cleanup_paths.push(root);
    return root;
}

const turn_started: ThreadEvent = { type: "turn.started" };
const turn_completed: ThreadEvent = {
    type: "turn.completed",
    usage: {
        input_tokens: 1,
        cached_input_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 1,
    },
};

function message(id: string, text: string): ThreadEvent {
    return {
        type: "item.completed",
        item: { id, type: "agent_message", text },
    };
}

describe("SessionEventStore", () => {
    it("persists, replays, and reconstructs a Unicode turn by byte offsets", async () => {
        const root = await workspace();
        const clock = () => new Date("2026-01-02T03:04:05.000Z");
        const store = await SessionEventStore.open({
            workspace_root: root,
            session_id: "session-1",
            clock,
        });
        const events: ThreadEvent[] = [
            { type: "thread.started", thread_id: "thread-1" },
            turn_started,
            message("message-1", "こんにちは 👋"),
            turn_completed,
        ];

        await store.appendMany(events);

        expect(store.manifest()).toMatchObject({
            session_id: "session-1",
            status: "running",
            event_count: 4,
            turn_count: 1,
            updated_at: "2026-01-02T03:04:05.000Z",
        });
        await expect(store.reconstructTurn(1)).resolves.toEqual(events.slice(1));
        await expect(store.replay()).resolves.toEqual(events);
        const lines = (await readFile(store.events_path, "utf8")).trim().split("\n");
        expect(lines.map((line) => JSON.parse(line))).toEqual(
            events.map((event) => serializeVersionedThreadEvent(wrapThreadEvent(event))),
        );
    });

    it("serializes concurrent callers without interleaving JSON lines", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({
            workspace_root: root,
            session_id: "concurrent",
        });
        await store.append(turn_started);

        const messages = Array.from({ length: 25 }, (_, index) =>
            message(`message-${index}`, `${index}`),
        );
        await Promise.all(messages.map((event) => store.append(event)));
        await store.append(turn_completed);

        const replayed = await store.replay();
        expect(replayed).toEqual([turn_started, ...messages, turn_completed]);
        expect(store.manifest()).toMatchObject({ event_count: 27, turn_count: 1 });
    }, 15_000);

    it("preserves forward-compatible unknown event wire types", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({
            workspace_root: root,
            session_id: "future-event",
        });
        const event: ThreadEvent = {
            type: "unknown",
            original_type: "future.checkpointed",
            payload: { checkpoint_id: "checkpoint-1" },
        };

        await store.append(event);

        const envelope = JSON.parse((await readFile(store.events_path, "utf8")).trim());
        expect(envelope.event).toEqual({
            type: "future.checkpointed",
            checkpoint_id: "checkpoint-1",
        });
        await expect(store.replay()).resolves.toEqual([event]);
    });

    it("rebuilds stale derived files from the canonical event log", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({ workspace_root: root, session_id: "rebuild" });
        await store.appendMany([turn_started, message("one", "payload"), turn_completed]);
        const stale_manifest = { ...store.manifest(), event_count: 0, log_size_bytes: 0 };
        await writeFile(
            path.join(store.session_directory, "manifest.json"),
            JSON.stringify(stale_manifest),
        );

        const reopened = await SessionEventStore.open({
            workspace_root: root,
            session_id: "rebuild",
        });
        expect(reopened.manifest()).toMatchObject({ event_count: 3, turn_count: 1 });
        await expect(reopened.reconstructTurn(1)).resolves.toEqual([
            turn_started,
            message("one", "payload"),
            turn_completed,
        ]);
    });

    it("rebuilds derived files whose generations show a split atomic update", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({
            workspace_root: root,
            session_id: "generation",
        });
        await store.appendMany([turn_started, message("one", "payload"), turn_completed]);
        await writeFile(
            path.join(store.session_directory, "index", "turns.json"),
            JSON.stringify({ schema_version: 1, generation: 0, in_turn: false, entries: [] }),
        );

        const reopened = await SessionEventStore.open({
            workspace_root: root,
            session_id: "generation",
        });
        expect(reopened.turnIndex()).toMatchObject({ generation: 3, in_turn: false });
        expect(reopened.turnIndex().entries).toHaveLength(1);
    });

    it("truncates a partial crash tail before accepting new appends", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({
            workspace_root: root,
            session_id: "crash-tail",
        });
        await store.append(turn_started);
        const valid_size = store.manifest().log_size_bytes;
        await appendFile(store.events_path, '{"schema_version":"1.0",');

        const reopened = await SessionEventStore.open({
            workspace_root: root,
            session_id: "crash-tail",
        });
        expect(reopened.manifest().log_size_bytes).toBe(valid_size);
        await reopened.append(turn_completed);
        await expect(reopened.replay()).resolves.toEqual([turn_started, turn_completed]);
    });

    it("rejects corruption in a complete interior line", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({ workspace_root: root, session_id: "corrupt" });
        await store.append(turn_started);
        await appendFile(store.events_path, "{not-json}\n");

        await expect(
            SessionEventStore.open({ workspace_root: root, session_id: "corrupt" }),
        ).rejects.toBeInstanceOf(SessionCorruptionError);
    });

    it("rejects traversal and Windows device names as session identifiers", async () => {
        const root = await workspace();
        await expect(
            SessionEventStore.open({ workspace_root: root, session_id: "../outside" }),
        ).rejects.toBeInstanceOf(InvalidSessionIdError);
        await expect(
            SessionEventStore.open({ workspace_root: root, session_id: "CON" }),
        ).rejects.toBeInstanceOf(InvalidSessionIdError);
    });

    it("supports an explicit durable close and refuses later appends", async () => {
        const root = await workspace();
        const store = await SessionEventStore.open({ workspace_root: root, session_id: "closed" });
        await store.append(turn_started);
        await store.close({ durable: true });

        await expect(store.append(turn_completed)).rejects.toThrow("store is closed");
    });
});
