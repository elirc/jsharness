import type { PermissionDecision, ThreadEvent } from "@ctvodejs/exec-events";
import type { JsonValue } from "@ctvodejs/llm";
import {
    McpClientError,
    type McpRequestOptions,
    type McpTool,
    type McpToolCallResult,
    mcpToolToDefinition,
} from "@ctvodejs/mcp";

import type { RegisteredTool, ToolContext, ToolExecutionResult } from "./registry.js";
import { ToolRegistry } from "./registry.js";

const default_timeout_ms = 30_000;
const hard_max_timeout_ms = 10 * 60_000;
const permission_decisions = new Set<PermissionDecision>([
    "allow",
    "cancelled",
    "deny",
    "followup",
]);

export interface McpToolCaller {
    serverName(): string;
    callTool(
        name: string,
        arguments_value?: Record<string, JsonValue>,
        options?: McpRequestOptions,
    ): Promise<McpToolCallResult>;
}

export interface McpToolApprovalRequest {
    tool_name: string;
    server_name: string;
    remote_tool_name: string;
    description: string;
    arguments_value: Record<string, JsonValue>;
}

export type McpToolApprovalResolver = (
    request: McpToolApprovalRequest,
    options: { signal?: AbortSignal },
) => Promise<PermissionDecision>;

export interface McpToolRegistryDependencies {
    client: McpToolCaller;
    tools: readonly McpTool[];
    request_approval: McpToolApprovalResolver;
    timeout_ms?: number;
    now?: () => number;
}

export interface McpCatalogToolSource {
    client: McpToolCaller;
    provider_name: string;
    tools: readonly McpTool[];
}

export interface McpCatalogToolRegistryDependencies {
    catalog: readonly McpCatalogToolSource[];
    request_approval: McpToolApprovalResolver;
    timeout_ms?: number;
    now?: () => number;
}

async function emit(context: ToolContext, event: ThreadEvent): Promise<void> {
    if (context.emit === undefined) {
        throw new Error("MCP tool execution requires a persisted event sink");
    }
    await context.emit(event);
}

function permissionOutcome(
    decision: Exclude<PermissionDecision, "allow">,
    tool_name: string,
    server_name: string,
    remote_tool_name: string,
    detail?: string,
): ToolExecutionResult {
    const outcome =
        decision === "deny"
            ? "permission_rejected"
            : decision === "followup"
              ? "followup"
              : "permission_cancelled";
    return {
        content: detail ?? `MCP tool invocation ${decision}.`,
        is_error: true,
        outcome,
        metadata: { decision, tool_name, server_name, remote_tool_name },
    };
}

async function resolveApproval(
    dependencies: McpToolRegistryDependencies,
    tool: McpTool,
    tool_name: string,
    server_name: string,
    arguments_value: Record<string, JsonValue>,
    context: ToolContext,
): Promise<"allow" | ToolExecutionResult> {
    await emit(context, { type: "permission.requested", tool_name });
    const now = dependencies.now ?? (() => performance.now());
    const started_at = now();
    let decision: PermissionDecision = "cancelled";
    let resolver_error: string | undefined;
    if (!context.signal?.aborted) {
        try {
            decision = await dependencies.request_approval(
                {
                    tool_name,
                    server_name,
                    remote_tool_name: tool.name,
                    description: tool.description,
                    arguments_value: structuredClone(arguments_value),
                },
                { signal: context.signal },
            );
            if (!permission_decisions.has(decision)) {
                resolver_error = `approval resolver returned an invalid decision: ${String(decision)}`;
                decision = "cancelled";
            }
        } catch (error) {
            resolver_error = error instanceof Error ? error.message : String(error);
            decision = "cancelled";
        }
    }
    if (context.signal?.aborted) {
        decision = "cancelled";
    }
    const wait_ms = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(now() - started_at)));
    await emit(context, { type: "permission.resolved", tool_name, decision, wait_ms });
    return decision === "allow"
        ? "allow"
        : permissionOutcome(
              decision,
              tool_name,
              server_name,
              tool.name,
              resolver_error === undefined
                  ? undefined
                  : `Approval resolution failed safely: ${resolver_error}`,
          );
}

function contentText(result: McpToolCallResult): string {
    if (result.content.length === 0) return "(MCP tool returned no content)";
    return result.content
        .map((block) =>
            block.type === "text" && typeof block.text === "string"
                ? block.text
                : JSON.stringify(block),
        )
        .join("\n");
}

