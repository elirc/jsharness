import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { McpClient } from "./client.js";
import { type JsonRpcRequest, MCP_PROTOCOL_VERSION } from "./protocol.js";
import {
    createStreamableHttpMcpTransport,
    StreamableHttpMcpTransportError,
} from "./streamable-http-transport.js";

type FixtureHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void> | void;

const servers = new Set<Server>();

afterEach(async () => {
    await Promise.all(
        [...servers].map(
            (server) =>
                new Promise<void>((resolve) => {
                    server.closeAllConnections();
                    server.close(() => resolve());
                }),
        ),
    );
    servers.clear();
});

async function fixture(handler: FixtureHandler): Promise<string> {
    const server = createServer((request, response) => {
        void Promise.resolve(handler(request, response)).catch(() => {
            if (!response.headersSent) response.writeHead(500);
            response.end();
        });
    });
    servers.add(server);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string")
        throw new Error("fixture did not bind TCP");
    return `http://127.0.0.1:${address.port}/mcp`;
}

async function body(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(
    response: ServerResponse,
    value: unknown,
    headers: Record<string, string> = {},
): void {
    response.writeHead(200, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(value));
}

function result(id: number | string, value: unknown) {
    return { jsonrpc: "2.0", id, result: value };
}

function request(id = 1, method = "tools/list"): JsonRpcRequest {
    return { jsonrpc: "2.0", id, method, params: {} };
}

describe("Streamable HTTP MCP lifecycle", () => {
    it("runs a real JSON lifecycle with session, protocol, notification, and DELETE cleanup", async () => {
        const observed: Array<{ method?: string; protocol?: string; session?: string }> = [];
        const endpoint = await fixture(async (incoming, response) => {
            observed.push({
                method: incoming.method,
                protocol: incoming.headers["mcp-protocol-version"] as string | undefined,
                session: incoming.headers["mcp-session-id"] as string | undefined,
            });
            if (incoming.method === "DELETE") {
                response.writeHead(200);
                response.end();
                return;
            }
            const message = (await body(incoming)) as { id?: number; method?: string };
            if (message.method === "initialize") {
                json(
                    response,
                    result(message.id ?? 0, {
                        protocolVersion: MCP_PROTOCOL_VERSION,
                        capabilities: { tools: {} },
                        serverInfo: { name: "http-fixture", version: "1.0.0" },
                    }),
                    { "mcp-session-id": "fixture-session" },
                );
                return;
            }
            if (message.method === "notifications/initialized") {
                response.writeHead(202);
                response.end();
                return;
            }
            json(response, result(message.id ?? 0, { tools: [] }));
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
        });
        const client = new McpClient({ server_name: "http-fixture", transport });

        await client.initialize();
        await expect(client.listTools()).resolves.toEqual([]);
        await client.close();

        expect(observed).toEqual([
            { method: "POST", protocol: undefined, session: undefined },
            {
                method: "POST",
                protocol: MCP_PROTOCOL_VERSION,
                session: "fixture-session",
            },
            {
                method: "POST",
                protocol: MCP_PROTOCOL_VERSION,
                session: "fixture-session",
            },
            {
                method: "DELETE",
                protocol: MCP_PROTOCOL_VERSION,
                session: "fixture-session",
            },
        ]);
    });

    it("resumes a fragmented SSE response by GET with Last-Event-ID", async () => {
        const methods: string[] = [];
        const endpoint = await fixture(async (incoming, response) => {
            methods.push(`${incoming.method}:${incoming.headers["last-event-id"] ?? ""}`);
            response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (incoming.method === "POST") {
                await body(incoming);
                response.write("id: cursor-1\nretry: 1\ndata:\n\n");
                response.end();
                return;
            }
            response.write('data: {"jsonrpc":"2.0","id":');
            setTimeout(() => response.end('7,"result":{"tools":[]}}\n\n'), 2);
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
        });

        await expect(transport.request(request(7))).resolves.toEqual(result(7, { tools: [] }));
        expect(methods).toEqual(["POST:", "GET:cursor-1"]);
        await transport.close();
    });

    it("routes SSE notifications before returning the matching response", async () => {
        const notifications: string[] = [];
        const endpoint = await fixture(async (incoming, response) => {
            await body(incoming);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
                'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n' +
                    'data: {"jsonrpc":"2.0","id":4,"result":{"tools":[]}}\n\n',
            );
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
            on_notification(notification) {
                notifications.push(notification.method);
            },
        });

        await expect(transport.request(request(4))).resolves.toEqual(result(4, { tools: [] }));
        expect(notifications).toEqual(["notifications/tools/list_changed"]);
        await transport.close();
    });

    it("bounds an unresponsive SSE notification handler", async () => {
        const endpoint = await fixture(async (incoming, response) => {
            await body(incoming);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
                'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n' +
                    'data: {"jsonrpc":"2.0","id":4,"result":{"tools":[]}}\n\n',
            );
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
            notification_timeout_ms: 5,
            async on_notification() {
                await new Promise(() => undefined);
            },
        });

        await expect(transport.request(request(4))).rejects.toMatchObject({ kind: "limit" });
        await transport.close();
    });

    it("accepts HTTP 405 when a server does not implement session DELETE", async () => {
        const endpoint = await fixture(async (incoming, response) => {
            if (incoming.method === "DELETE") {
                response.writeHead(405);
                response.end();
                return;
            }
            const message = (await body(incoming)) as { id: number };
            json(response, result(message.id, {}), { "mcp-session-id": "session" });
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
        });
        await transport.request(request(1, "initialize"));
        await expect(transport.close()).resolves.toBeUndefined();
    });
});

