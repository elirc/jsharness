import { createHash } from "node:crypto";
import path from "node:path";

import type { JsonValue } from "@ctvodejs/llm";
import type { CommandPolicy, PolicyDecision } from "@ctvodejs/safety";
import {
    type DiscoveredSkill,
    listSkillResources,
    type LoadedSkill,
    type LoadedSkillResource,
    type LoadSkillOptions,
    readSkillResource,
    type SkillResource,
    type SkillResourceOptions,
} from "@ctvodejs/skills";

import { createCommandTool, type CommandToolDependencies } from "./command-tool.js";
import { createReadSkillTool } from "./read-skill-tool.js";
import type { RegisteredTool, ToolExecutionResult } from "./registry.js";

interface SkillToolDependencies {
    load_skill?: (skill: DiscoveredSkill, options?: LoadSkillOptions) => Promise<LoadedSkill>;
    list_resources?: (
        skill: DiscoveredSkill,
        options?: SkillResourceOptions,
    ) => Promise<SkillResource[]>;
    read_resource?: (
        skill: DiscoveredSkill,
        resourcePath: string,
        options?: SkillResourceOptions,
    ) => Promise<LoadedSkillResource>;
}

export interface SkillToolSetOptions extends SkillToolDependencies {
    max_resource_files?: number;
    max_resource_read_bytes?: number;
    script_execution?: SkillScriptExecutionOptions;
}

export interface SkillScriptInterpreter {
    extensions: readonly string[];
    program: string;
    prefix_args?: readonly string[];
}

export interface SkillScriptExecutionOptions extends CommandToolDependencies {
    interpreters?: readonly SkillScriptInterpreter[];
}

function errorResult(outcome: "cancelled" | "error" | "invalid_tool", content: string) {
    return { content, is_error: true, outcome } as const;
}

