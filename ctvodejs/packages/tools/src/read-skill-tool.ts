import type { JsonValue } from "@ctvodejs/llm";
import {
    type DiscoveredSkill,
    type LoadedSkill,
    loadSkill,
    type LoadSkillOptions,
} from "@ctvodejs/skills";

import type { RegisteredTool, ToolExecutionResult } from "./registry.js";

export interface ReadSkillToolOptions {
    load_skill?: (skill: DiscoveredSkill, options?: LoadSkillOptions) => Promise<LoadedSkill>;
    on_activated?: (skill: LoadedSkill) => void;
}

function errorResult(outcome: "cancelled" | "error" | "invalid_tool", content: string) {
    return { content, is_error: true, outcome } as const;
}

function isAbort(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

/** Activate one exact member of an already-discovered skill catalog. */
export function createReadSkillTool(
    skills: readonly DiscoveredSkill[],
    options: ReadSkillToolOptions = {},
): RegisteredTool {
    if (skills.length === 0) {
        throw new RangeError("read_skill requires at least one discovered skill");
    }
    const skillsByName = new Map<string, DiscoveredSkill>();
    for (const skill of skills) {
        if (skillsByName.has(skill.manifest.name)) {
            throw new Error(`duplicate skill in read_skill catalog: ${skill.manifest.name}`);
        }
        skillsByName.set(skill.manifest.name, structuredClone(skill));
    }
    const skillNames = [...skillsByName.keys()].sort((left, right) => left.localeCompare(right));
    const loader = options.load_skill ?? loadSkill;

    return {
        definition: {
            type: "function",
            function: {
                name: "read_skill",
                description:
                    "Load the instructions for one exact skill name from the advertised catalog.",
                parameters: {
                    type: "object",
                    additionalProperties: false,
                    required: ["name"],
                    properties: { name: { type: "string", enum: skillNames } },
                },
            },
            strict: true,
        },
        async execute(args, context): Promise<ToolExecutionResult> {
            const name = args.name;
            if (typeof name !== "string" || name.trim() === "") {
                return errorResult("invalid_tool", "name must be a non-empty string");
            }
            const skill = skillsByName.get(name);
            if (skill === undefined) {
                return errorResult("invalid_tool", `Unknown skill: ${name}`);
            }
            if (context.signal?.aborted) {
                return errorResult("cancelled", "Skill activation was cancelled.");
            }
            try {
                const loaded = await loader(skill, { signal: context.signal });
                if (context.signal?.aborted) {
                    return errorResult("cancelled", "Skill activation was cancelled.");
                }
                options.on_activated?.(loaded);
                const metadata: Record<string, JsonValue> = {
                    skill_name: loaded.manifest.name,
                    scope: loaded.scope,
                    instruction_characters: loaded.instructions.length,
                };
                return {
                    content: loaded.instructions,
                    is_error: false,
                    outcome: "success",
                    metadata,
                };
            } catch (error) {
                if (context.signal?.aborted || isAbort(error)) {
                    return errorResult("cancelled", "Skill activation was cancelled.");
                }
                return errorResult(
                    "error",
                    `Skill activation failed: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        },
    };
}
