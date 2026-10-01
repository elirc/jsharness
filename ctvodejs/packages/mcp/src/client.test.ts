import { describe, expect, it } from "vitest";

import { McpClient } from "./client.js";
import { canonicalMcpToolName, mcpToolToDefinition } from "./conversion.js";
import { McpClientError } from "./errors.js";
import { MCP_PROTOCOL_VERSION, type JsonRpcNotification, type JsonRpcRequest } from "./protocol.js";
import { TranscriptMcpTransport } from "./transcript-transport.js";
import type { McpTransport, McpTransportOptions } from "./transport.js";

const initializeResult = {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: "fixture-server", version: "1.0.0" },
};

function initializeSteps() {
    return [
        {
            type: "request" as const,
            method: "initialize",
            result: initializeResult,
        },
        {
            type: "notification" as const,
            method: "notifications/initialized",
        },
    ];
}

describe("McpClient lifecycle and tools", () => {
    it("initializes first, paginates opaque cursors, and calls a tool", async () => {
        const transport = new TranscriptMcpTransport([
            ...initializeSteps(),
            {
                type: "request",
                method: "tools/list",
                params: {},
                result: {
                    tools: [
                        {
                            name: "first",
                            description: " First tool ",
                            inputSchema: { type: "object", properties: {} },
                        },
                    ],
                    nextCursor: "opaque-page-2",
                },
            },
            {
                type: "request",
                method: "tools/list",
                params: { cursor: "opaque-page-2" },
                result: {
                    tools: [
                        {
                            name: "second",
                            inputSchema: {
                                type: "object",
                                properties: { value: { type: "string" } },
                            },
                        },
                    ],
                },
            },
            {
                type: "request",
                method: "tools/call",
                params: { name: "second", arguments: { value: "hello" } },
                result: {
                    content: [{ type: "text", text: "world" }],
                    structuredContent: { answer: 42 },
                    isError: false,
                },
            },
        ]);
        const client = new McpClient({ server_name: "fixture", transport });

        await expect(client.listTools()).rejects.toMatchObject({ kind: "state" });
        await expect(client.initialize()).resolves.toMatchObject({
            protocol_version: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { list_changed: true } },
        });
        const tools = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(["first", "second"]);
        expect(mcpToolToDefinition("fixture", tools[0] as (typeof tools)[number])).toEqual({
            type: "function",
            function: {
                name: canonicalMcpToolName("fixture", "first"),
                description: "First tool",
                parameters: { type: "object", properties: {} },
            },
        });
        await expect(client.callTool("second", { value: "hello" })).resolves.toEqual({
            content: [{ type: "text", text: "world" }],
            structured_content: { answer: 42 },
            is_error: false,
        });
        expect(transport.messages.map((message) => ("id" in message ? message.id : null))).toEqual([
            1,
            null,
            2,
            3,
            4,
        ]);
        expect(transport.messages[0]).toMatchObject({
            method: "initialize",
            params: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: "ctvodejs", version: "0.1.0" },
            },
        });
        transport.assertComplete();
    });

    it("keeps tool execution errors as results a model can inspect", async () => {
        const transport = new TranscriptMcpTransport([
            ...initializeSteps(),
            {
                type: "request",
                method: "tools/call",
                result: {
                    content: [{ type: "text", text: "date must be in the future" }],
                    isError: true,
                },
            },
        ]);
        const client = new McpClient({ server_name: "fixture", transport });
        await client.initialize();

        await expect(client.callTool("book_trip", { date: "yesterday" })).resolves.toMatchObject({
            is_error: true,
            content: [{ type: "text", text: "date must be in the future" }],
        });
    });

    it("raises structured JSON-RPC errors and rejects mismatched response ids", async () => {
        const rpcTransport = new TranscriptMcpTransport([
            {
                type: "request",
                method: "initialize",
                error: {
                    code: -32602,
                    message: "Unsupported protocol version",
                    data: { ok: false },
                },
            },
        ]);
        const rpcClient = new McpClient({ server_name: "fixture", transport: rpcTransport });
        await expect(rpcClient.initialize()).rejects.toMatchObject({
            kind: "protocol",
            rpc_code: -32602,
            rpc_data: { ok: false },
        });

        const idTransport = new TranscriptMcpTransport([
            {
                type: "request",
                method: "initialize",
                response_id: "wrong-id",
                result: initializeResult,
            },
        ]);
        const idClient = new McpClient({ server_name: "fixture", transport: idTransport });
        await expect(idClient.initialize()).rejects.toMatchObject({ kind: "malformed_response" });
    });

    it("fails closed on version, capability, pagination, and malformed payloads", async () => {
        for (const result of [
            { ...initializeResult, protocolVersion: "2024-11-05" },
            { ...initializeResult, capabilities: {} },
        ]) {
            const transport = new TranscriptMcpTransport([
                { type: "request", method: "initialize", result },
            ]);
            const client = new McpClient({ server_name: "fixture", transport });
            await expect(client.initialize()).rejects.toBeInstanceOf(McpClientError);
            await expect(client.initialize()).rejects.toMatchObject({ kind: "state" });
        }

        const pagingTransport = new TranscriptMcpTransport([
            ...initializeSteps(),
            {
                type: "request",
                method: "tools/list",
                result: { tools: [], nextCursor: "same" },
            },
            {
                type: "request",
                method: "tools/list",
                params: { cursor: "same" },
                result: { tools: [], nextCursor: "same" },
            },
        ]);
        const pagingClient = new McpClient({ server_name: "fixture", transport: pagingTransport });
        await pagingClient.initialize();
        await expect(pagingClient.listTools()).rejects.toMatchObject({
            kind: "malformed_response",
        });

        const malformedTransport = new TranscriptMcpTransport([
            ...initializeSteps(),
            { type: "request", method: "tools/list", result: { tools: [{ name: "missing" }] } },
        ]);
        const malformedClient = new McpClient({
            server_name: "fixture",
            transport: malformedTransport,
        });
        await malformedClient.initialize();
        await expect(malformedClient.listTools()).rejects.toMatchObject({
            kind: "malformed_response",
        });
    });

    it("bounds requests with timeout and caller cancellation", async () => {
        class HangingTransport implements McpTransport {
            request(_message: JsonRpcRequest, options: McpTransportOptions = {}): Promise<unknown> {
                return new Promise((_resolve, reject) => {
                    options.signal?.addEventListener(
                        "abort",
                        () => reject(new DOMException("aborted", "AbortError")),
                        { once: true },
                    );
                });
            }
            async notify(_message: JsonRpcNotification): Promise<void> {}
            async close(): Promise<void> {}
        }

        const timeoutClient = new McpClient({
            server_name: "fixture",
            transport: new HangingTransport(),
            request_timeout_ms: 10,
        });
        await expect(timeoutClient.initialize()).rejects.toMatchObject({ kind: "timeout" });

        const controller = new AbortController();
        const cancelledClient = new McpClient({
            server_name: "fixture",
            transport: new HangingTransport(),
        });
        const pending = cancelledClient.initialize({ signal: controller.signal });
        controller.abort();
        await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    });

    it("closes idempotently and rejects later operations", async () => {
        const transport = new TranscriptMcpTransport(initializeSteps());
        const client = new McpClient({ server_name: "fixture", transport });
        await client.initialize();
        await client.close();
        await client.close();

        await expect(client.listTools()).rejects.toMatchObject({ kind: "state" });
        await expect(client.initialize()).rejects.toMatchObject({ kind: "state" });
    });
});