function isAbort(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

function resourceError(error: unknown, signal?: AbortSignal): ToolExecutionResult {
    if (signal?.aborted || isAbort(error)) {
        return errorResult("cancelled", "Skill resource access was cancelled.");
    }
    return errorResult(
        "error",
        `Skill resource access failed: ${error instanceof Error ? error.message : String(error)}`,
    );
}

function contentHash(content: string): string {
    return createHash("sha256").update(content, "utf8").digest("hex");
}

function scriptArguments(value: JsonValue | undefined): string[] {
    if (value === undefined) return [];
    if (
        !Array.isArray(value) ||
        value.length > 64 ||
        value.some((entry) => typeof entry !== "string" || entry.length > 4_096)
    ) {
        throw new TypeError("arguments must contain at most 64 strings of at most 4096 characters");
    }
    return [...value] as string[];
}

function scriptSegments(resourcePath: string): string[] {
    if (resourcePath === "" || resourcePath.includes("\\") || path.posix.isAbsolute(resourcePath)) {
        throw new TypeError("script resource_path must be a relative POSIX path");
    }
    const segments = resourcePath.split("/");
    if (
        segments.length < 2 ||
        segments[0] !== "scripts" ||
        segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
        throw new TypeError("script resource_path must identify a file beneath scripts/");
    }
    return segments;
}

function interpreterFor(
    resourcePath: string,
    options: SkillScriptExecutionOptions,
): SkillScriptInterpreter {
    const interpreters = options.interpreters ?? [
        { extensions: [".js", ".cjs", ".mjs"], program: process.execPath },
    ];
    const extension = path.posix.extname(resourcePath).toLowerCase();
    const interpreter = interpreters.find((candidate) =>
        candidate.extensions.some((value) => value.toLowerCase() === extension),
    );
    if (interpreter === undefined || interpreter.program.trim() === "") {
        throw new TypeError(`unsupported skill script extension: ${extension || "(none)"}`);
    }
    return interpreter;
}

function approvalRequiredPolicy(policy: CommandPolicy): CommandPolicy {
    return {
        evaluate(command): PolicyDecision {
            const decision = policy.evaluate(command);
            if (decision.outcome !== "allow") return decision;
            return {
                outcome: "needs_approval",
                reason: "skill-owned code requires explicit approval before execution",
                risk: "unknown",
            };
        },
    };
}

function catalog(skills: readonly DiscoveredSkill[]): {
    byName: Map<string, DiscoveredSkill>;
    names: string[];
} {
    if (skills.length === 0)
        throw new RangeError("skill tools require at least one discovered skill");
    const byName = new Map<string, DiscoveredSkill>();
    for (const skill of skills) {
        if (byName.has(skill.manifest.name)) {
            throw new Error(`duplicate skill in resource catalog: ${skill.manifest.name}`);
        }
        byName.set(skill.manifest.name, structuredClone(skill));
    }
    return { byName, names: [...byName.keys()].sort((left, right) => left.localeCompare(right)) };
}

function requestedSkill(
    args: Record<string, JsonValue>,
    byName: ReadonlyMap<string, DiscoveredSkill>,
    activatedNames: ReadonlySet<string>,
): { skill: DiscoveredSkill } | { error: ToolExecutionResult } {
    const name = args.name;
    if (typeof name !== "string" || name.trim() === "") {
        return { error: errorResult("invalid_tool", "name must be a non-empty string") };
    }
    const skill = byName.get(name);
    if (skill === undefined) {
        return { error: errorResult("invalid_tool", `Unknown skill: ${name}`) };
    }
    if (!activatedNames.has(name)) {
        return {
            error: errorResult(
                "invalid_tool",
                `Skill '${name}' must be activated with read_skill before accessing resources.`,
            ),
        };
    }
    return { skill };
}

/**
 * Create the shared activation and resource tools for one immutable discovery catalog.
 * Resource access remains unavailable until this set's read_skill succeeds.
 */
export function createSkillToolSet(
    skills: readonly DiscoveredSkill[],
    options: SkillToolSetOptions = {},
): readonly RegisteredTool[] {
    const { byName, names } = catalog(skills);
    const activatedNames = new Set<string>();
    const listResources = options.list_resources ?? listSkillResources;
    const readResource = options.read_resource ?? readSkillResource;
    const readSkillTool = createReadSkillTool(skills, {
        load_skill: options.load_skill,
        on_activated: (skill) => activatedNames.add(skill.manifest.name),
    });

    const listTool: RegisteredTool = {
        definition: {
            type: "function",
            function: {
                name: "list_skill_resources",
                description:
                    "List bounded metadata for references, scripts, and assets in one activated skill.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["name"],
                    properties: { name: { type: "string", enum: names } },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            const selected = requestedSkill(args, byName, activatedNames);
            if ("error" in selected) return selected.error;
            try {
                const resources = await listResources(selected.skill, {
                    signal: context.signal,
                    max_files: options.max_resource_files,
                });
                return {
                    content: JSON.stringify(resources),
                    is_error: false,
                    outcome: "success",
                    metadata: {
                        skill_name: selected.skill.manifest.name,
                        resource_count: resources.length,
                    },
                };
            } catch (error) {
                return resourceError(error, context.signal);
            }
        },
    };

    const readResourceTool: RegisteredTool = {
        definition: {
            type: "function",
            function: {
                name: "read_skill_resource",
                description:
                    "Read one bounded UTF-8 resource from an activated skill by its listed relative path.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["name", "resource_path"],
                    properties: {
                        name: { type: "string", enum: names },
                        resource_path: { type: "string", minLength: 1 },
                    },
                },
            },
            strict: true,
        },
        async execute(args, context) {
            const selected = requestedSkill(args, byName, activatedNames);
            if ("error" in selected) return selected.error;
            const resourcePath = args.resource_path;
            if (typeof resourcePath !== "string" || resourcePath.trim() === "") {
                return errorResult("invalid_tool", "resource_path must be a non-empty string");
            }
            try {
                const resource = await readResource(selected.skill, resourcePath, {
                    signal: context.signal,
                    max_read_bytes: options.max_resource_read_bytes,
                });
                const metadata: Record<string, JsonValue> = {
                    skill_name: selected.skill.manifest.name,
                    resource_path: resource.resource_path,
                    resource_kind: resource.kind,
                    size_bytes: resource.size_bytes,
                    encoding: resource.encoding,
                };
                return {
                    content:
                        resource.encoding === "utf8"
                            ? resource.content
                            : `Binary resource '${resource.resource_path}' was not loaded into model context.`,
                    is_error: false,
                    outcome: "success",
                    metadata,
                };
            } catch (error) {
                return resourceError(error, context.signal);
            }
        },
    };

    const tools: RegisteredTool[] = [readSkillTool, listTool, readResourceTool];
    if (options.script_execution !== undefined) {
        const execution = options.script_execution;
        tools.push({
            definition: {
                type: "function",
                function: {
                    name: "run_skill_script",
                    description:
                        "Propose one script from an activated skill for policy evaluation and explicit approval.",
                    parameters: {
                        type: "object",
                        additionalProperties: false,
                        required: ["name", "resource_path"],
                        properties: {
                            name: { type: "string", enum: names },
                            resource_path: { type: "string", minLength: 1 },
                            arguments: {
                                type: "array",
                                maxItems: 64,
                                items: { type: "string", maxLength: 4_096 },
                            },
                            timeout_ms: { type: "integer", minimum: 1, maximum: 600_000 },
                            max_output_bytes: {
                                type: "integer",
                                minimum: 1,
                                maximum: 1_048_576,
                            },
                        },
                    },
                },
                strict: true,
            },
            async execute(args, context) {
                const selected = requestedSkill(args, byName, activatedNames);
                if ("error" in selected) return selected.error;
                try {
                    const resourcePath = args.resource_path;
                    if (typeof resourcePath !== "string") {
                        throw new TypeError("resource_path must be a string");
                    }
                    const segments = scriptSegments(resourcePath);
                    const interpreter = interpreterFor(resourcePath, execution);
                    const modelArguments = scriptArguments(args.arguments);
                    const approvedResource = await readResource(selected.skill, resourcePath, {
                        signal: context.signal,
                        max_read_bytes: options.max_resource_read_bytes,
                    });
                    if (
                        approvedResource.kind !== "script" ||
                        approvedResource.encoding !== "utf8" ||
                        approvedResource.resource_path !== resourcePath
                    ) {
                        throw new TypeError(
                            "skill script must be a contained UTF-8 script resource",
                        );
                    }
                    const approvedHash = contentHash(approvedResource.content);
                    const commandTool = createCommandTool({
                        ...execution,
                        policy: approvalRequiredPolicy(execution.policy),
                        before_execute: async (invocation, hookOptions) => {
                            const currentResource = await readResource(
                                selected.skill,
                                resourcePath,
                                {
                                    signal: hookOptions.signal,
                                    max_read_bytes: options.max_resource_read_bytes,
                                },
                            );
                            if (
                                currentResource.encoding !== "utf8" ||
                                currentResource.kind !== "script" ||
                                contentHash(currentResource.content) !== approvedHash
                            ) {
                                throw new Error(
                                    "skill script changed after approval was requested",
                                );
                            }
                            await execution.before_execute?.(invocation, hookOptions);
                        },
                    });
                    const commandArgs: Record<string, JsonValue> = {
                        program: interpreter.program,
                        args: [
                            ...(interpreter.prefix_args ?? []),
                            path.join(selected.skill.skill_path, ...segments),
                            ...modelArguments,
                        ],
                        cwd: selected.skill.skill_path,
                    };
                    if (typeof args.timeout_ms === "number") {
                        commandArgs.timeout_ms = args.timeout_ms;
                    }
                    if (typeof args.max_output_bytes === "number") {
                        commandArgs.max_output_bytes = args.max_output_bytes;
                    }
                    const result = await commandTool.execute(commandArgs, context);
                    return {
                        ...result,
                        metadata: {
                            ...result.metadata,
                            skill_name: selected.skill.manifest.name,
                            resource_path: resourcePath,
                        },
                    };
                } catch (error) {
                    return resourceError(error, context.signal);
                }
            },
        });
    }

    return tools;
}
