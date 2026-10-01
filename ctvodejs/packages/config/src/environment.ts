import type { ConfigObject } from "./layers.js";

export class EnvironmentConfigError extends Error {
    constructor(
        readonly variable: string,
        message: string,
    ) {
        super(`${variable}: ${message}`);
        this.name = "EnvironmentConfigError";
    }
}

function parseBoolean(variable: string, value: string): boolean {
    if (["1", "true", "yes", "on"].includes(value.toLowerCase())) {
        return true;
    }
    if (["0", "false", "no", "off"].includes(value.toLowerCase())) {
        return false;
    }
    throw new EnvironmentConfigError(
        variable,
        `expected a boolean, received ${JSON.stringify(value)}`,
    );
}

function parseInteger(variable: string, value: string): number {
    if (!/^-?\d+$/.test(value)) {
        throw new EnvironmentConfigError(
            variable,
            `expected an integer, received ${JSON.stringify(value)}`,
        );
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
        throw new EnvironmentConfigError(variable, "integer is outside JavaScript's safe range");
    }
    return parsed;
}

export function configFromEnvironment(environment: NodeJS.ProcessEnv): ConfigObject {
    const config: ConfigObject = {};
    const set = (path: string[], value: string | number | boolean | undefined) => {
        if (value === undefined) {
            return;
        }
        let target = config;
        for (const segment of path.slice(0, -1)) {
            const next = target[segment];
            if (next === undefined) {
                target[segment] = {};
            }
            target = target[segment] as ConfigObject;
        }
        target[path.at(-1) as string] = value;
    };

    set(["agent", "provider"], environment.VTCODE_AGENT_PROVIDER);
    set(["agent", "default_model"], environment.VTCODE_AGENT_MODEL);
    if (environment.VTCODE_HARNESS_MAX_TOOL_CALLS_PER_TURN !== undefined) {
        set(
            ["agent", "harness", "max_tool_calls_per_turn"],
            parseInteger(
                "VTCODE_HARNESS_MAX_TOOL_CALLS_PER_TURN",
                environment.VTCODE_HARNESS_MAX_TOOL_CALLS_PER_TURN,
            ),
        );
    }
    if (environment.VTCODE_FULL_AUTO_ENABLED !== undefined) {
        set(
            ["automation", "full_auto", "enabled"],
            parseBoolean("VTCODE_FULL_AUTO_ENABLED", environment.VTCODE_FULL_AUTO_ENABLED),
        );
    }
    if (environment.VTCODE_FULL_AUTO_MAX_TURNS !== undefined) {
        set(
            ["automation", "full_auto", "max_turns"],
            parseInteger("VTCODE_FULL_AUTO_MAX_TURNS", environment.VTCODE_FULL_AUTO_MAX_TURNS),
        );
    }
    if (environment.VTCODE_DYNAMIC_CONTEXT_ENABLED !== undefined) {
        set(
            ["context", "dynamic", "enabled"],
            parseBoolean(
                "VTCODE_DYNAMIC_CONTEXT_ENABLED",
                environment.VTCODE_DYNAMIC_CONTEXT_ENABLED,
            ),
        );
    }
    if (environment.VTCODE_DYNAMIC_TOOL_OUTPUT_THRESHOLD !== undefined) {
        set(
            ["context", "dynamic", "tool_output_threshold"],
            parseInteger(
                "VTCODE_DYNAMIC_TOOL_OUTPUT_THRESHOLD",
                environment.VTCODE_DYNAMIC_TOOL_OUTPUT_THRESHOLD,
            ),
        );
    }

    return config;
}
