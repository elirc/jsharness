import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { McpClient } from "./client.js";
import { type JsonRpcRequest, MCP_PROTOCOL_VERSION } from "./protocol.js";
import {
    createStdioMcpTransport,
    type StdioMcpServerConfig,
    type StdioMcpTransport,
    type StdioMcpTransportFactoryOptions,
} from "./stdio-transport.js";

const fixture_path = fileURLToPath(new URL("../fixtures/stdio-server.mjs", import.meta.url));
const transports: StdioMcpTransport[] = [];

async function workspace(): Promise<string> {
    return await mkdtemp(path.join(tmpdir(), "ctvodejs-mcp-stdio-"));
}

function serverConfig(mode = "normal", cwd = "."): StdioMcpServerConfig {
    return { program: process.execPath, args: [fixture_path, mode], cwd };
}

function factoryOptions(
    workspace_root: string,
    overrides: Partial<StdioMcpTransportFactoryOptions> = {},
): StdioMcpTransportFactoryOptions {
    return {
        workspace_root,
        allowed_programs: [process.execPath],
        ...overrides,
    };
}

async function transport(
    workspace_root: string,
    mode = "normal",
    overrides: Partial<StdioMcpTransportFactoryOptions> = {},
): Promise<StdioMcpTransport> {
    const created = await createStdioMcpTransport(
        serverConfig(mode),
        factoryOptions(workspace_root, overrides),
    );
    transports.push(created);
    return created;
}

function toolCall(id: number, message: string, delay_ms = 0): JsonRpcRequest {
    return {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "echo", arguments: { message, delay_ms } },
    };
}

afterEach(async () => {
    await Promise.all(transports.splice(0).map(async (item) => await item.close().catch(() => {})));
});

