import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type LLMProvider, type LLMRequest, ScriptedProvider } from "@ctvodejs/llm";
import { discoverSkills } from "@ctvodejs/skills";
import { createSkillToolSet, type SkillToolSetOptions, ToolRegistry } from "@ctvodejs/tools";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentSession } from "./agent-session.js";
import { MemoryEventJournal } from "./journal.js";

const cleanupPaths: string[] = [];

afterEach(async () => {
    await Promise.all(
        cleanupPaths.splice(0).map((entry) => rm(entry, { recursive: true, force: true })),
    );
});

function toolTurn(callId: string, name: string, args: Record<string, unknown>): ScriptedProvider {
    return new ScriptedProvider([
        { event: { type: "tool_call.started", call_id: callId, name } },
        {
            event: {
                type: "tool_call.delta",
                call_id: callId,
                delta: JSON.stringify(args),
            },
        },
        {
            event: {
                type: "done",
                response: {
                    model: "scripted-skill-resource",
                    finish_reason: "tool_calls",
                    tool_references: [],
                },
            },
        },
    ]);
}

function finalTurn(content = "Used the activated review checklist."): ScriptedProvider {
    return new ScriptedProvider([
        { event: { type: "text.delta", delta: content } },
        {
            event: {
                type: "done",
                response: {
                    model: "scripted-skill-resource",
                    finish_reason: "stop",
                    tool_references: [],
                },
            },
        },
    ]);
}

function queuedProvider(providers: readonly ScriptedProvider[]): {
    provider: LLMProvider;
    requests: LLMRequest[];
} {
    const requests: LLMRequest[] = [];
    let requestIndex = 0;
    const fallback = new ScriptedProvider([]);
    return {
        requests,
        provider: {
            name: "skill-resource-queue",
            capabilities: (model) => (providers[0] ?? fallback).capabilities(model),
            validateRequest: (request) => (providers[0] ?? fallback).validateRequest(request),
            stream(request, options) {
                requests.push(structuredClone(request));
                const provider = providers[requestIndex];
                requestIndex += 1;
                if (provider === undefined) throw new Error("unexpected model request");
                return provider.stream(request, options);
            },
        },
    };
}

