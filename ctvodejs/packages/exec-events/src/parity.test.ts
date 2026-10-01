import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    knownThreadEventSchema,
    knownThreadItemSchema,
    parseThreadEvent,
    serializeThreadEvent,
} from "./index.js";

const rustFixturePath = new URL("../fixtures/rust-thread-events.json", import.meta.url);
const rustEvents = JSON.parse(readFileSync(rustFixturePath, "utf8")) as unknown[];

describe("Rust ThreadEvent parity fixtures", () => {
    it.each(rustEvents.map((event, index) => [index, event] as const))(
        "round-trips fixture %i without changing its wire shape",
        (_index, wireEvent) => {
            expect(serializeThreadEvent(parseThreadEvent(wireEvent))).toEqual(wireEvent);
        },
    );

    it("covers every top-level discriminator", () => {
        const expectedTypes = knownThreadEventSchema.options.map(
            (option) => option.shape.type.value,
        );
        const fixtureTypes = new Set(rustEvents.map((event) => (event as { type: string }).type));

        expect([...fixtureTypes].sort()).toEqual([...expectedTypes].sort());
    });

    it("covers every nested item discriminator", () => {
        const expectedTypes = knownThreadItemSchema.options.map(
            (option) => option.shape.type.value,
        );
        const fixtureTypes = new Set(
            rustEvents.flatMap((event) => {
                const item = (event as { item?: { type?: string } }).item;
                return item?.type === undefined ? [] : [item.type];
            }),
        );

        expect([...fixtureTypes].sort()).toEqual([...expectedTypes].sort());
    });

    it("preserves an unknown nested item without accepting malformed known items", () => {
        const futureEvent = {
            type: "item.started",
            item: { id: "item-1", type: "artifact_preview", mime_type: "text/html" },
        };

        expect(serializeThreadEvent(parseThreadEvent(futureEvent))).toEqual(futureEvent);
        expect(() =>
            parseThreadEvent({ type: "item.started", item: { type: "agent_message", text: "hi" } }),
        ).toThrow();
    });
});
