import { describe, expect, it, vi } from "vitest";

import type { RegisteredTool } from "./registry.js";
import { ToolRegistry } from "./registry.js";

function tool(
    name: string,
    execute = vi.fn().mockResolvedValue({
        content: "ok",
        is_error: false,
        outcome: "success",
    }),
): RegisteredTool {
    return {
        definition: {
            type: "function",
            function: { name, description: `${name} test tool`, parameters: { type: "object" } },
        },
        execute,
    };
}

function call(name: string, arguments_text: string) {
    return {
        id: "call-1",
        type: "function",
        function: { name, arguments: arguments_text },
    };
}

describe("ToolRegistry", () => {
    it("rejects duplicate names and returns defensive definitions", () => {
        const registry = new ToolRegistry().register(tool("inspect"));
        expect(() => registry.register(tool("inspect"))).toThrow("already registered");
        const definitions = registry.definitions();
        const first_definition = definitions[0]?.function;
        if (first_definition !== undefined) {
            first_definition.name = "mutated";
        }
        expect(registry.definitions()[0]?.function?.name).toBe("inspect");
    });

    it("merges registries atomically and rejects collisions", () => {
        const first = new ToolRegistry().register(tool("first"));
        const second = new ToolRegistry().register(tool("second"));
        first.merge(second);
        expect(first.definitions().map((definition) => definition.function?.name)).toEqual([
            "first",
            "second",
        ]);

        const collision_target = new ToolRegistry().register(tool("same"));
        const collision_source = new ToolRegistry().register(tool("new")).register(tool("same"));
        expect(() => collision_target.merge(collision_source)).toThrow("already registered");
        expect(
            collision_target.definitions().map((definition) => definition.function?.name),
        ).toEqual(["same"]);
    });

    it("rejects malformed and non-object arguments before calling a handler", async () => {
        const execute = vi.fn();
        const registry = new ToolRegistry().register(tool("inspect", execute));

        await expect(
            registry.execute(call("inspect", "{"), { workspace_root: "." }),
        ).resolves.toMatchObject({ outcome: "invalid_tool", is_error: true });
        await expect(
            registry.execute(call("inspect", "[]"), { workspace_root: "." }),
        ).resolves.toMatchObject({ outcome: "invalid_tool", is_error: true });
        expect(execute).not.toHaveBeenCalled();
    });

    it("normalizes unknown tools, handler failures, and cancellation as data", async () => {
        const registry = new ToolRegistry().register(
            tool("broken", vi.fn().mockRejectedValue(new Error("handler exploded"))),
        );
        await expect(
            registry.execute(call("missing", "{}"), { workspace_root: "." }),
        ).resolves.toMatchObject({ outcome: "invalid_tool" });
        await expect(
            registry.execute(call("broken", "{}"), { workspace_root: "." }),
        ).resolves.toMatchObject({ outcome: "error", content: "handler exploded" });
        const controller = new AbortController();
        controller.abort();
        await expect(
            registry.execute(call("broken", "{}"), {
                workspace_root: ".",
                signal: controller.signal,
            }),
        ).resolves.toMatchObject({ outcome: "cancelled" });
    });
});
