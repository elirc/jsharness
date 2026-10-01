import { describe, expect, it } from "vitest";

import { resolveMcpHttpEndpoint, resolveMcpHttpHeaders } from "./http-policy.js";

describe("MCP HTTP endpoint policy", () => {
    it("accepts HTTPS and strips no meaningful URL components", () => {
        expect(resolveMcpHttpEndpoint("https://mcp.example.test/rpc?tenant=one").href).toBe(
            "https://mcp.example.test/rpc?tenant=one",
        );
    });

    it.each(["http://example.test/mcp", "ftp://example.test/mcp", "file:///tmp/mcp"])(
        "rejects an unsafe endpoint before network I/O: %s",
        (endpoint) => {
            expect(() => resolveMcpHttpEndpoint(endpoint)).toThrow("must use HTTPS");
        },
    );

    it.each(["http://localhost:3000/mcp", "http://127.0.0.42:3000/mcp", "http://[::1]:3000/mcp"])(
        "allows explicit loopback HTTP for development: %s",
        (endpoint) => {
            expect(resolveMcpHttpEndpoint(endpoint, { allow_loopback_http: true }).protocol).toBe(
                "http:",
            );
        },
    );

    it("does not broaden the loopback opt-in to private or deceptive hosts", () => {
        for (const endpoint of [
            "http://192.168.1.2/mcp",
            "http://10.0.0.1/mcp",
            "http://localhost.example.test/mcp",
        ]) {
            expect(() => resolveMcpHttpEndpoint(endpoint, { allow_loopback_http: true })).toThrow(
                "must use HTTPS",
            );
        }
    });

    it.each([
        "https://user:secret@example.test/mcp",
        "https://example.test/mcp#fragment",
        "relative/mcp",
    ])("rejects ambiguous or leak-prone endpoint syntax: %s", (endpoint) => {
        expect(() => resolveMcpHttpEndpoint(endpoint)).toThrow();
    });

    it("does not retain an invalid endpoint as an error cause", () => {
        let captured: unknown;
        try {
            resolveMcpHttpEndpoint("https://query-secret.example.test:invalid/mcp");
        } catch (error) {
            captured = error;
        }
        expect(captured).toBeInstanceOf(TypeError);
        expect((captured as Error).cause).toBeUndefined();
        expect(String(captured)).not.toContain("query-secret");
    });
});

describe("MCP HTTP header policy", () => {
    it("copies valid headers and adds bearer authorization", () => {
        const headers = resolveMcpHttpHeaders({ "X-Tenant": "one" }, "secret-token");
        expect(headers.get("x-tenant")).toBe("one");
        expect(headers.get("authorization")).toBe("Bearer secret-token");
    });

    it.each([
        "Accept",
        "Content-Type",
        "Content-Length",
        "MCP-Session-Id",
        "MCP-Protocol-Version",
        "Last-Event-ID",
    ])("prevents callers from overriding reserved header %s", (name) => {
        expect(() => resolveMcpHttpHeaders({ [name]: "attacker-value" })).toThrow("is reserved");
    });

    it("rejects duplicate authorization sources without leaking values", () => {
        const literal_secret = "literal-do-not-log";
        const bearer_secret = "bearer-do-not-log";
        let captured: unknown;
        try {
            resolveMcpHttpHeaders({ Authorization: literal_secret }, bearer_secret);
        } catch (error) {
            captured = error;
        }
        expect(String(captured)).not.toContain(literal_secret);
        expect(String(captured)).not.toContain(bearer_secret);
    });

    it("rejects header injection without including the value in the error", () => {
        const secret = "secret\r\ninjected: yes";
        let captured: unknown;
        try {
            resolveMcpHttpHeaders({ "X-Token": secret });
        } catch (error) {
            captured = error;
        }
        expect(captured).toBeInstanceOf(TypeError);
        expect((captured as Error).cause).toBeUndefined();
        expect(String(captured)).not.toContain(secret);
    });
});
