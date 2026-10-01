import { describe, expect, it } from "vitest";

import { configFromEnvironment, EnvironmentConfigError } from "./environment.js";

describe("configFromEnvironment", () => {
    it("coerces documented booleans and integers", () => {
        expect(
            configFromEnvironment({
                VTCODE_AGENT_PROVIDER: "anthropic",
                VTCODE_FULL_AUTO_ENABLED: "yes",
                VTCODE_FULL_AUTO_MAX_TURNS: "12",
                VTCODE_DYNAMIC_CONTEXT_ENABLED: "0",
            }),
        ).toEqual({
            agent: { provider: "anthropic" },
            automation: { full_auto: { enabled: true, max_turns: 12 } },
            context: { dynamic: { enabled: false } },
        });
    });

    it("names the invalid environment variable", () => {
        expect(() => configFromEnvironment({ VTCODE_FULL_AUTO_ENABLED: "sometimes" })).toThrow(
            new EnvironmentConfigError(
                "VTCODE_FULL_AUTO_ENABLED",
                'expected a boolean, received "sometimes"',
            ),
        );
    });
});