describe("configured skill resource agent session", () => {
    it("progressively activates, lists, reads, and continues with one reference", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-core-skill-resource-"));
        cleanupPaths.push(root);
        const skillPath = path.join(root, ".agents", "skills", "review-code");
        await mkdir(path.join(skillPath, "references"), { recursive: true });
        const instructions = "List the resources, then read references/checklist.md.";
        const reference = "Check correctness before style.";
        await writeFile(
            path.join(skillPath, "SKILL.md"),
            `---\nname: review-code\ndescription: Review code safely\n---\n${instructions}`,
        );
        await writeFile(path.join(skillPath, "references", "checklist.md"), reference);

        const discovery = await discoverSkills([
            { path: path.dirname(skillPath), scope: "repo", precedence: 30 },
        ]);
        const registry = new ToolRegistry();
        for (const tool of createSkillToolSet(discovery.skills)) registry.register(tool);
        const queue = queuedProvider([
            toolTurn("call-activate", "read_skill", { name: "review-code" }),
            toolTurn("call-list", "list_skill_resources", { name: "review-code" }),
            toolTurn("call-read", "read_skill_resource", {
                name: "review-code",
                resource_path: "references/checklist.md",
            }),
            finalTurn(),
        ]);
        const session = await AgentSession.create({
            thread_id: "thread-skill-resource",
            session_id: "session-skill-resource",
            model: "scripted-skill-resource",
            provider: queue.provider,
            journal: new MemoryEventJournal(),
            available_skills: discovery.skills,
            tool_definitions: registry.definitions(),
        });

        const outcome = await session.runWithTools(
            "Use the review-code skill and its checklist",
            (call, options) =>
                registry.execute(call, {
                    workspace_root: root,
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 3 },
        );

        expect(outcome).toMatchObject({
            type: "final",
            tool_rounds: 3,
            result: { response: { content: "Used the activated review checklist." } },
        });
        expect(queue.requests).toHaveLength(4);
        expect(queue.requests[0]?.system_prompt).toContain("review-code");
        expect(queue.requests[0]?.system_prompt).not.toContain(instructions);
        expect(queue.requests[0]?.system_prompt).not.toContain(reference);
        expect(queue.requests[1]?.messages.at(-1)).toMatchObject({
            role: "tool",
            content: instructions,
        });
        expect(queue.requests[2]?.messages.at(-1)?.content).toContain("references/checklist.md");
        expect(queue.requests[2]?.messages.at(-1)?.content).not.toContain(reference);
        expect(queue.requests[3]?.messages.at(-1)).toMatchObject({
            role: "tool",
            content: reference,
        });
    });

    it("executes an activated script only after approval and continues with output", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ctvodejs-core-skill-script-"));
        cleanupPaths.push(root);
        const skillPath = path.join(root, ".agents", "skills", "run-check");
        await mkdir(path.join(skillPath, "scripts"), { recursive: true });
        const instructions = "Run scripts/check.mjs with the requested label.";
        await writeFile(
            path.join(skillPath, "SKILL.md"),
            `---\nname: run-check\ndescription: Run a checked helper\n---\n${instructions}`,
        );
        await writeFile(
            path.join(skillPath, "scripts", "check.mjs"),
            "console.log(`checked:${process.argv[2]}`);\n",
        );
        const discovery = await discoverSkills([
            { path: path.dirname(skillPath), scope: "repo", precedence: 30 },
        ]);
        const policy: NonNullable<SkillToolSetOptions["script_execution"]>["policy"] = {
            evaluate: () => ({
                outcome: "needs_approval",
                reason: "skill code requires review",
                risk: "unknown",
            }),
        };
        const executor: NonNullable<SkillToolSetOptions["script_execution"]>["executor"] = {
            async execute(invocation, options = {}) {
                const output = `checked:${invocation.args.at(-1) ?? ""}\n`;
                options.emit?.({
                    type: "item.started",
                    item: {
                        id: "skill-script-command",
                        type: "command_execution",
                        command: invocation.program,
                        aggregated_output: "",
                        status: "in_progress",
                    },
                });
                options.emit?.({
                    type: "item.updated",
                    item: {
                        id: "skill-script-command",
                        type: "command_execution",
                        command: invocation.program,
                        aggregated_output: output,
                        status: "in_progress",
                    },
                });
                options.emit?.({
                    type: "item.completed",
                    item: {
                        id: "skill-script-command",
                        type: "command_execution",
                        command: invocation.program,
                        aggregated_output: output,
                        status: "completed",
                        exit_code: 0,
                    },
                });
                return {
                    stdout: output,
                    stderr: "",
                    exit_code: 0,
                    signal: null,
                    duration_ms: 1,
                    timed_out: false,
                    cancelled: false,
                    truncated: false,
                    dry_run: true,
                };
            },
        };
        const requestApproval = vi.fn().mockResolvedValue("allow");
        const registry = new ToolRegistry();
        for (const tool of createSkillToolSet(discovery.skills, {
            script_execution: {
                executor,
                policy,
                request_approval: requestApproval,
            },
        })) {
            registry.register(tool);
        }
        const queue = queuedProvider([
            toolTurn("call-activate-script", "read_skill", { name: "run-check" }),
            toolTurn("call-run-script", "run_skill_script", {
                name: "run-check",
                resource_path: "scripts/check.mjs",
                arguments: ["agent"],
            }),
            finalTurn("Executed the approved skill script."),
        ]);
        const journal = new MemoryEventJournal();
        const session = await AgentSession.create({
            thread_id: "thread-skill-script",
            session_id: "session-skill-script",
            model: "scripted-skill-resource",
            provider: queue.provider,
            journal,
            available_skills: discovery.skills,
            tool_definitions: registry.definitions(),
        });

        const outcome = await session.runWithTools(
            "Use run-check for agent",
            (call, options) =>
                registry.execute(call, {
                    workspace_root: root,
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 2 },
        );

        expect(outcome).toMatchObject({
            type: "final",
            tool_rounds: 2,
            result: { response: { content: "Executed the approved skill script." } },
        });
        expect(requestApproval).toHaveBeenCalledOnce();
        expect(queue.requests[0]?.system_prompt).not.toContain(instructions);
        expect(queue.requests[1]?.messages.at(-1)).toMatchObject({
            role: "tool",
            content: instructions,
        });
        expect(queue.requests[2]?.messages.at(-1)).toMatchObject({
            role: "tool",
            content: "checked:agent\n",
        });
        expect(journal.events.map((event) => event.type)).toEqual(
            expect.arrayContaining(["permission.requested", "permission.resolved", "item.updated"]),
        );
        expect(
            journal.events.some(
                (event) =>
                    event.type === "item.completed" && event.item.type === "command_execution",
            ),
        ).toBe(true);
    });
});
