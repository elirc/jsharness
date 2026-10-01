import { isIP } from "node:net";

const max_endpoint_bytes = 8 * 1024;
const reserved_headers = new Set([
    "accept",
    "content-length",
    "content-type",
    "last-event-id",
    "mcp-protocol-version",
    "mcp-session-id",
]);

export interface McpHttpEndpointPolicy {
    /** Permit plain HTTP only for explicit local-development loopback endpoints. */
    allow_loopback_http?: boolean;
}

function normalizedHostname(url: URL): string {
    const hostname = url.hostname.toLowerCase();
    return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isLoopbackHostname(hostname: string): boolean {
    if (hostname === "localhost" || hostname === "::1") return true;
    if (isIP(hostname) === 4) {
        const first_octet = Number(hostname.split(".", 1)[0]);
        return first_octet === 127;
    }
    return false;
}

/** Validate an MCP endpoint before any network operation is attempted. */
export function resolveMcpHttpEndpoint(endpoint: string, policy: McpHttpEndpointPolicy = {}): URL {
    if (Buffer.byteLength(endpoint, "utf8") > max_endpoint_bytes) {
        throw new RangeError(`MCP HTTP endpoint exceeds ${max_endpoint_bytes} bytes`);
    }

    let url: URL;
    try {
        url = new URL(endpoint);
    } catch {
        throw new TypeError("MCP HTTP endpoint must be an absolute URL");
    }

    if (url.username !== "" || url.password !== "") {
        throw new TypeError("MCP HTTP endpoint must not contain credentials");
    }
    if (url.hash !== "") throw new TypeError("MCP HTTP endpoint must not contain a fragment");

    if (url.protocol === "https:") return url;
    if (
        url.protocol === "http:" &&
        policy.allow_loopback_http === true &&
        isLoopbackHostname(normalizedHostname(url))
    ) {
        return url;
    }
    throw new TypeError("MCP HTTP endpoint must use HTTPS");
}

function checkedHeader(name: string, value: string): readonly [string, string] {
    if (name.trim() === "") throw new TypeError("MCP HTTP header name must not be empty");
    if (reserved_headers.has(name.toLowerCase())) {
        throw new TypeError(`MCP HTTP header is reserved: ${name.toLowerCase()}`);
    }
    try {
        const candidate = new Headers([[name, value]]);
        const normalized_value = candidate.get(name);
        if (normalized_value === null) throw new TypeError("header was not retained");
        return [name, normalized_value];
    } catch {
        throw new TypeError(`MCP HTTP header is invalid: ${name}`);
    }
}

/** Copy caller headers without exposing their values in validation errors. */
export function resolveMcpHttpHeaders(
    input: Readonly<Record<string, string>> = {},
    bearer_token?: string,
): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(input)) {
        const [checked_name, checked_value] = checkedHeader(name, value);
        headers.append(checked_name, checked_value);
    }
    if (bearer_token !== undefined) {
        if (bearer_token === "" || /[\r\n\0]/u.test(bearer_token)) {
            throw new TypeError("MCP HTTP bearer token is invalid");
        }
        if (headers.has("authorization")) {
            throw new TypeError("MCP HTTP authorization header has multiple sources");
        }
        headers.set("authorization", `Bearer ${bearer_token}`);
    }
    return headers;
}
