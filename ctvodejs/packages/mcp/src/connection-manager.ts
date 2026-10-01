import type {
    McpClientConfig,
    McpHttpProviderConfig,
    McpProviderConfig,
    McpStdioProviderConfig,
} from "@ctvodejs/config";

import { McpClient } from "./client.js";
import { resolveMcpHttpConfiguration } from "./configured-http.js";
import type { McpTool } from "./protocol.js";
import {
    createStdioMcpTransport,
    type StdioMcpTransportFactoryOptions,
} from "./stdio-transport.js";
import {
    createStreamableHttpMcpTransport,
    type StreamableHttpMcpTransportFactoryOptions,
} from "./streamable-http-transport.js";
import type { McpTransport } from "./transport.js";

export type McpConnectionManagerErrorKind = "capacity" | "disabled" | "not_found" | "state";

export class McpConnectionManagerError extends Error {
    constructor(
        readonly kind: McpConnectionManagerErrorKind,
        message: string,
    ) {
        super(message);
        this.name = "McpConnectionManagerError";
    }
}

export interface ConfiguredMcpConnection {
    client: McpClient;
    tools: readonly McpTool[];
}

export interface McpProviderStatus {
    enabled: boolean;
    name: string;
    state: "connected" | "connecting" | "disconnected";
    transport: "http" | "stdio";
}

export type HttpMcpTransportFactory = (
    endpoint: string,
    options?: StreamableHttpMcpTransportFactoryOptions,
) => McpTransport;

export interface McpConnectionManagerOptions {
    config: McpClientConfig;
    workspace_root: string;
    environment?: NodeJS.ProcessEnv;
    /** Backwards-compatible alias for create_stdio_transport. */
    create_transport?: typeof createStdioMcpTransport;
    create_stdio_transport?: typeof createStdioMcpTransport;
    create_http_transport?: HttpMcpTransportFactory;
}

export interface McpConnectOptions {
    signal?: AbortSignal;
}

type ManagerState = "closed" | "closing" | "open";

interface ConnectionEntry {
    controller: AbortController;
    promise: Promise<ConfiguredMcpConnection>;
    ready: boolean;
}

function cloneConnection(connection: ConfiguredMcpConnection): ConfiguredMcpConnection {
    return {
        client: connection.client,
        tools: structuredClone(connection.tools),
    };
}

export class McpConnectionManager {
    readonly #config: McpClientConfig;
    readonly #workspace_root: string;
    readonly #environment: NodeJS.ProcessEnv;
    readonly #create_stdio_transport: typeof createStdioMcpTransport;
    readonly #create_http_transport: HttpMcpTransportFactory;
    readonly #providers = new Map<string, McpProviderConfig>();
    readonly #connections = new Map<string, ConnectionEntry>();
    readonly #disconnecting = new Set<string>();
    #state: ManagerState = "open";
    #close_promise?: Promise<void>;

    constructor(options: McpConnectionManagerOptions) {
        this.#config = structuredClone(options.config);
        this.#workspace_root = options.workspace_root;
        this.#environment = { ...(options.environment ?? process.env) };
        this.#create_stdio_transport =
            options.create_stdio_transport ?? options.create_transport ?? createStdioMcpTransport;
        this.#create_http_transport =
            options.create_http_transport ?? createStreamableHttpMcpTransport;
        for (const provider of this.#config.providers) {
            if (this.#providers.has(provider.name)) {
                throw new McpConnectionManagerError(
                    "state",
                    `duplicate MCP provider name: ${provider.name}`,
                );
            }
            this.#providers.set(provider.name, provider);
        }
    }

