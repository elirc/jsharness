import { describe, expect, it } from "vitest";

import { ConfigLayerStack, type ConfigLayerKind } from "./layers.js";

const orderedKinds: ConfigLayerKind[] = ["defaults", "user", "workspace", "environment", "cli"];

describe("ConfigLayerStack", () => {
    it.each(
        orderedKinds.map((winningKind, winningIndex) => ({
            expected: winningKind,
            includedKinds: orderedKinds.slice(0, winningIndex + 1),
            winningKind,
        })),
    )("gives $winningKind precedence over every lower layer", ({ expected, includedKinds }) => {
        const stack = new ConfigLayerStack(
            includedKinds.map((kind) => ({
                source: { kind, label: kind },
                config: { agent: { provider: kind } },
            })),
        );

        const effective = stack.effectiveConfig();
        expect(effective.config).toMatchObject({ agent: { provider: expected } });
        expect(effective.origins.get("agent.provider")?.kind).toBe(expected);
    });

    it("deep-merges objects and replaces arrays", () => {
        const stack = new ConfigLayerStack([
            {
                source: { kind: "defaults", label: "defaults" },
                config: {
                    agent: { provider: "openrouter", default_model: "model-a" },
                    tools: ["read", "write"],
                },
            },
            {
                source: { kind: "workspace", label: "workspace" },
                config: { agent: { provider: "anthropic" }, tools: ["read"] },
            },
        ]);

        expect(stack.effectiveConfig().config).toEqual({
            agent: { provider: "anthropic", default_model: "model-a" },
            tools: ["read"],
        });
    });

    it("uses insertion order when two layers have equal precedence", () => {
        const stack = new ConfigLayerStack([
            { source: { kind: "workspace", label: "first" }, config: { value: 1 } },
            { source: { kind: "workspace", label: "second" }, config: { value: 2 } },
        ]);

        expect(stack.effectiveConfig().config.value).toBe(2);
    });
});
