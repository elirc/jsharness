import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { parse as parseToml } from "smol-toml";

import { configFromEnvironment } from "./environment.js";
import {
    type ConfigLayer,
    type ConfigLayerSource,
    ConfigLayerStack,
    type ConfigObject,
} from "./layers.js";
import { DEFAULT_CONFIG, type VTCodeConfig, vtcodeConfigSchema } from "./schema.js";

export interface LoadConfigOptions {
    cwd?: string;
    userConfigPath?: string | false;
    workspaceConfigPath?: string | false;
    environment?: NodeJS.ProcessEnv;
    cliOverrides?: ConfigObject;
}

export interface LoadedConfig {
    config: VTCodeConfig;
    layers: readonly ConfigLayer[];
    origins: ReadonlyMap<string, ConfigLayerSource>;
}

export class ConfigFileError extends Error {
    constructor(
        readonly file: string,
        readonly operation: "read" | "parse",
        cause: unknown,
    ) {
        super(
            `Unable to ${operation} configuration ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        this.name = "ConfigFileError";
        this.cause = cause;
    }
}

export class ConfigValidationError extends Error {
    constructor(readonly issues: readonly ConfigValidationIssue[]) {
        super(
            issues
                .map((issue) => {
                    const source = issue.source;
                    const suffix = source === undefined ? "" : ` (from ${source.label})`;
                    return `${issue.path.join(".")}: ${issue.message}${suffix}`;
                })
                .join("\n"),
        );
        this.name = "ConfigValidationError";
    }
}

export interface ConfigValidationIssue {
    path: PropertyKey[];
    message: string;
    source?: ConfigLayerSource;
}

async function readTomlLayer(
    kind: "user" | "workspace",
    file: string,
): Promise<ConfigLayer | undefined> {
    let contents: string;
    try {
        contents = await readFile(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return undefined;
        }
        throw new ConfigFileError(file, "read", error);
    }

    try {
        const parsed = parseToml(contents);
        return {
            source: { kind, label: `${kind}:${file}`, file },
            config: parsed as ConfigObject,
        };
    } catch (error) {
        throw new ConfigFileError(file, "parse", error);
    }
}

function issuePath(path: PropertyKey[]): string {
    return path.map(String).join(".");
}

function issueSource(
    path: PropertyKey[],
    origins: ReadonlyMap<string, ConfigLayerSource>,
): ConfigLayerSource | undefined {
    for (let length = path.length; length > 0; length -= 1) {
        const source = origins.get(issuePath(path.slice(0, length)));
        if (source !== undefined) return source;
    }
    return undefined;
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
    const cwd = resolve(options.cwd ?? process.cwd());
    const userConfigPath =
        options.userConfigPath === false
            ? undefined
            : resolve(
                  options.userConfigPath ?? homedir(),
                  options.userConfigPath ? "" : ".vtcode/vtcode.toml",
              );
    const workspaceConfigPath =
        options.workspaceConfigPath === false
            ? undefined
            : resolve(
                  options.workspaceConfigPath ?? cwd,
                  options.workspaceConfigPath ? "" : "vtcode.toml",
              );

    const stack = new ConfigLayerStack([
        {
            source: { kind: "defaults", label: "built-in defaults" },
            config: DEFAULT_CONFIG as ConfigObject,
        },
    ]);

    if (userConfigPath !== undefined) {
        const layer = await readTomlLayer("user", userConfigPath);
        if (layer !== undefined) stack.push(layer);
    }
    if (workspaceConfigPath !== undefined) {
        const layer = await readTomlLayer("workspace", workspaceConfigPath);
        if (layer !== undefined) stack.push(layer);
    }

    const environmentConfig = configFromEnvironment(options.environment ?? process.env);
    if (Object.keys(environmentConfig).length > 0) {
        stack.push({
            source: { kind: "environment", label: "environment variables" },
            config: environmentConfig,
        });
    }
    if (options.cliOverrides !== undefined) {
        stack.push({
            source: { kind: "cli", label: "CLI overrides" },
            config: options.cliOverrides,
        });
    }

    const effective = stack.effectiveConfig();
    const result = vtcodeConfigSchema.safeParse(effective.config);
    if (!result.success) {
        const issues: ConfigValidationIssue[] = result.error.issues.map((issue) => ({
            path: issue.path,
            message: issue.message,
            source: issueSource(issue.path, effective.origins),
        }));
        throw new ConfigValidationError(issues);
    }

    return { config: result.data, layers: stack.layers(), origins: effective.origins };
}
