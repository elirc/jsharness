import type { ConfiguredMcpConnection, McpConnectionManager } from "./connection-manager.js";

const default_catalog_timeout_ms = 30_000;
const default_max_parallel_connections = 4;
const hard_max_catalog_timeout_ms = 5 * 60_000;
const hard_max_parallel_connections = 32;
const hard_max_provider_names = 64;

export type McpCatalogDiagnosticKind = "cancelled" | "startup_failed" | "timeout";

export interface McpCatalogDiagnostic {
    kind: McpCatalogDiagnosticKind;
    provider_name: string;
}

export class McpCatalogStartupError extends Error {
    constructor(
        readonly diagnostics: readonly McpCatalogDiagnostic[],
        options: { cause?: unknown } = {},
    ) {
        super(
            `MCP catalog startup failed for ${diagnostics.map((item) => item.provider_name).join(", ")}`,
            { cause: options.cause },
        );
        this.name = "McpCatalogStartupError";
    }
}

export interface McpSessionCatalogEntry extends ConfiguredMcpConnection {
    provider_name: string;
}

export interface McpSessionCatalogOptions {
    max_parallel_connections?: number;
    signal?: AbortSignal;
    timeout_ms?: number;
}

function positiveBound(name: string, value: number, maximum: number): number {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
    return value;
}

function validateProviderNames(provider_names: readonly string[]): string[] {
    if (provider_names.length > hard_max_provider_names) {
        throw new RangeError(`provider_names cannot exceed ${hard_max_provider_names}`);
    }
    const names: string[] = [];
    const seen = new Set<string>();
    for (const name of provider_names) {
        if (name.trim() === "") throw new RangeError("MCP provider names must not be empty");
        if (seen.has(name)) throw new RangeError(`duplicate MCP provider selection: ${name}`);
        seen.add(name);
        names.push(name);
    }
    return names;
}

async function cleanupConnections(
    manager: McpConnectionManager,
    provider_names: readonly string[],
): Promise<void> {
    for (const name of provider_names) {
        await manager.disconnect(name).catch(() => false);
    }
}

/** Atomically start a bounded, explicitly selected provider catalog. */
export async function createMcpSessionCatalog(
    manager: McpConnectionManager,
    provider_names: readonly string[],
    options: McpSessionCatalogOptions = {},
): Promise<McpSessionCatalogEntry[]> {
    const names = validateProviderNames(provider_names);
    if (names.length === 0) return [];
    const max_parallel_connections = positiveBound(
        "max_parallel_connections",
        options.max_parallel_connections ?? default_max_parallel_connections,
        hard_max_parallel_connections,
    );
    const timeout_ms = positiveBound(
        "timeout_ms",
        options.timeout_ms ?? default_catalog_timeout_ms,
        hard_max_catalog_timeout_ms,
    );
    if (options.signal?.aborted) {
        throw new McpCatalogStartupError(
            names.map((provider_name) => ({ provider_name, kind: "cancelled" })),
        );
    }

    const controller = new AbortController();
    let timed_out = false;
    const timeout = setTimeout(() => {
        timed_out = true;
        controller.abort();
    }, timeout_ms);
    timeout.unref();
    const on_abort = () => controller.abort();
    options.signal?.addEventListener("abort", on_abort, { once: true });
    const results = new Map<string, ConfiguredMcpConnection>();
    const diagnostics: McpCatalogDiagnostic[] = [];
    const causes: unknown[] = [];
    let next_index = 0;

    const worker = async () => {
        while (!controller.signal.aborted) {
            const provider_index = next_index;
            next_index += 1;
            const name = names[provider_index];
            if (name === undefined) return;
            try {
                const connection = await manager.connect(name, { signal: controller.signal });
                results.set(name, connection);
            } catch (error) {
                causes.push(error);
                diagnostics.push({
                    provider_name: name,
                    kind: timed_out
                        ? "timeout"
                        : options.signal?.aborted
                          ? "cancelled"
                          : "startup_failed",
                });
                controller.abort();
                return;
            }
        }
    };

    try {
        const worker_count = Math.min(max_parallel_connections, names.length);
        await Promise.all(Array.from({ length: worker_count }, worker));
        if (controller.signal.aborted || diagnostics.length > 0 || results.size !== names.length) {
            if (controller.signal.aborted && diagnostics.length === 0) {
                diagnostics.push(
                    ...names.map((provider_name) => ({
                        provider_name,
                        kind: timed_out
                            ? ("timeout" as const)
                            : options.signal?.aborted
                              ? ("cancelled" as const)
                              : ("startup_failed" as const),
                    })),
                );
            }
            const failed_names = new Set(diagnostics.map((item) => item.provider_name));
            for (const name of names) {
                if (!results.has(name) && !failed_names.has(name)) {
                    diagnostics.push({
                        provider_name: name,
                        kind: timed_out
                            ? "timeout"
                            : options.signal?.aborted
                              ? "cancelled"
                              : "startup_failed",
                    });
                }
            }
            await cleanupConnections(manager, names);
            throw new McpCatalogStartupError(diagnostics, { cause: causes });
        }
        return names.map((provider_name) => {
            const connection = results.get(provider_name);
            if (connection === undefined) {
                throw new McpCatalogStartupError([{ provider_name, kind: "startup_failed" }]);
            }
            return { provider_name, ...connection };
        });
    } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", on_abort);
    }
}
