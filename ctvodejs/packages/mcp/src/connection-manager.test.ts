import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
    McpClientConfig,
    McpHttpProviderConfig,
    McpProviderConfig,
    McpStdioProviderConfig,
} from "@ctvodejs/config";
import { afterEach, describe, expect, it, vi } from "vitest";

import { McpConnectionManager } from "./connection-manager.js";
import { MCP_PROTOCOL_VERSION } from "./protocol.js";
import { createStdioMcpTransport } from "./stdio-transport.js";
import { TranscriptMcpTransport } from "./transcript-transport.js";
import type { McpTransport } from "./transport.js";

const fixture_path = fileURLToPath(new URL("../fixtures/stdio-server.mjs", import.meta.url));
const managers: McpConnectionManager[] = [];

async function workspace(): Promise<string> {
    return await mkdtemp(path.join(tmpdir(), "ctvodejs-mcp-manager-"));
}

function provider(name: string, mode = "normal"): McpStdioProviderConfig {
    return {
        name,
        transport: "stdio",
        command: process.execPath,
        args: [fixture_path, mode],
        env: {},
        inherit_env: [],
        enabled: true,
        max_concurrent_requests: 8,
    };
}

function httpProvider(overrides: Partial<McpHttpProviderConfig> = {}): McpHttpProviderConfig {
    return {
        name: "remote",
        transport: "http",
        endpoint: "https://mcp.example.test/rpc",
        api_key_env: "MCP_TOKEN",
        protocol_version: MCP_PROTOCOL_VERSION,
        http_headers: { "X-Tenant": "engineering" },
        env_http_headers: { "X-Trace": "MCP_TRACE" },
        allow_loopback_http: false,
        enabled: true,
        max_concurrent_requests: 8,
        ...overrides,
    };
}

function config(
    providers: McpProviderConfig[],
    overrides: Partial<McpClientConfig> = {},
): McpClientConfig {
    return {
        enabled: true,
        providers,
        requirements: { allowed_stdio_commands: [process.execPath] },
        max_concurrent_connections: 4,
        request_timeout_seconds: 2,
        ...overrides,
    };
}

async function manager(
    providers: McpProviderConfig[],
    overrides: Partial<ConstructorParameters<typeof McpConnectionManager>[0]> = {},
): Promise<McpConnectionManager> {
    const created = new McpConnectionManager({
        config: config(providers),
        workspace_root: await workspace(),
        ...overrides,
    });
    managers.push(created);
    return created;
}

afterEach(async () => {
    await Promise.all(managers.splice(0).map(async (item) => await item.close()));
});

