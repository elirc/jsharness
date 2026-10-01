import type { JsonValue } from "@ctvodejs/llm";
import type { McpToolCallResult } from "@ctvodejs/mcp";
import { describe, expect, it, vi } from "vitest";

import {
    createMcpCatalogToolRegistry,
    type McpCatalogToolSource,
    type McpToolCaller,
} from "./mcp-tools.js";

function client(name: string): McpToolCaller {
    return {
        serverName: () => name,
        callTool: vi.fn(
            async (tool_name: string, arguments_value?: Record<string, JsonValue>) =>
                ({
                    content: [
                        {
                            type: "text",
                            text: `${name}:${tool_name}:${String(arguments_value?.message ?? "")}`,
                        },
                    ],
                    is_error: false,
                }) satisfies McpToolCallResult,
        ),
    };
}

function source(provider_name: string, remote_tool_name: string): McpCatalogToolSource {
    return {
        provider_name,
        client: client(provider_name),
        tools: [
            {
                name: remote_tool_name,
                description: `Untrusted ${provider_name} tool`,
                input_schema: { type: "object", properties: {} },
            },
        ],
    };
}

describe("createMcpCatalogToolRegistry", () => {
    it("merges providers and routes approval and execution by exact identity", async () => {
        const approvals: string[] = [];
        const catalog = [source("alpha", "echo"), source("beta", "search")];
        const registry = createMcpCatalogToolRegistry({
            catalog,
            request_approval: async (request) => {
                approvals.push(`${request.server_name}:${request.remote_tool_name}`);
                return "allow";
            },
        });
        const definitions = registry.definitions();
        const beta_name = definitions.find((item) => item.function?.name.includes("beta"))?.function
            ?.name;
        if (beta_name === undefined) throw new Error("missing beta tool");

        await expect(
            registry.execute(
                {
                    id: "call-beta",
                    type: "function",
                    function: { name: beta_name, arguments: JSON.stringify({ message: "hello" }) },
                },
                { workspace_root: ".", emit: vi.fn() },
            ),
        ).resolves.toMatchObject({ content: "beta:search:hello", outcome: "success" });
        expect(approvals).toEqual(["beta:search"]);
        expect(definitions).toHaveLength(2);
    });

    it("rejects duplicate providers and identity mismatches before publication", () => {
        expect(() =>
            createMcpCatalogToolRegistry({
                catalog: [source("same", "one"), source("same", "two")],
                request_approval: async () => "allow",
            }),
        ).toThrow("duplicate MCP catalog provider");

        expect(() =>
            createMcpCatalogToolRegistry({
                catalog: [{ ...source("declared", "one"), client: client("actual") }],
                request_approval: async () => "allow",
            }),
        ).toThrow("identity mismatch");
    });
});
