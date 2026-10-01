import type { McpHttpProviderConfig } from "@ctvodejs/config";

export type McpHttpConfigurationErrorKind = "credential" | "header";

export class McpHttpConfigurationError extends Error {
    constructor(
        readonly kind: McpHttpConfigurationErrorKind,
        message: string,
    ) {
        super(message);
        this.name = "McpHttpConfigurationError";
    }
}

export interface ResolvedMcpHttpConfiguration {
    bearer_token?: string;
    headers: Readonly<Record<string, string>>;
}

/** Resolve secret-bearing HTTP fields only when an explicit connection starts. */
export function resolveMcpHttpConfiguration(
    provider: McpHttpProviderConfig,
    environment: NodeJS.ProcessEnv,
): ResolvedMcpHttpConfiguration {
    let bearer_token: string | undefined;
    if (provider.api_key_env !== undefined) {
        const value = environment[provider.api_key_env];
        if (value === undefined || value.trim() === "") {
            throw new McpHttpConfigurationError(
                "credential",
                `Missing MCP API key environment variable: ${provider.api_key_env}`,
            );
        }
        bearer_token = value;
    }

    const headers: Record<string, string> = { ...provider.http_headers };
    const sources = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    for (const [name, environment_name] of Object.entries(provider.env_http_headers)) {
        const normalized_name = name.toLowerCase();
        if (sources.has(normalized_name)) {
            throw new McpHttpConfigurationError(
                "header",
                `MCP HTTP header has multiple configured sources: ${normalized_name}`,
            );
        }
        sources.add(normalized_name);
        const value = environment[environment_name];
        if (value !== undefined && value.trim() !== "") headers[name] = value;
    }
    return bearer_token === undefined ? { headers } : { bearer_token, headers };
}