describe("StdioMcpTransport integration", () => {
    it("initializes, paginates, calls tools, delivers notifications, and filters the environment", async () => {
        const root = await workspace();
        const notifications: string[] = [];
        const item = await createStdioMcpTransport(
            {
                ...serverConfig(),
                env: { CTVODE_EXPLICIT: "literal-value" },
                inherit_env: ["CTVODE_INHERITED"],
            },
            factoryOptions(root, {
                environment: {
                    CTVODE_INHERITED: "approved-value",
                    CTVODE_SECRET: "must-not-cross-the-boundary",
                },
                on_notification: (notification) => {
                    notifications.push(notification.method);
                },
            }),
        );
        transports.push(item);
        const client = new McpClient({ server_name: "fixture", transport: item });

        await expect(client.initialize()).resolves.toMatchObject({
            protocol_version: MCP_PROTOCOL_VERSION,
            server_info: { name: "ctvodejs-stdio-fixture" },
        });
        await expect(client.listTools()).resolves.toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: "echo" }),
                expect.objectContaining({ name: "environment" }),
            ]),
        );
        await expect(client.callTool("echo", { message: "hello" })).resolves.toMatchObject({
            content: [{ type: "text", text: "hello" }],
        });
        await expect(client.callTool("environment", {})).resolves.toMatchObject({
            structured_content: {
                explicit: "literal-value",
                inherited: "approved-value",
                secretPresent: false,
            },
        });
        expect(notifications).toContain("notifications/tools/list_changed");
        expect(item.state()).toBe("running");
    });

    it("correlates concurrent responses that arrive out of order", async () => {
        const item = await transport(await workspace());
        const slow = item.request(toolCall(11, "slow", 50));
        const fast = item.request(toolCall(12, "fast", 5));

        await expect(fast).resolves.toMatchObject({ id: 12 });
        await expect(slow).resolves.toMatchObject({ id: 11 });
    });

    it("incrementally decodes fragmented UTF-8 JSON-RPC lines", async () => {
        const item = await transport(await workspace(), "fragmented");
        const client = new McpClient({ server_name: "fragmented", transport: item });

        await client.initialize();
        await expect(client.callTool("echo", { message: "snowman ☃" })).resolves.toMatchObject({
            content: [{ type: "text", text: "snowman ☃" }],
        });
    });

    it("captures bounded stderr diagnostics without treating stderr as failure", async () => {
        const item = await transport(await workspace(), "stderr", { max_stderr_bytes: 128 });
        const client = new McpClient({ server_name: "stderr", transport: item });

        await expect(client.initialize()).resolves.toBeDefined();
        const snapshot = item.stderrSnapshot();
        expect(snapshot.bytes).toBe(128);
        expect(snapshot.truncated).toBe(true);
        expect(snapshot.text).toContain("fixture diagnostic");
    });

    it("cancels one request, retires its id, and remains usable", async () => {
        const item = await transport(await workspace());
        const controller = new AbortController();
        const cancelled = item.request(toolCall(21, "late", 500), {
            signal: controller.signal,
        });
        controller.abort();

        await expect(cancelled).rejects.toMatchObject({ kind: "cancelled" });
        await expect(item.request(toolCall(22, "still alive"))).resolves.toMatchObject({ id: 22 });
        await expect(item.request(toolCall(21, "reused"))).rejects.toMatchObject({
            kind: "protocol",
        });
    });

    it("bounds pending requests", async () => {
        const item = await transport(await workspace(), "normal", { max_pending_requests: 1 });
        const controller = new AbortController();
        const pending = item.request(toolCall(31, "wait", 500), { signal: controller.signal });

        await expect(item.request(toolCall(32, "rejected"))).rejects.toMatchObject({
            kind: "limit",
        });
        controller.abort();
        await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    });

    it("bounds notification handlers even when they ignore cancellation", async () => {
        const item = await transport(await workspace(), "normal", {
            notification_timeout_ms: 15,
            on_notification: async () => await new Promise(() => {}),
        });
        const client = new McpClient({ server_name: "notification-timeout", transport: item });
        await client.initialize();
        await new Promise((resolve) => setTimeout(resolve, 40));

        await expect(item.request(toolCall(33, "after timeout"))).rejects.toMatchObject({
            kind: "limit",
        });
        expect(item.state()).toBe("closed");
    });

    it.each([
        ["blank", "protocol"],
        ["invalid-utf8", "protocol"],
        ["malformed", "protocol"],
        ["non-object", "protocol"],
        ["oversized", "limit"],
        ["server-request", "protocol"],
    ])("fails closed for %s stdout", async (mode, kind) => {
        const item = await transport(await workspace(), mode, { max_stdout_line_bytes: 128 });

        await expect(
            item.request({ jsonrpc: "2.0", id: 41, method: "initialize", params: {} }),
        ).rejects.toMatchObject({ kind });
        expect(item.state()).toBe("closed");
    });

    it("rejects pending requests when the server exits", async () => {
        const item = await transport(await workspace(), "early-exit");

        await expect(item.request(toolCall(51, "never"))).rejects.toMatchObject({ kind: "closed" });
        expect(item.state()).toBe("closed");
    });

    it("closes gracefully and terminates a server that ignores EOF", async () => {
        const normal = await transport(await workspace(), "normal", { shutdown_timeout_ms: 50 });
        await normal.close();
        expect(normal.state()).toBe("closed");

        const stubborn = await transport(await workspace(), "ignore-eof", {
            shutdown_timeout_ms: 50,
        });
        await stubborn.close();
        expect(stubborn.state()).toBe("closed");
    });

    it("rejects pending requests when close begins", async () => {
        const item = await transport(await workspace());
        const pending = item.request(toolCall(61, "in flight", 500));
        void pending.catch(() => undefined);

        const closing = item.close();
        await expect(pending).rejects.toMatchObject({ kind: "closed" });
        await closing;
    });
});

describe("StdioMcpTransport policy", () => {
    it("does not spawn a program that is not exactly allowlisted", async () => {
        const root = await workspace();
        await expect(
            createStdioMcpTransport(
                { ...serverConfig(), program: `${process.execPath}-not-allowed` },
                factoryOptions(root),
            ),
        ).rejects.toMatchObject({ kind: "policy" });
    });

    it("requires a real directory inside the workspace without links", async () => {
        const root = await workspace();
        const outside = await workspace();
        await writeFile(path.join(root, "file.txt"), "not a directory", "utf8");
        await mkdir(path.join(root, "real"));

        await expect(
            createStdioMcpTransport(serverConfig("normal", "../escape"), factoryOptions(root)),
        ).rejects.toThrow();
        await expect(
            createStdioMcpTransport(serverConfig("normal", "file.txt"), factoryOptions(root)),
        ).rejects.toThrow("must be a directory");

        const link = path.join(root, "linked");
        await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
        await expect(
            createStdioMcpTransport(serverConfig("normal", "linked"), factoryOptions(root)),
        ).rejects.toThrow();
    });

    it("validates resource bounds before spawning", async () => {
        const root = await workspace();
        await expect(
            createStdioMcpTransport(
                serverConfig(),
                factoryOptions(root, { max_pending_requests: 0 }),
            ),
        ).rejects.toThrow("max_pending_requests");
        await expect(
            createStdioMcpTransport(
                { ...serverConfig(), env: { SAFE_NAME: "contains\0nul" } },
                factoryOptions(root),
            ),
        ).rejects.toThrow("NUL");
    });
});
