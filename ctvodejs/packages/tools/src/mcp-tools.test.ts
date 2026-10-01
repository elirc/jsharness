import { describe, expect, it, vi } from "vitest";

import type { PermissionDecision, ThreadEvent } from "@ctvodejs/exec-events";
import { canonicalMcpToolName, McpClientError, type McpTool } from "@ctvodejs/mcp";

import { createMcpToolRegistry, type McpToolCaller } from "./mcp-tools.js";

function remoteTool(name = "echo", description = "Echo one message."): McpTool {
    return {
        name,
        description,
        input_schema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
        },
    };
}

function call(tool_name: string, arguments_value = { message: "hello" }) {
    return {
        id: "call-mcp",
        type: "function",
        function: { name: tool_name, arguments: JSON.stringify(arguments_value) },
    };
}

function caller(callTool = vi.fn()): McpToolCaller {
    return { serverName: () => "fixture", callTool };
}

describe("approval-gated MCP tool registry", () => {
    it("maps a canonical name back to one immutable raw tool after approval", async () => {
        const tool = remoteTool();
        const trace: string[] = [];
        const callTool = vi.fn().mockImplementation(async () => {
            trace.push("client.callTool");
            return {
                content: [
                    { type: "text", text: "remote output" },
                    { type: "resource", uri: "fixture://resource" },
                ],
                structured_content: { answer: 42 },
                is_error: false,
            };
        });
        const request_approval = vi.fn().mockImplementation(async () => {
            trace.push("request_approval");
            return "allow";
        });
        const nowValues = [10, 14];
        const registry = createMcpToolRegistry({
            client: caller(callTool),
            tools: [tool],
            request_approval,
            timeout_ms: 1_234,
            now: () => nowValues.shift() ?? 14,
        });
        tool.name = "mutated-after-registration";
        tool.description = "mutated description";
        const definition = registry.definitions()[0];
        const tool_name = canonicalMcpToolName("fixture", "echo");
        const events: ThreadEvent[] = [];

        expect(definition?.function).toMatchObject({
            name: tool_name,
            description: 'Remote MCP tool from untrusted server "fixture". Echo one message.',
        });
        await expect(
            registry.execute(call(tool_name), {
                workspace_root: ".",
                emit: (event) => {
                    events.push(event);
                    trace.push(event.type);
                },
            }),
        ).resolves.toEqual({
            content: 'remote output\n{"type":"resource","uri":"fixture://resource"}',
            is_error: false,
            outcome: "success",
            metadata: {
                tool_name,
                server_name: "fixture",
                remote_tool_name: "echo",
                content_blocks: 2,
                mcp_is_error: false,
                structured_content: { answer: 42 },
            },
        });
        expect(request_approval).toHaveBeenCalledWith(
            {
                tool_name,
                server_name: "fixture",
                remote_tool_name: "echo",
                description: "Echo one message.",
                arguments_value: { message: "hello" },
            },
            { signal: undefined },
        );
        expect(callTool).toHaveBeenCalledWith(
            "echo",
            { message: "hello" },
            { signal: undefined, timeout_ms: 1_234 },
        );
        expect(events).toEqual([
            { type: "permission.requested", tool_name },
            { type: "permission.resolved", tool_name, decision: "allow", wait_ms: 4 },
        ]);
        expect(trace).toEqual([
            "permission.requested",
            "request_approval",
            "permission.resolved",
            "client.callTool",
        ]);
    });

    it.each([
        ["deny", "permission_rejected"],
        ["followup", "followup"],
        ["cancelled", "permission_cancelled"],
    ] as const)("does not call MCP after an approval decision of %s", async (decision, outcome) => {
        const callTool = vi.fn();
        const registry = createMcpToolRegistry({
            client: caller(callTool),
            tools: [remoteTool()],
            request_approval: vi.fn().mockResolvedValue(decision),
            now: () => 1,
        });
        const tool_name = registry.definitions()[0]?.function?.name ?? "";
        const events: ThreadEvent[] = [];

        await expect(
            registry.execute(call(tool_name), {
                workspace_root: ".",
                emit: (event) => {
                    events.push(event);
                },
            }),
        ).resolves.toMatchObject({ is_error: true, outcome, metadata: { decision } });
        expect(callTool).not.toHaveBeenCalled();
        expect(events.map((event) => event.type)).toEqual([
            "permission.requested",
            "permission.resolved",
        ]);
    });

    it("fails closed on cancellation, invalid decisions, and resolver failures", async () => {
        const cancellationController = new AbortController();
        const cases: Array<{
            signal?: AbortSignal;
            resolver: () => Promise<PermissionDecision>;
            message?: string;
        }> = [
            {
                signal: cancellationController.signal,
                resolver: vi.fn().mockImplementation(async () => {
                    cancellationController.abort();
                    return "allow";
                }),
            },
            {
                resolver: vi.fn().mockResolvedValue("invalid" as never),
                message: "invalid decision",
            },
            {
                resolver: vi.fn().mockRejectedValue(new Error("approval UI failed")),
                message: "approval UI failed",
            },
        ];
        for (const fixture of cases) {
            const callTool = vi.fn();
            const registry = createMcpToolRegistry({
                client: caller(callTool),
                tools: [remoteTool()],
                request_approval: fixture.resolver,
                now: () => 1,
            });
            const tool_name = registry.definitions()[0]?.function?.name ?? "";

            const result = await registry.execute(call(tool_name), {
                workspace_root: ".",
                signal: fixture.signal,
                emit: vi.fn(),
            });

            expect(result).toMatchObject({
                is_error: true,
                outcome: "permission_cancelled",
            });
            if (fixture.message !== undefined) expect(result.content).toContain(fixture.message);
            expect(callTool).not.toHaveBeenCalled();
        }
    });

    it("preserves MCP execution errors and structures protocol failures", async () => {
        const executionCaller = caller(
            vi.fn().mockResolvedValue({
                content: [{ type: "text", text: "invalid date" }],
                is_error: true,
            }),
        );
        const executionRegistry = createMcpToolRegistry({
            client: executionCaller,
            tools: [remoteTool()],
            request_approval: vi.fn().mockResolvedValue("allow"),
        });
        const tool_name = executionRegistry.definitions()[0]?.function?.name ?? "";
        await expect(
            executionRegistry.execute(call(tool_name), { workspace_root: ".", emit: vi.fn() }),
        ).resolves.toMatchObject({
            content: "invalid date",
            is_error: true,
            outcome: "error",
            metadata: { mcp_is_error: true },
        });

        const protocolRegistry = createMcpToolRegistry({
            client: caller(
                vi.fn().mockRejectedValue(
                    new McpClientError("protocol", "remote JSON-RPC failure", {
                        rpc_code: -32_603,
                    }),
                ),
            ),
            tools: [remoteTool()],
            request_approval: vi.fn().mockResolvedValue("allow"),
        });
        await expect(
            protocolRegistry.execute(call(tool_name), { workspace_root: ".", emit: vi.fn() }),
        ).resolves.toMatchObject({
            is_error: true,
            outcome: "error",
            metadata: { mcp_error_kind: "protocol" },
        });
    });

    it("uses collision-resistant names and rejects duplicate catalog entries", () => {
        expect(canonicalMcpToolName("a::b", "c")).not.toBe(canonicalMcpToolName("a", "b::c"));
        expect(canonicalMcpToolName("fixture", "echo")).toMatch(
            /^mcp__fixture__echo__[A-Za-z0-9_-]{16}$/,
        );

        expect(() =>
            createMcpToolRegistry({
                client: caller(),
                tools: [remoteTool(), remoteTool()],
                request_approval: vi.fn().mockResolvedValue("allow"),
            }),
        ).toThrow("duplicate canonical MCP tool name");
    });

    it("requires an event sink before requesting approval", async () => {
        const callTool = vi.fn();
        const request_approval = vi.fn().mockResolvedValue("allow");
        const registry = createMcpToolRegistry({
            client: caller(callTool),
            tools: [remoteTool()],
            request_approval,
        });
        const tool_name = registry.definitions()[0]?.function?.name ?? "";

        await expect(
            registry.execute(call(tool_name), { workspace_root: "." }),
        ).resolves.toMatchObject({ is_error: true, outcome: "error" });
        expect(request_approval).not.toHaveBeenCalled();
        expect(callTool).not.toHaveBeenCalled();
    });
});