    async connect(name: string, options: McpConnectOptions = {}): Promise<ConfiguredMcpConnection> {
        this.#requireOpen();
        if (options.signal?.aborted) {
            throw new McpConnectionManagerError("state", `MCP provider startup cancelled: ${name}`);
        }
        if (!this.#config.enabled) {
            throw new McpConnectionManagerError("disabled", "MCP is disabled by configuration");
        }
        if (this.#disconnecting.has(name)) {
            throw new McpConnectionManagerError("state", `MCP provider is disconnecting: ${name}`);
        }
        const existing = this.#connections.get(name);
        if (existing !== undefined) {
            const connection = await existing.promise;
            if (this.#state !== "open" || this.#connections.get(name) !== existing) {
                throw new McpConnectionManagerError(
                    "state",
                    `MCP provider connection was superseded: ${name}`,
                );
            }
            return cloneConnection(connection);
        }
        const provider = this.#providers.get(name);
        if (provider === undefined) {
            throw new McpConnectionManagerError("not_found", `unknown MCP provider: ${name}`);
        }
        if (!provider.enabled) {
            throw new McpConnectionManagerError("disabled", `MCP provider is disabled: ${name}`);
        }
        if (this.#connections.size >= this.#config.max_concurrent_connections) {
            throw new McpConnectionManagerError(
                "capacity",
                `MCP connection capacity is ${this.#config.max_concurrent_connections}`,
            );
        }

        const entry: ConnectionEntry = {
            controller: new AbortController(),
            promise: Promise.resolve(undefined as never),
            ready: false,
        };
        const signal =
            options.signal === undefined
                ? entry.controller.signal
                : AbortSignal.any([options.signal, entry.controller.signal]);
        entry.promise = this.#start(provider, { signal }).then((connection) => {
            entry.ready = true;
            return connection;
        });
        this.#connections.set(name, entry);
        try {
            const connection = await entry.promise;
            if (this.#state !== "open" || this.#connections.get(name) !== entry) {
                throw new McpConnectionManagerError(
                    "state",
                    `MCP provider connection was superseded: ${name}`,
                );
            }
            return cloneConnection(connection);
        } catch (error) {
            if (this.#connections.get(name) === entry) this.#connections.delete(name);
            throw error;
        }
    }

    async disconnect(name: string): Promise<boolean> {
        this.#requireOpen();
        const entry = this.#connections.get(name);
        if (entry === undefined) return false;
        this.#connections.delete(name);
        this.#disconnecting.add(name);
        entry.controller.abort();
        try {
            const connection = await entry.promise;
            await connection.client.close();
        } catch {
            // Initialization already closes its transport. Disconnect is idempotent cleanup.
        } finally {
            this.#disconnecting.delete(name);
        }
        return true;
    }

    statuses(): McpProviderStatus[] {
        return [...this.#providers.values()]
            .map((provider): McpProviderStatus => {
                const entry = this.#connections.get(provider.name);
                return {
                    enabled: provider.enabled,
                    name: provider.name,
                    state:
                        entry === undefined
                            ? "disconnected"
                            : entry.ready
                              ? "connected"
                              : "connecting",
                    transport: provider.transport,
                };
            })
            .sort((left, right) => left.name.localeCompare(right.name));
    }

    close(): Promise<void> {
        this.#close_promise ??= this.#closeInternal();
        return this.#close_promise;
    }

    async #start(
        provider: McpProviderConfig,
        options: McpConnectOptions,
    ): Promise<ConfiguredMcpConnection> {
        let transport: McpTransport | undefined;
        try {
            transport =
                provider.transport === "stdio"
                    ? await this.#startStdioTransport(provider)
                    : this.#startHttpTransport(provider);
            const client = new McpClient({
                server_name: provider.name,
                transport,
                protocol_version:
                    provider.transport === "http" ? provider.protocol_version : undefined,
                request_timeout_ms: this.#config.request_timeout_seconds * 1_000,
            });
            await client.initialize({
                signal: options.signal,
                timeout_ms:
                    provider.startup_timeout_ms ??
                    (this.#config.startup_timeout_seconds === undefined
                        ? undefined
                        : this.#config.startup_timeout_seconds * 1_000),
            });
            const tools = await client.listTools({ signal: options.signal });
            return { client, tools: structuredClone(tools) };
        } catch (error) {
            await transport?.close().catch(() => undefined);
            throw error;
        }
    }

    async #startStdioTransport(provider: McpStdioProviderConfig): Promise<McpTransport> {
        const transport_options: StdioMcpTransportFactoryOptions = {
            workspace_root: this.#workspace_root,
            allowed_programs: this.#config.requirements.allowed_stdio_commands,
            environment: this.#environment,
            max_pending_requests: provider.max_concurrent_requests,
        };
        return await this.#create_stdio_transport(
            {
                program: provider.command,
                args: provider.args,
                cwd: provider.working_directory ?? ".",
                env: provider.env,
                inherit_env: provider.inherit_env,
            },
            transport_options,
        );
    }

    #startHttpTransport(provider: McpHttpProviderConfig): McpTransport {
        const resolved = resolveMcpHttpConfiguration(provider, this.#environment);
        return this.#create_http_transport(provider.endpoint, {
            allow_loopback_http: provider.allow_loopback_http,
            bearer_token: resolved.bearer_token,
            headers: resolved.headers,
            max_concurrent_requests: provider.max_concurrent_requests,
        });
    }

    async #closeInternal(): Promise<void> {
        if (this.#state === "closed") return;
        this.#state = "closing";
        const entries = [...this.#connections.values()];
        this.#connections.clear();
        for (const entry of entries) entry.controller.abort();
        await Promise.all(
            entries.map(async (entry) => {
                try {
                    const connection = await entry.promise;
                    await connection.client.close();
                } catch {
                    // Failed initialization has already closed its transport.
                }
            }),
        );
        this.#state = "closed";
    }

    #requireOpen(): void {
        if (this.#state !== "open") {
            throw new McpConnectionManagerError(
                "state",
                `MCP connection manager is ${this.#state}`,
            );
        }
    }
}
