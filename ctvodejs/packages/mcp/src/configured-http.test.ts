import type { McpHttpProviderConfig } from "@ctvodejs/config";
import { describe, expect, it } from "vitest";

import { McpHttpConfigurationError, resolveMcpHttpConfiguration } from "./configured-http.js";

function provider(overrides: Partial<McpHttpProviderConfig> = {}): McpHttpProviderConfig {
    return {
        name: "remote",
        transport: "http",
        endpoint: "https://mcp.example.test/rpc",
        protocol_version: "2025-11-25",
        http_headers: {},
        env_http_headers: {},
        allow_loopback_http: false,
        enabled: true,
        max_concurrent_requests: 8,
        ...overrides,
    };
}

describe("configured MCP HTTP credential resolution", () => {
    it("resolves bearer and env headers at connection time", () => {
        expect(
            resolveMcpHttpConfiguration(
                provider({
                    api_key_env: "MCP_TOKEN",
                    http_headers: { "X-Tenant": "engineering" },
                    env_http_headers: { "X-Trace": "MCP_TRACE" },
                }),
                { MCP_TOKEN: "bearer-secret", MCP_TRACE: "trace-secret" },
            ),
        ).toEqual({
            bearer_token: "bearer-secret",
            headers: { "X-Tenant": "engineering", "X-Trace": "trace-secret" },
        });
    });

    it("ignores optional empty env headers but requires configured API keys", () => {
        expect(
            resolveMcpHttpConfiguration(
                provider({ env_http_headers: { "X-Optional": "MCP_OPTIONAL" } }),
                {},
            ),
        ).toEqual({ headers: {} });
        expect(() =>
            resolveMcpHttpConfiguration(provider({ api_key_env: "MCP_REQUIRED" }), {}),
        ).toThrow("MCP_REQUIRED");
    });

    it("rejects case-insensitive duplicate header sources", () => {
        expect(() =>
            resolveMcpHttpConfiguration(
                provider({
                    http_headers: { "X-Trace": "literal" },
                    env_http_headers: { "x-trace": "MCP_TRACE" },
                }),
                { MCP_TRACE: "environment" },
            ),
        ).toThrow("multiple configured sources: x-trace");
    });

    it("does not retain missing or duplicate secret values in errors", () => {
        const secret = "must-not-appear";
        let captured: unknown;
        try {
            resolveMcpHttpConfiguration(
                provider({
                    http_headers: { Authorization: "literal" },
                    env_http_headers: { authorization: "MCP_AUTH" },
                }),
                { MCP_AUTH: secret },
            );
        } catch (error) {
            captured = error;
        }
        expect(captured).toBeInstanceOf(McpHttpConfigurationError);
        expect(String(captured)).not.toContain(secret);
        expect((captured as Error).cause).toBeUndefined();
    });
});