describe("McpConnectionManager", () => {
    it("dispatches a configured HTTP provider with connection-time credentials", async () => {
        const transcript = new TranscriptMcpTransport([
            {
                type: "request",
                method: "initialize",
                result: {
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: { name: "remote", version: "1.0.0" },
                },
            },
            { type: "notification", method: "notifications/initialized" },
            { type: "request", method: "tools/list", result: { tools: [] } },
        ]);
        const create_http_transport = vi.fn(() => transcript);
        const item = await manager([httpProvider()], {
            environment: { MCP_TOKEN: "bearer-secret", MCP_TRACE: "trace-secret" },
            create_http_transport,
        });

        await expect(item.connect("remote")).resolves.toMatchObject({ tools: [] });
        expect(create_http_transport).toHaveBeenCalledWith(
            "https://mcp.example.test/rpc",
            expect.objectContaining({
                allow_loopback_http: false,
                bearer_token: "bearer-secret",
                headers: { "X-Tenant": "engineering", "X-Trace": "trace-secret" },
                max_concurrent_requests: 8,
            }),
        );
        expect(item.statuses()).toEqual([
            { enabled: true, name: "remote", state: "connected", transport: "http" },
        ]);
        expect(JSON.stringify(item.statuses())).not.toMatch(/secret|endpoint|session/iu);
        transcript.assertComplete();
    });

    it("fails a missing HTTP credential before creating a transport and permits retry", async () => {
        const create_http_transport = vi.fn();
        const item = await manager([httpProvider()], {
            environment: {},
            create_http_transport,
        });

        await expect(item.connect("remote")).rejects.toMatchObject({ kind: "credential" });
        await expect(item.connect("remote")).rejects.toMatchObject({ kind: "credential" });
        expect(create_http_transport).not.toHaveBeenCalled();
        expect(item.statuses()[0]?.state).toBe("disconnected");
    });

    it("aborts and closes an HTTP transport when manager close races startup", async () => {
        let close_count = 0;
        let closed = false;
        const hanging_transport: McpTransport = {
            async request(_message, options) {
                await new Promise<never>((_resolve, reject) => {
                    const abort = () =>
                        reject(new DOMException("fixture startup cancelled", "AbortError"));
                    if (options?.signal?.aborted === true) abort();
                    else options?.signal?.addEventListener("abort", abort, { once: true });
                });
            },
            async notify() {},
            async close() {
                if (!closed) close_count += 1;
                closed = true;
            },
        };
        const item = await manager([httpProvider({ api_key_env: undefined })], {
            environment: {},
            create_http_transport: () => hanging_transport,
        });

        const connecting = item.connect("remote");
        await Promise.resolve();
        await item.close();

        await expect(connecting).rejects.toBeDefined();
        expect(close_count).toBe(1);
        expect(item.statuses()).toEqual([
            { enabled: true, name: "remote", state: "disconnected", transport: "http" },
        ]);
    });

    it("connects one configured provider, publishes tools, and reports safe status", async () => {
        const item = await manager([provider("fixture")], {
            environment: { CTVODE_SECRET: "never-report-this" },
        });

        const connection = await item.connect("fixture");

        expect(connection.client.serverName()).toBe("fixture");
        expect(connection.tools.map((tool) => tool.name)).toEqual(["echo", "environment"]);
        expect(item.statuses()).toEqual([
            { enabled: true, name: "fixture", state: "connected", transport: "stdio" },
        ]);
        expect(JSON.stringify(item.statuses())).not.toContain("never-report-this");
    });

    it("coalesces concurrent connects for the same provider", async () => {
        const create_transport = vi.fn(createStdioMcpTransport);
        const item = await manager([provider("fixture", "fragmented")], { create_transport });

        const [first, second] = await Promise.all([
            item.connect("fixture"),
            item.connect("fixture"),
        ]);

        expect(create_transport).toHaveBeenCalledOnce();
        expect(first.client).toBe(second.client);
        expect(first.tools).not.toBe(second.tools);
    });

    it("enforces global connection capacity", async () => {
        const root = await workspace();
        const item = new McpConnectionManager({
            config: config([provider("first"), provider("second")], {
                max_concurrent_connections: 1,
            }),
            workspace_root: root,
        });
        managers.push(item);
        await item.connect("first");

        await expect(item.connect("second")).rejects.toMatchObject({ kind: "capacity" });
    });

    it("fails closed for disabled, unknown, and non-allowlisted providers", async () => {
        const disabled = { ...provider("disabled"), enabled: false };
        const item = await manager([disabled, provider("blocked")]);

        await expect(item.connect("missing")).rejects.toMatchObject({ kind: "not_found" });
        await expect(item.connect("disabled")).rejects.toMatchObject({ kind: "disabled" });

        const blocked = new McpConnectionManager({
            config: config([provider("blocked")], {
                requirements: { allowed_stdio_commands: [] },
            }),
            workspace_root: await workspace(),
        });
        managers.push(blocked);
        await expect(blocked.connect("blocked")).rejects.toMatchObject({ kind: "policy" });
        expect(blocked.statuses()[0]?.state).toBe("disconnected");
    });

    it("does not cache failed initialization and permits a retry", async () => {
        const create_transport = vi.fn(createStdioMcpTransport);
        const item = await manager([provider("broken", "malformed")], { create_transport });

        await expect(item.connect("broken")).rejects.toBeDefined();
        await expect(item.connect("broken")).rejects.toBeDefined();
        expect(create_transport).toHaveBeenCalledTimes(2);
        expect(item.statuses()[0]?.state).toBe("disconnected");
    });

    it("disconnects, reconnects, closes all providers, and rejects later work", async () => {
        const item = await manager([provider("fixture")]);
        const first = await item.connect("fixture");

        await expect(item.disconnect("fixture")).resolves.toBe(true);
        expect(item.statuses()[0]?.state).toBe("disconnected");
        const second = await item.connect("fixture");
        expect(second.client).not.toBe(first.client);

        await item.close();
        await expect(item.connect("fixture")).rejects.toMatchObject({ kind: "state" });
        await expect(item.disconnect("fixture")).rejects.toMatchObject({ kind: "state" });
    });
});