describe("Streamable HTTP MCP failure boundaries", () => {
    it("bounds concurrent requests before dispatch", async () => {
        let release_first: ((response: Response) => void) | undefined;
        let calls = 0;
        const transport = createStreamableHttpMcpTransport("https://mcp.example.test/rpc", {
            max_concurrent_requests: 1,
            fetch_implementation: async () => {
                calls += 1;
                return await new Promise<Response>((resolve) => {
                    release_first = resolve;
                });
            },
        });
        const first = transport.request(request(1));
        await Promise.resolve();
        await expect(transport.request(request(2))).rejects.toMatchObject({ kind: "limit" });
        expect(calls).toBe(1);
        release_first?.(
            new Response(JSON.stringify(result(1, { tools: [] })), {
                headers: { "content-type": "application/json" },
            }),
        );
        await expect(first).resolves.toEqual(result(1, { tools: [] }));
        await transport.close();
    });

    it("rejects redirects without contacting the target", async () => {
        let target_requests = 0;
        const target = await fixture((_incoming, response) => {
            target_requests += 1;
            response.writeHead(200, { "content-type": "application/json" });
            response.end("{}");
        });
        const endpoint = await fixture((_incoming, response) => {
            response.writeHead(307, { location: target });
            response.end();
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
        });
        await expect(transport.request(request())).rejects.toMatchObject({ kind: "policy" });
        expect(target_requests).toBe(0);
        await transport.close();
    });

    it("rejects unsupported media types and mismatched response IDs", async () => {
        const wrong_type = await fixture((_incoming, response) => {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end("not accepted");
        });
        const first = createStreamableHttpMcpTransport(wrong_type, {
            allow_loopback_http: true,
        });
        await expect(first.request(request())).rejects.toMatchObject({ kind: "protocol" });
        await first.close();

        const wrong_id = await fixture(async (incoming, response) => {
            await body(incoming);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end('data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n');
        });
        const second = createStreamableHttpMcpTransport(wrong_id, {
            allow_loopback_http: true,
        });
        await expect(second.request(request(2))).rejects.toMatchObject({ kind: "protocol" });
        await second.close();
    });

    it("rejects malformed JSON in both supported response media types", async () => {
        for (const content_type of ["application/json", "text/event-stream"]) {
            const endpoint = await fixture(async (incoming, response) => {
                await body(incoming);
                response.writeHead(200, { "content-type": content_type });
                response.end(
                    content_type === "application/json" ? "not-json" : "data: not-json\n\n",
                );
            });
            const transport = createStreamableHttpMcpTransport(endpoint, {
                allow_loopback_http: true,
            });
            await expect(transport.request(request())).rejects.toMatchObject({ kind: "protocol" });
            await transport.close();
        }
    });

    it("requires notification HTTP 202 responses to have an empty body", async () => {
        const endpoint = await fixture(async (incoming, response) => {
            await body(incoming);
            response.writeHead(202);
            response.end("unexpected body");
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
        });
        await expect(
            transport.notify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ).rejects.toMatchObject({ kind: "protocol" });
        await transport.close();
    });

    it("enforces declared and streamed response byte bounds", async () => {
        const declared = await fixture((_incoming, response) => {
            response.writeHead(200, {
                "content-length": "1000",
                "content-type": "application/json",
            });
            response.end("{}");
        });
        const first = createStreamableHttpMcpTransport(declared, {
            allow_loopback_http: true,
            max_json_response_bytes: 16,
        });
        await expect(first.request(request())).rejects.toMatchObject({ kind: "limit" });
        await first.close();

        const streamed = await fixture((_incoming, response) => {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(`data: ${"x".repeat(128)}\n\n`);
        });
        const second = createStreamableHttpMcpTransport(streamed, {
            allow_loopback_http: true,
            max_stream_bytes: 16,
        });
        await expect(second.request(request())).rejects.toMatchObject({ kind: "limit" });
        await second.close();
    });

    it("rejects invalid session IDs and marks HTTP 404 sessions expired", async () => {
        const invalid = await fixture(async (incoming, response) => {
            const message = (await body(incoming)) as { id: number };
            json(response, result(message.id, {}), { "mcp-session-id": "has a space" });
        });
        const first = createStreamableHttpMcpTransport(invalid, {
            allow_loopback_http: true,
        });
        await expect(first.request(request(1, "initialize"))).rejects.toMatchObject({
            kind: "protocol",
        });
        await first.close();

        let calls = 0;
        const expired = await fixture(async (incoming, response) => {
            calls += 1;
            if (calls === 1) {
                const message = (await body(incoming)) as { id: number };
                json(response, result(message.id, {}), { "mcp-session-id": "valid-session" });
                return;
            }
            response.writeHead(404);
            response.end();
        });
        const second = createStreamableHttpMcpTransport(expired, {
            allow_loopback_http: true,
        });
        await second.request(request(1, "initialize"));
        await expect(second.request(request(2))).rejects.toMatchObject({
            kind: "session_expired",
        });
        await second.close();
    });

    it("cancels a pending response stream and returns no result", async () => {
        const endpoint = await fixture(async (incoming, response) => {
            await body(incoming);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write("data: waiting");
        });
        const transport = createStreamableHttpMcpTransport(endpoint, {
            allow_loopback_http: true,
        });
        const controller = new AbortController();
        const pending = transport.request(request(), { signal: controller.signal });
        setTimeout(() => controller.abort(), 10);
        await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
        await transport.close();
    });

    it("keeps endpoint queries, bearer tokens, headers, and session IDs out of errors", async () => {
        const secrets = ["query-secret", "bearer-secret", "header-secret", "session-secret"];
        let calls = 0;
        const base = await fixture(async (incoming, response) => {
            calls += 1;
            if (calls === 1) {
                const message = (await body(incoming)) as { id: number };
                json(response, result(message.id, {}), {
                    "mcp-session-id": secrets[3] as string,
                });
                return;
            }
            response.writeHead(500);
            response.end();
        });
        const transport = createStreamableHttpMcpTransport(`${base}?token=${secrets[0]}`, {
            allow_loopback_http: true,
            bearer_token: secrets[1],
            headers: { "X-Secret": secrets[2] as string },
        });
        await transport.request(request(1, "initialize"));
        let captured: unknown;
        try {
            await transport.request(request(2));
        } catch (error) {
            captured = error;
        }
        expect(captured).toBeInstanceOf(StreamableHttpMcpTransportError);
        for (const secret of secrets) expect(String(captured)).not.toContain(secret);
        await transport.close().catch(() => undefined);
    });
});
