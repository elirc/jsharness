import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalMcpToolName } from "@ctvodejs/mcp";
import { describe, expect, it, vi } from "vitest";

import { runCli } from "./index.js";

function captureIo() {
    const stdout: string[] = [];
    const stderr: string[] = [];

    return {
        io: {
            stdout: (line: string) => stdout.push(line),
            stderr: (line: string) => stderr.push(line),
        },
        stderr,
        stdout,
    };
}

describe("runCli", () => {
    it("emits a complete demo lifecycle", async () => {
        const capture = captureIo();

        expect(await runCli(["event-demo"], capture.io)).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            { type: "thread.started", thread_id: "demo-thread" },
            {
                type: "item.started",
                item: {
                    id: "message-1",
                    type: "agent_message",
                    text: "Starting the demo.",
                },
            },
            {
                type: "item.completed",
                item: { id: "message-1", type: "agent_message", text: "Demo complete." },
            },
            expect.objectContaining({
                type: "thread.completed",
                thread_id: "demo-thread",
                subtype: "success",
            }),
        ]);
    });

    it("returns a usage error for unknown commands", async () => {
        const capture = captureIo();

        expect(await runCli(["not-a-command"], capture.io)).toBe(2);
        expect(capture.stderr).toEqual(["Unknown command: not-a-command"]);
    });

    it("validates configuration through an injected loader", async () => {
        const capture = captureIo();
        const loadConfig = vi
            .fn()
            .mockResolvedValue({ config: {}, layers: [{}, {}], origins: new Map() });

        expect(await runCli(["config-check", "custom.toml"], capture.io, { loadConfig })).toBe(0);
        expect(loadConfig).toHaveBeenCalledWith({ workspaceConfigPath: "custom.toml" });
        expect(capture.stdout).toEqual(["Configuration valid (2 active layers)."]);
    });

    it("runs the provider-neutral LLM demo offline", async () => {
        const capture = captureIo();

        expect(await runCli(["llm-demo"], capture.io)).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout).toEqual(["Provider-neutral streaming works."]);
    });

    it("runs the MCP lifecycle and tool-call demo through an injected boundary", async () => {
        const capture = captureIo();
        const runMcpDemo = vi.fn().mockResolvedValue({
            content: "fixture output",
            server_name: "fixture",
            tool_name: canonicalMcpToolName("fixture", "echo"),
        });

        expect(await runCli(["mcp-demo"], capture.io, { loadConfig: vi.fn(), runMcpDemo })).toBe(0);
        expect(runMcpDemo).toHaveBeenCalledOnce();
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                content: "fixture output",
                server_name: "fixture",
                tool_name: canonicalMcpToolName("fixture", "echo"),
            },
        ]);
    });

    it("runs the real MCP transcript fully offline", async () => {
        const capture = captureIo();

        expect(await runCli(["mcp-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                content: "hello from MCP",
                server_name: "fixture",
                tool_name: canonicalMcpToolName("fixture", "echo"),
            },
        ]);
    });

    it("runs the MCP stdio demo through an injected process boundary", async () => {
        const capture = captureIo();
        const runMcpStdioDemo = vi.fn().mockResolvedValue({
            content: "stdio output",
            server_name: "stdio-fixture",
            tool_name: canonicalMcpToolName("stdio-fixture", "echo"),
        });

        expect(
            await runCli(["mcp-stdio-demo"], capture.io, {
                loadConfig: vi.fn(),
                runMcpStdioDemo,
            }),
        ).toBe(0);
        expect(runMcpStdioDemo).toHaveBeenCalledOnce();
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                content: "stdio output",
                server_name: "stdio-fixture",
                tool_name: canonicalMcpToolName("stdio-fixture", "echo"),
            },
        ]);
    });

    it("runs the real MCP stdio subprocess fixture", async () => {
        const capture = captureIo();

        expect(await runCli(["mcp-stdio-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                content: "hello over stdio",
                server_name: "stdio-fixture",
                tool_name: canonicalMcpToolName("stdio-fixture", "echo"),
            },
        ]);
    });

    it("runs the MCP HTTP demo through an injected network boundary", async () => {
        const capture = captureIo();
        const runMcpHttpDemo = vi.fn().mockResolvedValue({
            content: "HTTP output",
            server_name: "http-fixture",
            tool_name: canonicalMcpToolName("http-fixture", "echo"),
        });

        expect(
            await runCli(["mcp-http-demo"], capture.io, {
                loadConfig: vi.fn(),
                runMcpHttpDemo,
            }),
        ).toBe(0);
        expect(runMcpHttpDemo).toHaveBeenCalledOnce();
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                content: "HTTP output",
                server_name: "http-fixture",
                tool_name: canonicalMcpToolName("http-fixture", "echo"),
            },
        ]);
    });

    it("runs the real Streamable HTTP fixture and cleans up its session", async () => {
        const capture = captureIo();

        expect(await runCli(["mcp-http-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                content: "hello over Streamable HTTP",
                server_name: "http-fixture",
                tool_name: canonicalMcpToolName("http-fixture", "echo"),
            },
        ]);
    });

    it("checks one configured MCP server through injected boundaries", async () => {
        const capture = captureIo();
        const loaded = {
            config: {
                mcp: {
                    enabled: true,
                    providers: [],
                    requirements: { allowed_stdio_commands: [] },
                    max_concurrent_connections: 1,
                    request_timeout_seconds: 1,
                },
            },
            layers: [],
            origins: new Map(),
        };
        const loadConfig = vi.fn().mockResolvedValue(loaded);
        const runMcpServerCheck = vi.fn().mockResolvedValue({
            provider_name: "fixture",
            tool_count: 2,
            tools: ["echo", "environment"],
        });

        expect(
            await runCli(["mcp-server-check", "fixture", "custom.toml"], capture.io, {
                loadConfig,
                runMcpServerCheck,
            }),
        ).toBe(0);
        expect(loadConfig).toHaveBeenCalledWith({ workspaceConfigPath: "custom.toml" });
        expect(runMcpServerCheck).toHaveBeenCalledWith(
            "fixture",
            loaded.config.mcp,
            process.cwd(),
            process.env,
        );
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            { provider_name: "fixture", tool_count: 2, tools: ["echo", "environment"] },
        ]);
    });

    it("checks provider configuration without printing the API key", async () => {
        const capture = captureIo();
        const apiKey = "secret-test-key";

        expect(
            await runCli(["provider-check", "openai"], capture.io, {
                loadConfig: vi.fn(),
                environment: { OPENAI_API_KEY: apiKey },
            }),
        ).toBe(0);
        expect(capture.stdout).toEqual(["openai provider configuration is valid."]);
        expect(JSON.stringify(capture)).not.toContain(apiKey);
    });

    it("checks Anthropic configuration locally without making a request", async () => {
        const capture = captureIo();
        const apiKey = "secret-anthropic-key";

        expect(
            await runCli(["provider-check", "anthropic"], capture.io, {
                loadConfig: vi.fn(),
                environment: { ANTHROPIC_API_KEY: apiKey },
            }),
        ).toBe(0);
        expect(capture.stdout).toEqual(["anthropic provider configuration is valid."]);
        expect(JSON.stringify(capture)).not.toContain(apiKey);
    });

    it("lists skill metadata without printing instruction bodies", async () => {
        const capture = captureIo();
        const skillsRoot = await mkdtemp(path.join(tmpdir(), "ctvodejs-cli-skills-"));
        const skillPath = path.join(skillsRoot, "review-code");
        await mkdir(skillPath);
        await writeFile(
            path.join(skillPath, "SKILL.md"),
            "---\nname: review-code\ndescription: Review code changes.\n---\nSECRET INSTRUCTIONS",
        );

        expect(await runCli(["skills-list", skillsRoot], capture.io)).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                name: "review-code",
                description: "Review code changes.",
                scope: "repo",
                path: skillPath,
            },
        ]);
        expect(JSON.stringify(capture)).not.toContain("SECRET INSTRUCTIONS");
        await rm(skillsRoot, { force: true, recursive: true });
    });

    it("inspects command policy without executing the command", async () => {
        const capture = captureIo();
        const evaluate = vi.fn().mockReturnValue({
            outcome: "needs_approval",
            reason: "review this command",
            risk: "unknown",
        });

        expect(
            await runCli(["exec-policy", "custom-tool", "run"], capture.io, {
                loadConfig: vi.fn(),
                commandPolicy: { evaluate },
            }),
        ).toBe(0);
        expect(evaluate).toHaveBeenCalledWith({
            program: "custom-tool",
            args: ["run"],
            cwd: process.cwd(),
        });
        expect(capture.stdout.map((line) => JSON.parse(line))).toEqual([
            { outcome: "needs_approval", reason: "review this command", risk: "unknown" },
        ]);
    });

    it("lists and inspects sessions through read-only dependencies", async () => {
        const capture = captureIo();
        const manifest = {
            schema_version: 1 as const,
            generation: 4,
            session_id: "session-1",
            status: "completed" as const,
            event_count: 4,
            turn_count: 1,
            log_size_bytes: 100,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:01:00.000Z",
        };
        const listSessions = vi.fn().mockResolvedValue([manifest]);
        const readSessionManifest = vi.fn().mockResolvedValue(manifest);
        const dependencies = { loadConfig: vi.fn(), listSessions, readSessionManifest };

        expect(await runCli(["session-list", "workspace"], capture.io, dependencies)).toBe(0);
        expect(
            await runCli(["session-inspect", "session-1", "workspace"], capture.io, dependencies),
        ).toBe(0);
        expect(listSessions).toHaveBeenCalledWith("workspace");
        expect(readSessionManifest).toHaveBeenCalledWith("workspace", "session-1");
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout).toHaveLength(2);
    });

    it("runs the offline agent demo through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentDemo = vi.fn().mockResolvedValue({
            content: "Offline agent received: review this",
            session_id: "demo-1",
        });

        expect(
            await runCli(["agent-demo", "review", "this"], capture.io, {
                loadConfig: vi.fn(),
                runAgentDemo,
            }),
        ).toBe(0);
        expect(runAgentDemo).toHaveBeenCalledWith("review this");
        expect(capture.stdout).toEqual(["Offline agent received: review this", "Session: demo-1"]);
    });

    it("runs the read-only tools demo through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentToolsDemo = vi.fn().mockResolvedValue({
            content: "Read-only tool completed for README.md.",
            session_id: "tools-demo-1",
        });

        expect(
            await runCli(["agent-tools-demo", "README.md"], capture.io, {
                loadConfig: vi.fn(),
                runAgentToolsDemo,
            }),
        ).toBe(0);
        expect(runAgentToolsDemo).toHaveBeenCalledWith("README.md");
        expect(capture.stdout).toEqual([
            "Read-only tool completed for README.md.",
            "Session: tools-demo-1",
        ]);
    });

    it("runs explicit skill activation through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentSkillDemo = vi.fn().mockResolvedValue({
            content: "skill activated",
            session_id: "skill-demo-1",
        });

        expect(
            await runCli(["agent-skill-demo"], capture.io, {
                loadConfig: vi.fn(),
                runAgentSkillDemo,
            }),
        ).toBe(0);
        expect(runAgentSkillDemo).toHaveBeenCalledOnce();
        expect(capture.stdout).toEqual(["skill activated", "Session: skill-demo-1"]);
    });

    it("runs and verifies progressive skill resource disclosure", async () => {
        const capture = captureIo();

        expect(await runCli(["agent-skill-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout[0]).toContain("bounded checklist resource");
        expect(capture.stdout[1]).toMatch(/^Session: skill-demo-/);
    });

    it("runs approval-gated MCP continuation through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentMcpDemo = vi.fn().mockResolvedValue({
            content: "approved MCP continuation",
            session_id: "mcp-agent-demo-1",
        });

        expect(
            await runCli(["agent-mcp-demo"], capture.io, {
                loadConfig: vi.fn(),
                runAgentMcpDemo,
            }),
        ).toBe(0);
        expect(runAgentMcpDemo).toHaveBeenCalledOnce();
        expect(capture.stdout).toEqual(["approved MCP continuation", "Session: mcp-agent-demo-1"]);
    });

    it("runs the real approved MCP agent continuation fully offline", async () => {
        const capture = captureIo();

        expect(await runCli(["agent-mcp-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout[0]).toBe("Agent continued after one approved MCP call.");
        expect(capture.stdout[1]).toMatch(/^Session: mcp-agent-demo-/);
    });

    it("runs configured MCP agent continuation through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentMcpConfigDemo = vi.fn().mockResolvedValue({
            content: "configured result",
            session_id: "configured-session",
        });

        expect(
            await runCli(["agent-mcp-config-demo"], capture.io, {
                loadConfig: vi.fn(),
                runAgentMcpConfigDemo,
            }),
        ).toBe(0);
        expect(runAgentMcpConfigDemo).toHaveBeenCalledOnce();
        expect(capture.stdout).toEqual(["configured result", "Session: configured-session"]);
    });

    it("runs the real configured MCP subprocess through agent approval", async () => {
        const capture = captureIo();

        expect(await runCli(["agent-mcp-config-demo"], capture.io, { loadConfig: vi.fn() })).toBe(
            0,
        );
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout[0]).toBe("Configured MCP agent continued after approval.");
        expect(capture.stdout[1]).toMatch(/^Session: configured-mcp-agent-demo-/);
    });

    it("runs the approval command demo through an injected dry-run boundary", async () => {
        const capture = captureIo();
        const runAgentCommandDemo = vi.fn().mockResolvedValue({
            content: "Command execution deny.",
            session_id: "command-demo-1",
        });

        expect(
            await runCli(["agent-command-demo", "deny", "custom-tool", "run"], capture.io, {
                loadConfig: vi.fn(),
                runAgentCommandDemo,
            }),
        ).toBe(0);
        expect(runAgentCommandDemo).toHaveBeenCalledWith("deny", "custom-tool", ["run"]);
        expect(capture.stdout).toEqual(["Command execution deny.", "Session: command-demo-1"]);
    });

    it("rejects an invalid command demo decision before invoking dependencies", async () => {
        const capture = captureIo();
        const runAgentCommandDemo = vi.fn();

        expect(
            await runCli(["agent-command-demo", "maybe", "custom-tool"], capture.io, {
                loadConfig: vi.fn(),
                runAgentCommandDemo,
            }),
        ).toBe(2);
        expect(runAgentCommandDemo).not.toHaveBeenCalled();
        expect(capture.stderr).toEqual([
            "Usage: ctvodejs agent-command-demo <allow|deny> <program> [args...]",
        ]);
    });

    it("runs each disposable file-write demo through an injected boundary", async () => {
        const runAgentWriteDemo = vi.fn().mockImplementation(async (mode: string) => ({
            content: `write ${mode}`,
            session_id: `write-${mode}`,
        }));

        for (const mode of ["create", "replace", "deny"] as const) {
            const capture = captureIo();
            expect(
                await runCli(["agent-write-demo", mode], capture.io, {
                    loadConfig: vi.fn(),
                    runAgentWriteDemo,
                }),
            ).toBe(0);
            expect(capture.stdout).toEqual([`write ${mode}`, `Session: write-${mode}`]);
        }
        expect(runAgentWriteDemo.mock.calls).toEqual([["create"], ["replace"], ["deny"]]);
    });

    it.each(["create", "replace", "deny"] as const)(
        "runs and verifies the real disposable %s workflow",
        async (mode) => {
            const capture = captureIo();

            expect(
                await runCli(["agent-write-demo", mode], capture.io, {
                    loadConfig: vi.fn(),
                }),
            ).toBe(0);
            expect(capture.stderr).toEqual([]);
            expect(capture.stdout[0]).toContain(`File write ${mode}`);
            expect(capture.stdout[1]).toMatch(/^Session: write-demo-/);
        },
    );

    it("rejects an invalid file-write demo mode", async () => {
        const capture = captureIo();
        const runAgentWriteDemo = vi.fn();

        expect(
            await runCli(["agent-write-demo", "delete"], capture.io, {
                loadConfig: vi.fn(),
                runAgentWriteDemo,
            }),
        ).toBe(2);
        expect(runAgentWriteDemo).not.toHaveBeenCalled();
        expect(capture.stderr).toEqual(["Usage: ctvodejs agent-write-demo <create|replace|deny>"]);
    });

    it("runs the transactional patch demo through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentPatchDemo = vi.fn().mockResolvedValue({
            content: "patch complete",
            session_id: "patch-demo-1",
        });

        expect(
            await runCli(["agent-patch-demo"], capture.io, {
                loadConfig: vi.fn(),
                runAgentPatchDemo,
            }),
        ).toBe(0);
        expect(runAgentPatchDemo).toHaveBeenCalledOnce();
        expect(capture.stdout).toEqual(["patch complete", "Session: patch-demo-1"]);
    });

    it("runs and verifies the real disposable transactional patch workflow", async () => {
        const capture = captureIo();

        expect(await runCli(["agent-patch-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout[0]).toContain("Transactional patch completed");
        expect(capture.stdout[1]).toMatch(/^Session: patch-demo-/);
    });

    it("runs bounded search through an injected boundary", async () => {
        const capture = captureIo();
        const runAgentSearchDemo = vi.fn().mockResolvedValue({
            content: "search complete",
            session_id: "search-demo-1",
        });

        expect(
            await runCli(["agent-search-demo", "symbol"], capture.io, {
                loadConfig: vi.fn(),
                runAgentSearchDemo,
            }),
        ).toBe(0);
        expect(runAgentSearchDemo).toHaveBeenCalledWith("symbol");
        expect(capture.stdout).toEqual(["search complete", "Session: search-demo-1"]);
    });

    it("runs and verifies the real disposable bounded search workflow", async () => {
        const capture = captureIo();

        expect(await runCli(["agent-search-demo"], capture.io, { loadConfig: vi.fn() })).toBe(0);
        expect(capture.stderr).toEqual([]);
        expect(capture.stdout[0]).toContain("Bounded search completed for needle");
        expect(capture.stdout[1]).toMatch(/^Session: search-demo-/);
    });
});
