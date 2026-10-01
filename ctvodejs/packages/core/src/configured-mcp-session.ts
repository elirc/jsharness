import type { McpClientConfig } from "@ctvodejs/config";
import type { PermissionDecision } from "@ctvodejs/exec-events";
import {
    createMcpSessionCatalog,
    McpConnectionManager,
    type McpSessionCatalogOptions,
} from "@ctvodejs/mcp";
import {
    createMcpCatalogToolRegistry,
    type McpToolApprovalRequest,
    type ToolRegistry,
} from "@ctvodejs/tools";

import {
    AgentSession,
    type AgentSessionOptions,
    type RunTurnOptions,
    type ToolLoopOutcome,
} from "./agent-session.js";
import { CONFIGURED_MCP_TOOL_GUIDANCE } from "./tool-guidance.js";

export interface ConfiguredMcpAgentSessionOptions {
    agent: Omit<AgentSessionOptions, "tool_definitions">;
    catalog?: Omit<McpSessionCatalogOptions, "signal">;
    environment?: NodeJS.ProcessEnv;
    manager_factory?: (options: {
        config: McpClientConfig;
        environment?: NodeJS.ProcessEnv;
        workspace_root: string;
    }) => McpConnectionManager;
    max_tool_rounds?: number;
    mcp_config: McpClientConfig;
    provider_names: readonly string[];
    request_approval: (
        request: McpToolApprovalRequest,
        options: { signal?: AbortSignal },
    ) => Promise<PermissionDecision>;
    tool_timeout_ms?: number;
    workspace_root: string;
}

export type RunConfiguredMcpAgentSessionOptions = RunTurnOptions;

export interface ConfiguredMcpAgentSessionResult {
    outcome: ToolLoopOutcome;
    provider_names: readonly string[];
    tool_names: readonly string[];
}

function completionForOutcome(outcome: ToolLoopOutcome): {
    outcome_code: string;
    result?: string;
    stop_reason?: string;
    subtype: "error_during_execution" | "success";
} {
    if (outcome.type === "final") {
        return {
            subtype: "success",
            outcome_code: "completed",
            ...(outcome.result.response.content === undefined
                ? {}
                : { result: outcome.result.response.content }),
        };
    }
    return {
        subtype: "error_during_execution",
        outcome_code: outcome.type,
        stop_reason: outcome.type,
    };
}

/** Run one complete configured-MCP agent session and always release its process tree. */
export async function runConfiguredMcpAgentSession(
    user_input: string,
    dependencies: ConfiguredMcpAgentSessionOptions,
    options: RunConfiguredMcpAgentSessionOptions = {},
): Promise<ConfiguredMcpAgentSessionResult> {
    const manager_options = {
        config: dependencies.mcp_config,
        workspace_root: dependencies.workspace_root,
        ...(dependencies.environment === undefined
            ? {}
            : { environment: dependencies.environment }),
    };
    const manager =
        dependencies.manager_factory?.(manager_options) ??
        new McpConnectionManager(manager_options);
    let session: AgentSession | undefined;
    let registry: ToolRegistry | undefined;
    try {
        const catalog = await createMcpSessionCatalog(manager, dependencies.provider_names, {
            ...dependencies.catalog,
            signal: options.signal,
        });
        registry = createMcpCatalogToolRegistry({
            catalog,
            request_approval: dependencies.request_approval,
            ...(dependencies.tool_timeout_ms === undefined
                ? {}
                : { timeout_ms: dependencies.tool_timeout_ms }),
        });
        session = await AgentSession.create({
            ...dependencies.agent,
            system_prompt: [dependencies.agent.system_prompt, CONFIGURED_MCP_TOOL_GUIDANCE]
                .filter((part): part is string => part !== undefined && part.trim() !== "")
                .join("\n\n"),
            tool_definitions: registry.definitions(),
        });
        const outcome = await session.runWithTools(
            user_input,
            (call, context) =>
                (registry as ToolRegistry).execute(call, {
                    workspace_root: dependencies.workspace_root,
                    signal: context.signal,
                    emit: context.emit,
                }),
            {
                signal: options.signal,
                ...(dependencies.max_tool_rounds === undefined
                    ? {}
                    : { max_tool_rounds: dependencies.max_tool_rounds }),
            },
        );
        await session.complete(
            options.signal?.aborted
                ? {
                      subtype: "cancelled",
                      outcome_code: "cancelled",
                      stop_reason: "caller_cancelled",
                  }
                : completionForOutcome(outcome),
        );
        return {
            outcome,
            provider_names: catalog.map((entry) => entry.provider_name),
            tool_names: registry.definitions().map((definition) => definition.function?.name ?? ""),
        };
    } catch (error) {
        if (session !== undefined) {
            await session
                .complete({
                    subtype: options.signal?.aborted ? "cancelled" : "error_during_execution",
                    outcome_code: options.signal?.aborted ? "cancelled" : "session_failed",
                    stop_reason: error instanceof Error ? error.message : "unknown error",
                })
                .catch(() => undefined);
        }
        throw error;
    } finally {
        await manager.close();
    }
}
