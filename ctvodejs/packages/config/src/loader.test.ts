import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConfigValidationError, loadConfig } from "./loader.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "ctvodejs-config-"));
    temporaryDirectories.push(directory);
    return directory;
}

afterEach(async () => {
    await Promise.all(
        temporaryDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true })),
    );
});

describe("loadConfig", () => {
    it("loads defaults when optional files are missing", async () => {
        const cwd = await temporaryDirectory();
        const loaded = await loadConfig({ cwd, userConfigPath: false, environment: {} });

        expect(loaded.config.agent.provider).toBe("openrouter");
        expect(loaded.config.agent.harness.max_tool_wall_clock_secs).toBe(600);
        expect(loaded.config.automation.full_auto.enabled).toBe(false);
        expect(loaded.config.context.dynamic.tool_output_threshold).toBe(8_192);
        expect(loaded.config.mcp).toMatchObject({
            enabled: false,
            providers: [],
            max_concurrent_connections: 4,
            request_timeout_seconds: 30,
        });
    });

    it("applies defaults, user, workspace, environment, then CLI", async () => {
        const cwd = await temporaryDirectory();
        const userFile = join(cwd, "user.toml");
        const workspaceFile = join(cwd, "workspace.toml");
        await writeFile(userFile, '[agent]\nprovider = "user"\n', "utf8");
        await writeFile(workspaceFile, '[agent]\nprovider = "workspace"\n', "utf8");

        const loaded = await loadConfig({
            cwd,
            userConfigPath: userFile,
            workspaceConfigPath: workspaceFile,
            environment: { VTCODE_AGENT_PROVIDER: "environment" },
            cliOverrides: { agent: { provider: "cli" } },
        });

        expect(loaded.config.agent.provider).toBe("cli");
        expect(loaded.origins.get("agent.provider")?.kind).toBe("cli");
        expect(loaded.layers.map((layer) => layer.source.kind)).toEqual([
            "defaults",
            "user",
            "workspace",
            "environment",
            "cli",
        ]);
    });

    it("reports the file responsible for invalid TOML", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(workspaceFile, "[agent\nprovider = broken", "utf8");

        await expect(
            loadConfig({ cwd, userConfigPath: false, environment: {} }),
        ).rejects.toMatchObject({
            name: "ConfigFileError",
            file: workspaceFile,
            operation: "parse",
        });
    });

    it("reports the winning source for invalid merged values", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(workspaceFile, "[automation.full_auto]\nmax_turns = -1\n", "utf8");

        try {
            await loadConfig({ cwd, userConfigPath: false, environment: {} });
            expect.fail("expected configuration validation to fail");
        } catch (error) {
            expect(error).toBeInstanceOf(ConfigValidationError);
            expect((error as Error).message).toContain("automation.full_auto.max_turns");
            expect((error as Error).message).toContain(`workspace:${workspaceFile}`);
        }
    });

    it("loads bounded stdio provider settings without granting execution", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(
            workspaceFile,
            `[mcp]\n` +
                `enabled = true\n` +
                `max_concurrent_connections = 2\n` +
                `request_timeout_seconds = 15\n` +
                `[mcp.requirements]\n` +
                `allowed_stdio_commands = ["node"]\n` +
                `[[mcp.providers]]\n` +
                `name = "fixture"\n` +
                `command = "node"\n` +
                `args = ["server.mjs"]\n` +
                `working_directory = "."\n` +
                `inherit_env = ["PATH"]\n` +
                `[mcp.providers.env]\n` +
                `SERVER_MODE = "test"\n`,
            "utf8",
        );

        const loaded = await loadConfig({ cwd, userConfigPath: false, environment: {} });

        expect(loaded.config.mcp.providers).toEqual([
            {
                name: "fixture",
                transport: "stdio",
                command: "node",
                args: ["server.mjs"],
                working_directory: ".",
                env: { SERVER_MODE: "test" },
                inherit_env: ["PATH"],
                enabled: true,
                max_concurrent_requests: 64,
            },
        ]);
        expect(loaded.config.mcp.requirements.allowed_stdio_commands).toEqual(["node"]);
    });

    it("loads bounded HTTP provider metadata without resolving credentials", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(
            workspaceFile,
            `[mcp]\n` +
                `enabled = true\n` +
                `[[mcp.providers]]\n` +
                `name = "remote-tools"\n` +
                `transport = "http"\n` +
                `endpoint = "https://mcp.example.test/rpc"\n` +
                `api_key_env = "MCP_API_KEY"\n` +
                `max_concurrent_requests = 8\n` +
                `[mcp.providers.http_headers]\n` +
                `X-Tenant = "engineering"\n` +
                `[mcp.providers.env_http_headers]\n` +
                `X-Trace = "MCP_TRACE"\n`,
            "utf8",
        );

        const loaded = await loadConfig({
            cwd,
            userConfigPath: false,
            environment: { MCP_API_KEY: "must-not-be-read-by-config" },
        });

        expect(loaded.config.mcp.providers).toEqual([
            {
                name: "remote-tools",
                transport: "http",
                endpoint: "https://mcp.example.test/rpc",
                api_key_env: "MCP_API_KEY",
                protocol_version: "2025-11-25",
                http_headers: { "X-Tenant": "engineering" },
                env_http_headers: { "X-Trace": "MCP_TRACE" },
                allow_loopback_http: false,
                enabled: true,
                max_concurrent_requests: 8,
            },
        ]);
        expect(JSON.stringify(loaded.config)).not.toContain("must-not-be-read-by-config");
    });

    it("rejects unsafe HTTP provider shapes with source attribution", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(
            workspaceFile,
            `[mcp]\n` +
                `enabled = true\n` +
                `[[mcp.providers]]\n` +
                `name = "remote-tools"\n` +
                `transport = "http"\n` +
                `endpoint = "http://127.0.0.1:3000/mcp"\n` +
                `protocol_version = "2024-11-05"\n`,
            "utf8",
        );

        await expect(loadConfig({ cwd, userConfigPath: false, environment: {} })).rejects.toThrow(
            `mcp.providers.0`,
        );
    });

    it("rejects fields from the other provider transport", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(
            workspaceFile,
            `[mcp]\n` +
                `enabled = true\n` +
                `[[mcp.providers]]\n` +
                `name = "mixed"\n` +
                `transport = "http"\n` +
                `endpoint = "https://mcp.example.test/rpc"\n` +
                `command = "node"\n`,
            "utf8",
        );

        await expect(loadConfig({ cwd, userConfigPath: false, environment: {} })).rejects.toThrow(
            "command: is not valid for HTTP transport",
        );
    });

    it("rejects duplicate provider names with the responsible source", async () => {
        const cwd = await temporaryDirectory();
        const workspaceFile = join(cwd, "vtcode.toml");
        await writeFile(
            workspaceFile,
            `[mcp]\n` +
                `enabled = true\n` +
                `[[mcp.providers]]\nname = "same"\ncommand = "node"\n` +
                `[[mcp.providers]]\nname = "same"\ncommand = "node"\n`,
            "utf8",
        );

        await expect(loadConfig({ cwd, userConfigPath: false, environment: {} })).rejects.toThrow(
            `mcp.providers.1.name: duplicate MCP provider name: same (from workspace:${workspaceFile})`,
        );
    });

    it("rejects unsafe known MCP fields", async () => {
        const cwd = await temporaryDirectory();
        await expect(
            loadConfig({
                cwd,
                userConfigPath: false,
                workspaceConfigPath: false,
                environment: {},
                cliOverrides: {
                    mcp: {
                        enabled: true,
                        max_concurrent_connections: 0,
                    },
                },
            }),
        ).rejects.toBeInstanceOf(ConfigValidationError);
    });
});