function callResult(
    result: McpToolCallResult,
    tool_name: string,
    server_name: string,
    remote_tool_name: string,
): ToolExecutionResult {
    return {
        content: contentText(result),
        is_error: result.is_error,
        outcome: result.is_error ? "error" : "success",
        metadata: {
            tool_name,
            server_name,
            remote_tool_name,
            content_blocks: result.content.length,
            mcp_is_error: result.is_error,
            ...(result.structured_content === undefined
                ? {}
                : { structured_content: result.structured_content }),
        },
    };
}

function callFailure(
    error: unknown,
    tool_name: string,
    server_name: string,
    remote_tool_name: string,
): ToolExecutionResult {
    const cancelled = error instanceof McpClientError && error.kind === "cancelled";
    return {
        content: `MCP tool call failed: ${error instanceof Error ? error.message : String(error)}`,
        is_error: true,
        outcome: cancelled ? "cancelled" : "error",
        metadata: {
            tool_name,
            server_name,
            remote_tool_name,
            ...(error instanceof McpClientError ? { mcp_error_kind: error.kind } : {}),
        },
    };
}

function registeredMcpTool(
    dependencies: McpToolRegistryDependencies,
    tool: McpTool,
    server_name: string,
    timeout_ms: number,
): RegisteredTool {
    const definition = mcpToolToDefinition(server_name, tool);
    const tool_name = definition.function.name;
    definition.function.description = [
        `Remote MCP tool from untrusted server ${JSON.stringify(server_name)}.`,
        tool.description.trim(),
    ]
        .filter((part) => part !== "")
        .join(" ");
    return {
        definition,
        async execute(arguments_value, context) {
            const approval = await resolveApproval(
                dependencies,
                tool,
                tool_name,
                server_name,
                arguments_value,
                context,
            );
            if (approval !== "allow") return approval;
            if (context.signal?.aborted) {
                return callFailure(
                    new McpClientError("cancelled", "MCP tool call was cancelled before dispatch"),
                    tool_name,
                    server_name,
                    tool.name,
                );
            }
            try {
                return callResult(
                    await dependencies.client.callTool(tool.name, arguments_value, {
                        signal: context.signal,
                        timeout_ms,
                    }),
                    tool_name,
                    server_name,
                    tool.name,
                );
            } catch (error) {
                return callFailure(error, tool_name, server_name, tool.name);
            }
        },
    };
}

/** Build an immutable, approval-gated registry from one initialized MCP catalog. */
export function createMcpToolRegistry(dependencies: McpToolRegistryDependencies): ToolRegistry {
    const server_name = dependencies.client.serverName();
    if (server_name.trim() === "") throw new RangeError("MCP server name must not be empty");
    const timeout_ms = dependencies.timeout_ms ?? default_timeout_ms;
    if (!Number.isSafeInteger(timeout_ms) || timeout_ms <= 0 || timeout_ms > hard_max_timeout_ms) {
        throw new RangeError(`timeout_ms must be an integer from 1 to ${hard_max_timeout_ms}`);
    }
    const registry = new ToolRegistry();
    const toolNames = new Set<string>();
    for (const sourceTool of dependencies.tools) {
        const tool = structuredClone(sourceTool);
        const registered = registeredMcpTool(dependencies, tool, server_name, timeout_ms);
        const tool_name = registered.definition.function.name;
        if (toolNames.has(tool_name)) {
            throw new Error(`duplicate canonical MCP tool name: ${tool_name}`);
        }
        toolNames.add(tool_name);
        registry.register(registered);
    }
    return registry;
}

/** Merge a fully initialized provider catalog before exposing any definition to a model. */
export function createMcpCatalogToolRegistry(
    dependencies: McpCatalogToolRegistryDependencies,
): ToolRegistry {
    const registry = new ToolRegistry();
    const provider_names = new Set<string>();
    for (const source of dependencies.catalog) {
        if (source.provider_name.trim() === "") {
            throw new RangeError("MCP catalog provider name must not be empty");
        }
        if (provider_names.has(source.provider_name)) {
            throw new Error(`duplicate MCP catalog provider: ${source.provider_name}`);
        }
        if (source.client.serverName() !== source.provider_name) {
            throw new Error(`MCP catalog identity mismatch: ${source.provider_name}`);
        }
        provider_names.add(source.provider_name);
        registry.merge(
            createMcpToolRegistry({
                client: source.client,
                tools: source.tools,
                request_approval: dependencies.request_approval,
                ...(dependencies.timeout_ms === undefined
                    ? {}
                    : { timeout_ms: dependencies.timeout_ms }),
                ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
            }),
        );
    }
    return registry;
}
