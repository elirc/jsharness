#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { loadConfig, type McpClientConfig, mcpClientConfigSchema } from "@ctvodejs/config";
import { AgentSession, MemoryEventJournal, runConfiguredMcpAgentSession } from "@ctvodejs/core";
import { DryRunCommandExecutor, ProcessCommandExecutor } from "@ctvodejs/exec";
import { serializeThreadEvent, type ThreadEvent } from "@ctvodejs/exec-events";
import {
    createAnthropicProvider,
    createOpenAIProvider,
    createOpenRouterProvider,
    generate,
    type LLMProvider,
    type LLMRequest,
    ScriptedProvider,
    textMessage,
} from "@ctvodejs/llm";
import {
    canonicalMcpToolName,
    createStdioMcpTransport,
    MCP_PROTOCOL_VERSION,
    McpClient,
    McpConnectionManager,
    mcpToolToDefinition,
    TranscriptMcpTransport,
} from "@ctvodejs/mcp";
import { type CommandPolicy, DefaultCommandPolicy } from "@ctvodejs/safety";
import {
    listSessions,
    readSessionManifest,
    SessionEventStore,
    type SessionManifest,
} from "@ctvodejs/session-store";
import { discoverSkills } from "@ctvodejs/skills";
import {
    createApplyPatchTool,
    createCommandTool,
    createMcpToolRegistry,
    createReadOnlyToolRegistry,
    createSkillToolSet,
    createWriteFileTool,
    ToolRegistry,
} from "@ctvodejs/tools";

const version = "0.1.0";
const helpText = `ctvodejs ${version}

Usage:
  ctvodejs --help
  ctvodejs --version
  ctvodejs event-demo
  ctvodejs config-check [path]
  ctvodejs llm-demo
  ctvodejs mcp-demo
  ctvodejs mcp-stdio-demo
  ctvodejs mcp-http-demo
  ctvodejs mcp-server-check <name> [config]
  ctvodejs provider-check <anthropic|openai|openrouter>
  ctvodejs skills-list [root]
  ctvodejs exec-policy <program> [args...]
  ctvodejs session-list [workspace]
  ctvodejs session-inspect <session-id> [workspace]
  ctvodejs agent-demo [prompt...]
  ctvodejs agent-tools-demo [path]
  ctvodejs agent-skill-demo
  ctvodejs agent-mcp-demo
  ctvodejs agent-mcp-config-demo
  ctvodejs agent-command-demo <allow|deny> <program> [args...]
  ctvodejs agent-write-demo <create|replace|deny>
  ctvodejs agent-patch-demo
  ctvodejs agent-search-demo [query]

Commands:
  event-demo  Emit a minimal thread lifecycle as newline-delimited JSON.
  config-check  Validate layered configuration without displaying secrets.
  llm-demo  Exercise provider-neutral streaming without external credentials.
  mcp-demo  Exercise MCP initialization, tool discovery, and a tool call offline.
  mcp-stdio-demo  Run the same MCP lifecycle across a policy-gated child process.
  mcp-http-demo  Run configured MCP lifecycle across a local Streamable HTTP fixture.
  mcp-server-check  Explicitly connect, inspect, and close one configured MCP provider.
  provider-check  Validate provider credentials locally without making a request.
  skills-list  Discover and validate skill metadata without loading instructions.
  exec-policy  Inspect a command policy decision without executing the command.
  session-list  List persisted sessions without modifying them.
  session-inspect  Print one persisted session manifest without modifying it.
  agent-demo  Run one offline scripted agent turn and persist its lifecycle.
  agent-tools-demo  Run an offline, workspace-contained read-tool continuation.
  agent-skill-demo  Exercise skill activation, bounded resources, and approved scripts offline.
  agent-mcp-demo  Exercise approval-gated MCP tool continuation offline.
  agent-mcp-config-demo  Exercise a configured MCP subprocess through an agent turn.
  agent-command-demo  Exercise approval-gated command flow with a dry-run executor.
  agent-write-demo  Exercise previewed file writes in a disposable workspace.
  agent-patch-demo  Exercise a transactional multi-file patch in a disposable workspace.
  agent-search-demo  Exercise bounded literal code search in a disposable workspace.
`;

export interface AgentDemoResult {
    content: string;
    session_id: string;
}

export interface McpDemoResult {
    content: string;
    server_name: string;
    tool_name: string;
}

export interface McpServerCheckResult {
    provider_name: string;
    tool_count: number;
    tools: string[];
}

export type CommandDemoDecision = "allow" | "deny";
export type WriteDemoMode = "create" | "deny" | "replace";

function queuedProvider(
    providers: readonly ScriptedProvider[],
    on_request?: (request: LLMRequest) => void,
): LLMProvider {
    let request_index = 0;
    return {
        name: "scripted-tool-demo",
        capabilities: (model) =>
            providers[0]?.capabilities(model) ?? new ScriptedProvider([]).capabilities(model),
        validateRequest: (request) => providers[0]?.validateRequest(request),
        stream(request, options) {
            on_request?.(structuredClone(request));
            const provider = providers[request_index];
            request_index += 1;
            if (provider === undefined) {
                throw new Error("scripted tool demo received too many model requests");
            }
            return provider.stream(request, options);
        },
    };
}

async function runOfflineMcpDemo(): Promise<McpDemoResult> {
    const transport = new TranscriptMcpTransport([
        {
            type: "request",
            method: "initialize",
            result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture-server", version: "1.0.0" },
            },
        },
        { type: "notification", method: "notifications/initialized" },
        {
            type: "request",
            method: "tools/list",
            result: {
                tools: [
                    {
                        name: "echo",
                        description: "Echo one message.",
                        inputSchema: {
                            type: "object",
                            properties: { message: { type: "string" } },
                            required: ["message"],
                        },
                    },
                ],
            },
        },
        {
            type: "request",
            method: "tools/call",
            params: { name: "echo", arguments: { message: "hello from MCP" } },
            result: { content: [{ type: "text", text: "hello from MCP" }] },
        },
    ]);
    const client = new McpClient({ server_name: "fixture", transport });
    try {
        await client.initialize();
        const tools = await client.listTools();
        const tool = tools[0];
        if (tools.length !== 1 || tool === undefined) {
            throw new Error("MCP demo expected exactly one tool");
        }
        const definition = mcpToolToDefinition(client.serverName(), tool);
        const tool_name = canonicalMcpToolName(client.serverName(), tool.name);
        const result = await client.callTool(tool.name, { message: "hello from MCP" });
        const firstContent = result.content[0];
        if (
            definition.function?.name !== tool_name ||
            result.is_error ||
            firstContent?.type !== "text" ||
            firstContent.text !== "hello from MCP"
        ) {
            throw new Error("MCP demo transcript produced an unexpected result");
        }
        transport.assertComplete();
        return {
            content: firstContent.text,
            server_name: client.serverName(),
            tool_name: definition.function.name,
        };
    } finally {
        await client.close();
    }
}

async function runStdioMcpDemo(): Promise<McpDemoResult> {
    const fixture_path = fileURLToPath(
        new URL("../../../packages/mcp/fixtures/stdio-server.mjs", import.meta.url),
    );
    const transport = await createStdioMcpTransport(
        {
            program: process.execPath,
            args: [fixture_path, "normal"],
            cwd: ".",
        },
        {
            workspace_root: process.cwd(),
            allowed_programs: [process.execPath],
        },
    );
    const client = new McpClient({ server_name: "stdio-fixture", transport });
    try {
        await client.initialize();
        const tools = await client.listTools();
        const echo_tool = tools.find((tool) => tool.name === "echo");
        if (echo_tool === undefined) throw new Error("MCP stdio demo did not discover echo");
        const result = await client.callTool(echo_tool.name, { message: "hello over stdio" });
        const first_content = result.content[0];
        if (result.is_error || first_content?.type !== "text") {
            throw new Error("MCP stdio demo received an unexpected tool result");
        }
        return {
            content: String(first_content.text ?? ""),
            server_name: client.serverName(),
            tool_name: canonicalMcpToolName(client.serverName(), echo_tool.name),
        };
    } finally {
        await client.close();
    }
}

async function runStreamableHttpMcpDemo(): Promise<McpDemoResult> {
    let delete_received = false;
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        request.on("end", () => {
            if (
                request.headers.authorization !== "Bearer demo-secret" ||
                request.headers["x-demo"] !== "configured-header"
            ) {
                response.writeHead(401);
                response.end();
                return;
            }
            if (request.method === "DELETE") {
                delete_received = true;
                response.writeHead(200);
                response.end();
                return;
            }
            try {
                const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                    id?: number;
                    method?: string;
                    params?: { arguments?: { message?: string } };
                };
                if (message.method === "notifications/initialized") {
                    response.writeHead(202);
                    response.end();
                    return;
                }
                const result =
                    message.method === "initialize"
                        ? {
                              protocolVersion: MCP_PROTOCOL_VERSION,
                              capabilities: { tools: {} },
                              serverInfo: { name: "http-fixture", version: "1.0.0" },
                          }
                        : message.method === "tools/list"
                          ? {
                                tools: [
                                    {
                                        name: "echo",
                                        description: "Echo one message over Streamable HTTP.",
                                        inputSchema: {
                                            type: "object",
                                            properties: { message: { type: "string" } },
                                            required: ["message"],
                                        },
                                    },
                                ],
                            }
                          : {
                                content: [
                                    {
                                        type: "text",
                                        text: String(message.params?.arguments?.message ?? ""),
                                    },
                                ],
                            };
                const envelope = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
                if (message.method === "tools/list") {
                    response.writeHead(200, { "content-type": "text/event-stream" });
                    response.end(`id: demo-tools\ndata: ${envelope}\n\n`);
                    return;
                }
                response.writeHead(200, {
                    "content-type": "application/json",
                    ...(message.method === "initialize"
                        ? { "mcp-session-id": "demo-session" }
                        : {}),
                });
                response.end(envelope);
            } catch {
                response.writeHead(400);
                response.end();
            }
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
        server.close();
        throw new Error("MCP HTTP demo could not bind its local fixture");
    }
    const config = mcpClientConfigSchema.parse({
        enabled: true,
        providers: [
            {
                name: "http-fixture",
                transport: "http",
                endpoint: `http://127.0.0.1:${address.port}/mcp`,
                api_key_env: "CTVODE_HTTP_DEMO_TOKEN",
                env_http_headers: { "X-Demo": "CTVODE_HTTP_DEMO_HEADER" },
                allow_loopback_http: true,
                max_concurrent_requests: 4,
            },
        ],
        requirements: { allowed_stdio_commands: [] },
        max_concurrent_connections: 1,
        request_timeout_seconds: 5,
    });
    const manager = new McpConnectionManager({
        config,
        workspace_root: process.cwd(),
        environment: {
            CTVODE_HTTP_DEMO_TOKEN: "demo-secret",
            CTVODE_HTTP_DEMO_HEADER: "configured-header",
        },
    });
    let demo_result: McpDemoResult;
    try {
        const connection = await manager.connect("http-fixture");
        const client = connection.client;
        const tools = connection.tools;
        const echo_tool = tools.find((tool) => tool.name === "echo");
        if (echo_tool === undefined) throw new Error("MCP HTTP demo did not discover echo");
        const result = await client.callTool(echo_tool.name, {
            message: "hello over Streamable HTTP",
        });
        const first_content = result.content[0];
        if (result.is_error || first_content?.type !== "text") {
            throw new Error("MCP HTTP demo received an unexpected tool result");
        }
        demo_result = {
            content: String(first_content.text ?? ""),
            server_name: client.serverName(),
            tool_name: canonicalMcpToolName(client.serverName(), echo_tool.name),
        };
    } finally {
        await manager.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (!delete_received) throw new Error("MCP HTTP demo did not delete its session");
    return demo_result;
}

async function runConfiguredMcpServerCheck(
    name: string,
    config: McpClientConfig,
    workspace_root: string,
    environment: NodeJS.ProcessEnv,
): Promise<McpServerCheckResult> {
    const manager = new McpConnectionManager({
        config,
        workspace_root,
        environment,
    });
    try {
        const connection = await manager.connect(name);
        return {
            provider_name: name,
            tool_count: connection.tools.length,
            tools: connection.tools.map((tool) => tool.name).sort(),
        };
    } finally {
        await manager.close();
    }
}

async function runOfflineAgentMcpDemo(): Promise<AgentDemoResult> {
    const transport = new TranscriptMcpTransport([
        {
            type: "request",
            method: "initialize",
            result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture-server", version: "1.0.0" },
            },
        },
        { type: "notification", method: "notifications/initialized" },
        {
            type: "request",
            method: "tools/list",
            result: {
                tools: [
                    {
                        name: "echo",
                        description: "Echo one approved message.",
                        inputSchema: {
                            type: "object",
                            properties: { message: { type: "string" } },
                            required: ["message"],
                        },
                    },
                ],
            },
        },
        {
            type: "request",
            method: "tools/call",
            params: { name: "echo", arguments: { message: "hello through agent" } },
            result: { content: [{ type: "text", text: "remote echo: hello through agent" }] },
        },
    ]);
    const client = new McpClient({ server_name: "fixture", transport });
    const session_id = `mcp-agent-demo-${randomUUID()}`;
    try {
        await client.initialize();
        const tools = await client.listTools();
        let approval_count = 0;
        const registry = createMcpToolRegistry({
            client,
            tools,
            request_approval: async (request) => {
                if (
                    request.server_name !== "fixture" ||
                    request.remote_tool_name !== "echo" ||
                    request.arguments_value.message !== "hello through agent"
                ) {
                    throw new Error("MCP demo approval did not receive the exact invocation");
                }
                approval_count += 1;
                return "allow";
            },
        });
        const tool_name = registry.definitions()[0]?.function?.name;
        if (tool_name === undefined) throw new Error("MCP demo did not register its remote tool");
        const requests: LLMRequest[] = [];
        const provider = queuedProvider(
            [
                new ScriptedProvider([
                    {
                        event: {
                            type: "tool_call.started",
                            call_id: "call-mcp",
                            name: tool_name,
                        },
                    },
                    {
                        event: {
                            type: "tool_call.delta",
                            call_id: "call-mcp",
                            delta: JSON.stringify({ message: "hello through agent" }),
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-mcp-agent-demo",
                                finish_reason: "tool_calls",
                                tool_references: [],
                            },
                        },
                    },
                ]),
                new ScriptedProvider([
                    {
                        event: {
                            type: "text.delta",
                            delta: "Agent continued after one approved MCP call.",
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-mcp-agent-demo",
                                finish_reason: "stop",
                                tool_references: [],
                            },
                        },
                    },
                ]),
            ],
            (request) => requests.push(request),
        );
        const journal = new MemoryEventJournal();
        const session = await AgentSession.create({
            thread_id: `thread-${randomUUID()}`,
            session_id,
            model: "scripted-mcp-agent-demo",
            provider,
            journal,
            tool_definitions: registry.definitions(),
        });
        const outcome = await session.runWithTools(
            "Use the remote echo tool",
            (call, options) =>
                registry.execute(call, {
                    workspace_root: process.cwd(),
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 1 },
        );
        if (outcome.type !== "final") {
            throw new Error(`MCP agent demo stopped with outcome: ${outcome.type}`);
        }
        const firstRequest = requests[0];
        const secondRequest = requests[1];
        const permissionEvents = journal.events.filter(
            (event) =>
                event.type === "permission.requested" || event.type === "permission.resolved",
        );
        if (
            approval_count !== 1 ||
            firstRequest?.tools?.some((tool) => tool.function?.name === tool_name) !== true ||
            firstRequest.messages.some((message) => message.role === "tool") ||
            secondRequest?.messages.some(
                (message) =>
                    message.role === "tool" &&
                    message.content === "remote echo: hello through agent",
            ) !== true ||
            permissionEvents.length !== 2 ||
            permissionEvents[0]?.type !== "permission.requested" ||
            permissionEvents[1]?.type !== "permission.resolved" ||
            permissionEvents[1].decision !== "allow"
        ) {
            throw new Error("MCP agent demo violated approval or continuation ordering");
        }
        transport.assertComplete();
        await session.complete({ result: outcome.result.response.content });
        return { content: outcome.result.response.content ?? "", session_id };
    } finally {
        await client.close();
    }
}

async function runConfiguredAgentMcpDemo(): Promise<AgentDemoResult> {
    const fixture_path = fileURLToPath(
        new URL("../../../packages/mcp/fixtures/stdio-server.mjs", import.meta.url),
    );
    const tool_name = canonicalMcpToolName("fixture", "echo");
    const requests: LLMRequest[] = [];
    const provider = queuedProvider(
        [
            new ScriptedProvider([
                {
                    event: {
                        type: "tool_call.started",
                        call_id: "configured-call",
                        name: tool_name,
                    },
                },
                {
                    event: {
                        type: "tool_call.delta",
                        call_id: "configured-call",
                        delta: JSON.stringify({ message: "hello from configured MCP" }),
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-configured-mcp-demo",
                            finish_reason: "tool_calls",
                            tool_references: [],
                        },
                    },
                },
            ]),
            new ScriptedProvider([
                {
                    event: {
                        type: "text.delta",
                        delta: "Configured MCP agent continued after approval.",
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-configured-mcp-demo",
                            finish_reason: "stop",
                            tool_references: [],
                        },
                    },
                },
            ]),
        ],
        (request) => requests.push(request),
    );
    const session_id = `configured-mcp-agent-demo-${randomUUID()}`;
    let approval_count = 0;
    const result = await runConfiguredMcpAgentSession("Use the configured echo server", {
        agent: {
            thread_id: `thread-${randomUUID()}`,
            session_id,
            model: "scripted-configured-mcp-demo",
            provider,
            journal: new MemoryEventJournal(),
        },
        mcp_config: mcpClientConfigSchema.parse({
            enabled: true,
            providers: [
                {
                    name: "fixture",
                    transport: "stdio",
                    command: process.execPath,
                    args: [fixture_path, "normal"],
                },
            ],
            requirements: { allowed_stdio_commands: [process.execPath] },
            max_concurrent_connections: 1,
            request_timeout_seconds: 5,
        }),
        provider_names: ["fixture"],
        workspace_root: process.cwd(),
        request_approval: async (request) => {
            if (
                request.server_name !== "fixture" ||
                request.remote_tool_name !== "echo" ||
                request.arguments_value.message !== "hello from configured MCP"
            ) {
                throw new Error("configured MCP demo approval received an unexpected request");
            }
            approval_count += 1;
            return "allow";
        },
    });
    if (
        result.outcome.type !== "final" ||
        approval_count !== 1 ||
        requests.length !== 2 ||
        requests[1]?.messages.some(
            (message) => message.role === "tool" && message.content === "hello from configured MCP",
        ) !== true
    ) {
        throw new Error("configured MCP agent demo violated lifecycle ordering");
    }
    return {
        content: result.outcome.result.response.content ?? "",
        session_id,
    };
}

async function runOfflineSkillDemo(): Promise<AgentDemoResult> {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), "ctvodejs-skill-demo-"));
    const skillsRoot = path.join(fixtureRoot, ".agents", "skills");
    const skillPath = path.join(skillsRoot, "review-code");
    const instructions = "Inspect the diff, prioritize correctness, and cite file evidence.";
    const checklist = "Check correctness before style.";
    const scriptOutput = "skill-script:verified";
    const session_id = `skill-demo-${randomUUID()}`;
    try {
        await mkdir(path.join(skillPath, "references"), { recursive: true });
        await mkdir(path.join(skillPath, "scripts"));
        await writeFile(
            path.join(skillPath, "SKILL.md"),
            [
                "---",
                "name: review-code",
                "description: Review code changes for correctness and regressions.",
                "---",
                instructions,
            ].join("\n"),
        );
        await writeFile(path.join(skillPath, "references", "checklist.md"), checklist);
        await writeFile(
            path.join(skillPath, "scripts", "verify.mjs"),
            `console.log("${scriptOutput}");\n`,
        );
        const discovery = await discoverSkills([
            { path: skillsRoot, scope: "repo", precedence: 30 },
        ]);
        if (discovery.skills.length !== 1 || discovery.diagnostics.length !== 0) {
            throw new Error("skill demo discovery did not produce one valid skill");
        }
        const registry = new ToolRegistry();
        const scriptPolicy = new DefaultCommandPolicy();
        let approvalCount = 0;
        for (const tool of createSkillToolSet(discovery.skills, {
            script_execution: {
                executor: new ProcessCommandExecutor({
                    workspace_root: fixtureRoot,
                    policy: scriptPolicy,
                }),
                policy: scriptPolicy,
                request_approval: async (request) => {
                    if (
                        request.invocation.program !== process.execPath ||
                        request.invocation.args[0] !== path.join(skillPath, "scripts", "verify.mjs")
                    ) {
                        throw new Error("skill demo received an unexpected script proposal");
                    }
                    approvalCount += 1;
                    return "allow";
                },
            },
        })) {
            registry.register(tool);
        }
        const requests: LLMRequest[] = [];
        const provider = queuedProvider(
            [
                new ScriptedProvider([
                    {
                        event: {
                            type: "tool_call.started",
                            call_id: "call-skill",
                            name: "read_skill",
                        },
                    },
                    {
                        event: {
                            type: "tool_call.delta",
                            call_id: "call-skill",
                            delta: JSON.stringify({ name: "review-code" }),
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-skill-demo",
                                finish_reason: "tool_calls",
                                tool_references: [],
                            },
                        },
                    },
                ]),
                new ScriptedProvider([
                    {
                        event: {
                            type: "tool_call.started",
                            call_id: "call-skill-resources",
                            name: "list_skill_resources",
                        },
                    },
                    {
                        event: {
                            type: "tool_call.delta",
                            call_id: "call-skill-resources",
                            delta: JSON.stringify({ name: "review-code" }),
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-skill-demo",
                                finish_reason: "tool_calls",
                                tool_references: [],
                            },
                        },
                    },
                ]),
                new ScriptedProvider([
                    {
                        event: {
                            type: "tool_call.started",
                            call_id: "call-skill-reference",
                            name: "read_skill_resource",
                        },
                    },
                    {
                        event: {
                            type: "tool_call.delta",
                            call_id: "call-skill-reference",
                            delta: JSON.stringify({
                                name: "review-code",
                                resource_path: "references/checklist.md",
                            }),
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-skill-demo",
                                finish_reason: "tool_calls",
                                tool_references: [],
                            },
                        },
                    },
                ]),
                new ScriptedProvider([
                    {
                        event: {
                            type: "tool_call.started",
                            call_id: "call-skill-script",
                            name: "run_skill_script",
                        },
                    },
                    {
                        event: {
                            type: "tool_call.delta",
                            call_id: "call-skill-script",
                            delta: JSON.stringify({
                                name: "review-code",
                                resource_path: "scripts/verify.mjs",
                            }),
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-skill-demo",
                                finish_reason: "tool_calls",
                                tool_references: [],
                            },
                        },
                    },
                ]),
                new ScriptedProvider([
                    {
                        event: {
                            type: "text.delta",
                            delta: "Activated review-code, read its bounded checklist resource, and executed its approved script.",
                        },
                    },
                    {
                        event: {
                            type: "done",
                            response: {
                                model: "scripted-skill-demo",
                                finish_reason: "stop",
                                tool_references: [],
                            },
                        },
                    },
                ]),
            ],
            (request) => requests.push(request),
        );
        const journal = new MemoryEventJournal();
        const session = await AgentSession.create({
            thread_id: `thread-${randomUUID()}`,
            session_id,
            model: "scripted-skill-demo",
            provider,
            journal,
            available_skills: discovery.skills,
            tool_definitions: registry.definitions(),
        });
        const outcome = await session.runWithTools(
            "Use the review-code skill",
            (call, options) =>
                registry.execute(call, {
                    workspace_root: fixtureRoot,
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 4 },
        );
        if (outcome.type !== "final") {
            throw new Error(`skill demo stopped with outcome: ${outcome.type}`);
        }
        const firstRequest = requests[0];
        const secondRequest = requests[1];
        const thirdRequest = requests[2];
        const fourthRequest = requests[3];
        const fifthRequest = requests[4];
        const listedResources = thirdRequest?.messages.at(-1)?.content;
        if (
            firstRequest?.system_prompt?.includes("review-code") !== true ||
            firstRequest.system_prompt.includes(instructions) ||
            firstRequest.system_prompt.includes(checklist) ||
            secondRequest?.messages.some(
                (message) => message.role === "tool" && message.content === instructions,
            ) !== true ||
            typeof listedResources !== "string" ||
            !listedResources.includes("references/checklist.md") ||
            !listedResources.includes("scripts/verify.mjs") ||
            listedResources.includes(checklist) ||
            fourthRequest?.messages.at(-1)?.content !== checklist ||
            fifthRequest?.messages.at(-1)?.content !== `${scriptOutput}\n` ||
            approvalCount !== 1 ||
            !journal.events.some(
                (event) =>
                    event.type === "item.completed" && event.item.type === "command_execution",
            )
        ) {
            throw new Error("skill demo violated progressive resource disclosure");
        }
        await session.complete({ result: outcome.result.response.content });
        return { content: outcome.result.response.content ?? "", session_id };
    } finally {
        await rm(fixtureRoot, { force: true, recursive: true });
    }
}

async function runOfflineToolsDemo(requested_path: string): Promise<AgentDemoResult> {
    const session_id = `tools-demo-${randomUUID()}`;
    const registry = createReadOnlyToolRegistry();
    const journal = await SessionEventStore.open({ workspace_root: process.cwd(), session_id });
    const provider = queuedProvider([
        new ScriptedProvider([
            { event: { type: "tool_call.started", call_id: "call-read", name: "read_file" } },
            {
                event: {
                    type: "tool_call.delta",
                    call_id: "call-read",
                    delta: JSON.stringify({ path: requested_path, max_bytes: 4096 }),
                },
            },
            {
                event: {
                    type: "done",
                    response: {
                        model: "scripted-tool-demo",
                        finish_reason: "tool_calls",
                        tool_references: [],
                    },
                },
            },
        ]),
        new ScriptedProvider([
            {
                event: {
                    type: "text.delta",
                    delta: `Read-only tool completed for ${requested_path}.`,
                },
            },
            {
                event: {
                    type: "done",
                    response: {
                        model: "scripted-tool-demo",
                        finish_reason: "stop",
                        tool_references: [],
                    },
                },
            },
        ]),
    ]);
    const session = await AgentSession.create({
        thread_id: `thread-${randomUUID()}`,
        session_id,
        model: "scripted-tool-demo",
        provider,
        journal,
        tool_definitions: registry.definitions(),
    });
    const outcome = await session.runWithTools(
        `Read ${requested_path}`,
        (call, options) =>
            registry.execute(call, {
                workspace_root: process.cwd(),
                signal: options.signal,
                emit: options.emit,
            }),
        { max_tool_rounds: 1 },
    );
    if (outcome.type !== "final") {
        throw new Error(`tool demo stopped with outcome: ${outcome.type}`);
    }
    await session.complete({ result: outcome.result.response.content, durable: true });
    return { content: outcome.result.response.content ?? "", session_id };
}

async function runOfflineCommandDemo(
    decision: CommandDemoDecision,
    program: string,
    args: readonly string[],
): Promise<AgentDemoResult> {
    const workspace_root = process.cwd();
    const session_id = `command-demo-${randomUUID()}`;
    const policy = new DefaultCommandPolicy();
    const executor = new DryRunCommandExecutor({ workspace_root, policy });
    const registry = createReadOnlyToolRegistry().register(
        createCommandTool({
            executor,
            policy,
            request_approval: async () => decision,
        }),
    );
    const journal = await SessionEventStore.open({ workspace_root, session_id });
    const provider = queuedProvider([
        new ScriptedProvider([
            {
                event: {
                    type: "tool_call.started",
                    call_id: "call-command",
                    name: "execute_command",
                },
            },
            {
                event: {
                    type: "tool_call.delta",
                    call_id: "call-command",
                    delta: JSON.stringify({ program, args, cwd: "." }),
                },
            },
            {
                event: {
                    type: "done",
                    response: {
                        model: "scripted-command-demo",
                        finish_reason: "tool_calls",
                        tool_references: [],
                    },
                },
            },
        ]),
        new ScriptedProvider([
            {
                event: {
                    type: "text.delta",
                    delta: `Dry-run command approved: ${program}`,
                },
            },
            {
                event: {
                    type: "done",
                    response: {
                        model: "scripted-command-demo",
                        finish_reason: "stop",
                        tool_references: [],
                    },
                },
            },
        ]),
    ]);
    const session = await AgentSession.create({
        thread_id: `thread-${randomUUID()}`,
        session_id,
        model: "scripted-command-demo",
        provider,
        journal,
        tool_definitions: registry.definitions(),
    });
    const outcome = await session.runWithTools(
        `Dry-run ${program}`,
        (call, options) =>
            registry.execute(call, {
                workspace_root,
                signal: options.signal,
                emit: options.emit,
            }),
        { max_tool_rounds: 1 },
    );
    const content =
        outcome.type === "final"
            ? (outcome.result.response.content ?? "")
            : outcome.type === "tool_error"
              ? (outcome.results.at(-1)?.result.content ?? "Command tool stopped.")
              : "Command tool reached its round limit.";
    await session.complete({ result: content, durable: true });
    return { content, session_id };
}

async function runOfflineWriteDemo(mode: WriteDemoMode): Promise<AgentDemoResult> {
    const fixture_root = await mkdtemp(path.join(tmpdir(), "ctvodejs-write-demo-"));
    const workspace_root = path.join(fixture_root, "workspace");
    const requested_path = mode === "create" ? "created.txt" : "existing.txt";
    const target_path = path.join(workspace_root, requested_path);
    const session_id = `write-demo-${randomUUID()}`;
    try {
        await mkdir(workspace_root);
        if (mode !== "create") {
            await writeFile(target_path, "before\n");
        }
        const registry = createReadOnlyToolRegistry().register(
            createWriteFileTool({
                request_approval: async () => (mode === "deny" ? "deny" : "allow"),
            }),
        );
        const journal = new MemoryEventJournal();
        const provider = queuedProvider([
            new ScriptedProvider([
                {
                    event: {
                        type: "tool_call.started",
                        call_id: "call-write",
                        name: "write_file",
                    },
                },
                {
                    event: {
                        type: "tool_call.delta",
                        call_id: "call-write",
                        delta: JSON.stringify({ path: requested_path, content: "after\n" }),
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-write-demo",
                            finish_reason: "tool_calls",
                            tool_references: [],
                        },
                    },
                },
            ]),
            new ScriptedProvider([
                {
                    event: {
                        type: "text.delta",
                        delta: `File write ${mode} completed in a disposable workspace.`,
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-write-demo",
                            finish_reason: "stop",
                            tool_references: [],
                        },
                    },
                },
            ]),
        ]);
        const session = await AgentSession.create({
            thread_id: `thread-${randomUUID()}`,
            session_id,
            model: "scripted-write-demo",
            provider,
            journal,
            tool_definitions: registry.definitions(),
        });
        const outcome = await session.runWithTools(
            `Demonstrate ${mode} file write`,
            (call, options) =>
                registry.execute(call, {
                    workspace_root,
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 1 },
        );
        const actual_content = await readFile(target_path, "utf8").catch(
            (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") {
                    return null;
                }
                throw error;
            },
        );
        const expected_content = mode === "deny" ? "before\n" : "after\n";
        if (actual_content !== expected_content) {
            throw new Error(`write demo verification failed for ${mode}`);
        }
        const lifecycle_types = journal.events.map((event) => event.type);
        if (
            !lifecycle_types.includes("permission.requested") ||
            !lifecycle_types.includes("permission.resolved")
        ) {
            throw new Error("write demo did not persist its permission lifecycle");
        }
        if (
            mode !== "deny" &&
            !journal.events.some(
                (event) => event.type === "item.completed" && event.item.type === "file_change",
            )
        ) {
            throw new Error("write demo did not persist its file change lifecycle");
        }
        const result_content =
            outcome.type === "final"
                ? (outcome.result.response.content ?? "")
                : outcome.type === "tool_error"
                  ? (outcome.results.at(-1)?.result.content ?? "File write stopped.")
                  : "File write reached its round limit.";
        await session.complete({ result: result_content });
        return { content: result_content, session_id };
    } finally {
        await rm(fixture_root, { force: true, recursive: true });
    }
}

async function runOfflinePatchDemo(): Promise<AgentDemoResult> {
    const fixture_root = await mkdtemp(path.join(tmpdir(), "ctvodejs-patch-demo-"));
    const workspace_root = path.join(fixture_root, "workspace");
    const session_id = `patch-demo-${randomUUID()}`;
    const patch = [
        "*** Begin Patch",
        "*** Add File: added.txt",
        "+added",
        "*** Update File: update.txt",
        "-before",
        "+after",
        "*** Delete File: delete.txt",
        "*** End Patch",
    ].join("\n");
    try {
        await mkdir(workspace_root);
        await Promise.all([
            writeFile(path.join(workspace_root, "update.txt"), "before\n"),
            writeFile(path.join(workspace_root, "delete.txt"), "delete\n"),
        ]);
        const registry = createReadOnlyToolRegistry().register(
            createApplyPatchTool({ request_approval: async () => "allow" }),
        );
        const journal = new MemoryEventJournal();
        const provider = queuedProvider([
            new ScriptedProvider([
                {
                    event: {
                        type: "tool_call.started",
                        call_id: "call-patch",
                        name: "apply_patch",
                    },
                },
                {
                    event: {
                        type: "tool_call.delta",
                        call_id: "call-patch",
                        delta: JSON.stringify({ input: patch }),
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-patch-demo",
                            finish_reason: "tool_calls",
                            tool_references: [],
                        },
                    },
                },
            ]),
            new ScriptedProvider([
                {
                    event: {
                        type: "text.delta",
                        delta: "Transactional patch completed in a disposable workspace.",
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-patch-demo",
                            finish_reason: "stop",
                            tool_references: [],
                        },
                    },
                },
            ]),
        ]);
        const session = await AgentSession.create({
            thread_id: `thread-${randomUUID()}`,
            session_id,
            model: "scripted-patch-demo",
            provider,
            journal,
            tool_definitions: registry.definitions(),
        });
        const outcome = await session.runWithTools(
            "Demonstrate a transactional patch",
            (call, options) =>
                registry.execute(call, {
                    workspace_root,
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 1 },
        );
        if (
            outcome.type !== "final" ||
            (await readFile(path.join(workspace_root, "added.txt"), "utf8")) !== "added\n" ||
            (await readFile(path.join(workspace_root, "update.txt"), "utf8")) !== "after\n" ||
            (await readFile(path.join(workspace_root, "delete.txt"), "utf8").catch(() => null)) !==
                null
        ) {
            throw new Error("patch demo verification failed");
        }
        const file_change = journal.events.find(
            (event) => event.type === "item.completed" && event.item.type === "file_change",
        );
        if (
            file_change?.type !== "item.completed" ||
            file_change.item.type !== "file_change" ||
            file_change.item.changes.length !== 3
        ) {
            throw new Error("patch demo did not persist one three-file change event");
        }
        const content = outcome.result.response.content ?? "";
        await session.complete({ result: content });
        return { content, session_id };
    } finally {
        await rm(fixture_root, { force: true, recursive: true });
    }
}

async function runOfflineSearchDemo(query: string): Promise<AgentDemoResult> {
    const fixture_root = await mkdtemp(path.join(tmpdir(), "ctvodejs-search-demo-"));
    const workspace_root = path.join(fixture_root, "workspace");
    const session_id = `search-demo-${randomUUID()}`;
    try {
        await mkdir(path.join(workspace_root, "src"), { recursive: true });
        await Promise.all([
            writeFile(
                path.join(workspace_root, "src", "first.ts"),
                `export const value = "${query}";\n`,
            ),
            writeFile(
                path.join(workspace_root, "src", "second.ts"),
                `// ${query} appears here too\n`,
            ),
        ]);
        const registry = createReadOnlyToolRegistry();
        const journal = new MemoryEventJournal();
        const provider = queuedProvider([
            new ScriptedProvider([
                {
                    event: {
                        type: "tool_call.started",
                        call_id: "call-search",
                        name: "code_search",
                    },
                },
                {
                    event: {
                        type: "tool_call.delta",
                        call_id: "call-search",
                        delta: JSON.stringify({ query, path: "src", glob: "*.ts" }),
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-search-demo",
                            finish_reason: "tool_calls",
                            tool_references: [],
                        },
                    },
                },
            ]),
            new ScriptedProvider([
                {
                    event: {
                        type: "text.delta",
                        delta: `Bounded search completed for ${query}.`,
                    },
                },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-search-demo",
                            finish_reason: "stop",
                            tool_references: [],
                        },
                    },
                },
            ]),
        ]);
        const session = await AgentSession.create({
            thread_id: `thread-${randomUUID()}`,
            session_id,
            model: "scripted-search-demo",
            provider,
            journal,
            tool_definitions: registry.definitions(),
        });
        const outcome = await session.runWithTools(
            `Search for ${query}`,
            (call, options) =>
                registry.execute(call, {
                    workspace_root,
                    signal: options.signal,
                    emit: options.emit,
                }),
            { max_tool_rounds: 1 },
        );
        const tool_output = journal.events.find(
            (event) => event.type === "item.completed" && event.item.type === "tool_output",
        );
        if (
            outcome.type !== "final" ||
            tool_output?.type !== "item.completed" ||
            tool_output.item.type !== "tool_output" ||
            !tool_output.item.output.includes("src/first.ts:1") ||
            !tool_output.item.output.includes("src/second.ts:1")
        ) {
            throw new Error("search demo verification failed");
        }
        const content = outcome.result.response.content ?? "";
        await session.complete({ result: content });
        return { content, session_id };
    } finally {
        await rm(fixture_root, { force: true, recursive: true });
    }
}

async function runOfflineAgentDemo(prompt: string): Promise<AgentDemoResult> {
    const session_id = `demo-${randomUUID()}`;
    const journal = await SessionEventStore.open({
        workspace_root: process.cwd(),
        session_id,
    });
    const provider = new ScriptedProvider([
        { event: { type: "reasoning.delta", delta: "Using the offline scripted provider." } },
        { event: { type: "text.delta", delta: `Offline agent received: ${prompt}` } },
        {
            event: {
                type: "done",
                response: {
                    model: "scripted-agent-demo",
                    finish_reason: "stop",
                    tool_references: [],
                },
            },
        },
    ]);
    const session = await AgentSession.create({
        thread_id: `thread-${randomUUID()}`,
        session_id,
        model: "scripted-agent-demo",
        provider,
        journal,
    });
    const turn = await session.runTurn(prompt);
    await session.complete({ result: turn.response.content, durable: true });
    return { content: turn.response.content ?? "", session_id };
}

export interface CliIo {
    stdout: (line: string) => void;
    stderr: (line: string) => void;
}

const processIo: CliIo = {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
};

export interface CliDependencies {
    loadConfig: typeof loadConfig;
    environment?: NodeJS.ProcessEnv;
    commandPolicy?: CommandPolicy;
    listSessions?: (workspace_root: string) => Promise<SessionManifest[]>;
    readSessionManifest?: (workspace_root: string, session_id: string) => Promise<SessionManifest>;
    runAgentDemo?: (prompt: string) => Promise<AgentDemoResult>;
    runAgentToolsDemo?: (path: string) => Promise<AgentDemoResult>;
    runAgentSkillDemo?: () => Promise<AgentDemoResult>;
    runAgentMcpDemo?: () => Promise<AgentDemoResult>;
    runAgentMcpConfigDemo?: () => Promise<AgentDemoResult>;
    runAgentCommandDemo?: (
        decision: CommandDemoDecision,
        program: string,
        args: readonly string[],
    ) => Promise<AgentDemoResult>;
    runAgentWriteDemo?: (mode: WriteDemoMode) => Promise<AgentDemoResult>;
    runAgentPatchDemo?: () => Promise<AgentDemoResult>;
    runAgentSearchDemo?: (query: string) => Promise<AgentDemoResult>;
    runMcpDemo?: () => Promise<McpDemoResult>;
    runMcpStdioDemo?: () => Promise<McpDemoResult>;
    runMcpHttpDemo?: () => Promise<McpDemoResult>;
    runMcpServerCheck?: (
        name: string,
        config: McpClientConfig,
        workspace_root: string,
        environment: NodeJS.ProcessEnv,
    ) => Promise<McpServerCheckResult>;
}

const defaultDependencies: CliDependencies = {
    loadConfig,
    environment: process.env,
    commandPolicy: new DefaultCommandPolicy(),
    listSessions,
    readSessionManifest,
    runAgentDemo: runOfflineAgentDemo,
    runAgentToolsDemo: runOfflineToolsDemo,
    runAgentSkillDemo: runOfflineSkillDemo,
    runAgentMcpDemo: runOfflineAgentMcpDemo,
    runAgentMcpConfigDemo: runConfiguredAgentMcpDemo,
    runAgentCommandDemo: runOfflineCommandDemo,
    runAgentWriteDemo: runOfflineWriteDemo,
    runAgentPatchDemo: runOfflinePatchDemo,
    runAgentSearchDemo: runOfflineSearchDemo,
    runMcpDemo: runOfflineMcpDemo,
    runMcpStdioDemo: runStdioMcpDemo,
    runMcpHttpDemo: runStreamableHttpMcpDemo,
    runMcpServerCheck: runConfiguredMcpServerCheck,
};

export async function runCli(
    argv: string[],
    io: CliIo = processIo,
    dependencies: CliDependencies = defaultDependencies,
): Promise<number> {
    let values: { help?: boolean; version?: boolean };
    let positionals: string[];

    try {
        ({ values, positionals } = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                help: { type: "boolean", short: "h" },
                version: { type: "boolean", short: "v" },
            },
        }));
    } catch (error) {
        io.stderr(error instanceof Error ? error.message : String(error));
        return 2;
    }

    if (values.version) {
        io.stdout(version);
        return 0;
    }

    if (values.help || positionals.length === 0) {
        io.stdout(helpText);
        return 0;
    }

    if (positionals[0] !== "event-demo" || positionals.length !== 1) {
        if (positionals[0] === "config-check" && positionals.length <= 2) {
            try {
                const loaded = await dependencies.loadConfig({
                    workspaceConfigPath: positionals[1],
                });
                io.stdout(`Configuration valid (${loaded.layers.length} active layers).`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "llm-demo" && positionals.length === 1) {
            const provider = new ScriptedProvider([
                { event: { type: "text.delta", delta: "Provider-neutral " } },
                { event: { type: "text.delta", delta: "streaming works." } },
                {
                    event: {
                        type: "done",
                        response: {
                            model: "scripted-demo",
                            finish_reason: "stop",
                            tool_references: [],
                        },
                    },
                },
            ]);
            const response = await generate(provider, {
                model: "scripted-demo",
                messages: [textMessage("user", "Run the offline demo")],
            });
            io.stdout(response.content ?? "");
            return 0;
        }
        if (positionals[0] === "mcp-demo" && positionals.length === 1) {
            try {
                const result = await (dependencies.runMcpDemo ?? runOfflineMcpDemo)();
                io.stdout(JSON.stringify(result));
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "mcp-stdio-demo" && positionals.length === 1) {
            try {
                const result = await (dependencies.runMcpStdioDemo ?? runStdioMcpDemo)();
                io.stdout(JSON.stringify(result));
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "mcp-http-demo" && positionals.length === 1) {
            try {
                const result = await (dependencies.runMcpHttpDemo ?? runStreamableHttpMcpDemo)();
                io.stdout(JSON.stringify(result));
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (
            positionals[0] === "mcp-server-check" &&
            positionals.length >= 2 &&
            positionals.length <= 3
        ) {
            const name = positionals[1];
            if (name === undefined) return 2;
            try {
                const loaded = await dependencies.loadConfig({
                    workspaceConfigPath: positionals[2],
                });
                const result = await (
                    dependencies.runMcpServerCheck ?? runConfiguredMcpServerCheck
                )(name, loaded.config.mcp, process.cwd(), dependencies.environment ?? process.env);
                io.stdout(JSON.stringify(result));
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "provider-check" && positionals.length === 2) {
            const providerName = positionals[1];
            const environment = dependencies.environment ?? process.env;
            if (
                providerName !== "anthropic" &&
                providerName !== "openai" &&
                providerName !== "openrouter"
            ) {
                io.stderr(`Unknown provider: ${providerName}`);
                return 2;
            }
            const keyVariable =
                providerName === "anthropic"
                    ? "ANTHROPIC_API_KEY"
                    : providerName === "openai"
                      ? "OPENAI_API_KEY"
                      : "OPENROUTER_API_KEY";
            const apiKey = environment[keyVariable];
            if (apiKey === undefined || apiKey.trim() === "") {
                io.stderr(`${keyVariable} is not configured.`);
                return 1;
            }
            const provider =
                providerName === "anthropic"
                    ? createAnthropicProvider({ api_key: apiKey })
                    : providerName === "openai"
                      ? createOpenAIProvider({ api_key: apiKey })
                      : createOpenRouterProvider({ api_key: apiKey });
            provider.validateRequest({
                model: "configuration-check",
                messages: [textMessage("user", "configuration check")],
            });
            io.stdout(`${providerName} provider configuration is valid.`);
            return 0;
        }
        if (positionals[0] === "skills-list" && positionals.length <= 2) {
            const skillsRoot = positionals[1] ?? path.join(process.cwd(), ".agents", "skills");
            const result = await discoverSkills([
                { path: skillsRoot, scope: "repo", precedence: 30 },
            ]);
            for (const skill of result.skills) {
                io.stdout(
                    JSON.stringify({
                        name: skill.manifest.name,
                        description: skill.manifest.description,
                        scope: skill.scope,
                        path: skill.skill_path,
                    }),
                );
            }
            for (const entry of result.diagnostics) {
                io.stderr(`${entry.path}: ${entry.message}`);
            }
            return result.diagnostics.some((entry) => entry.code !== "duplicate_name") ? 1 : 0;
        }
        if (positionals[0] === "exec-policy" && positionals.length >= 2) {
            const program = positionals[1];
            if (program === undefined) {
                io.stderr("exec-policy requires a program.");
                return 2;
            }
            const decision = (dependencies.commandPolicy ?? new DefaultCommandPolicy()).evaluate({
                program,
                args: positionals.slice(2),
                cwd: process.cwd(),
            });
            io.stdout(JSON.stringify(decision));
            return 0;
        }
        if (positionals[0] === "session-list" && positionals.length <= 2) {
            try {
                const sessions = await (dependencies.listSessions ?? listSessions)(
                    positionals[1] ?? process.cwd(),
                );
                for (const session of sessions) {
                    io.stdout(JSON.stringify(session));
                }
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (
            positionals[0] === "session-inspect" &&
            positionals.length >= 2 &&
            positionals.length <= 3
        ) {
            const session_id = positionals[1];
            if (session_id === undefined) {
                io.stderr("session-inspect requires a session id.");
                return 2;
            }
            try {
                const manifest = await (dependencies.readSessionManifest ?? readSessionManifest)(
                    positionals[2] ?? process.cwd(),
                    session_id,
                );
                io.stdout(JSON.stringify(manifest, null, 2));
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-demo") {
            const prompt = positionals.slice(1).join(" ").trim() || "Hello from ctvodejs";
            try {
                const result = await (dependencies.runAgentDemo ?? runOfflineAgentDemo)(prompt);
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-tools-demo" && positionals.length <= 2) {
            const requested_path = positionals[1] ?? "README.md";
            try {
                const result = await (dependencies.runAgentToolsDemo ?? runOfflineToolsDemo)(
                    requested_path,
                );
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-skill-demo" && positionals.length === 1) {
            try {
                const result = await (dependencies.runAgentSkillDemo ?? runOfflineSkillDemo)();
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-mcp-demo" && positionals.length === 1) {
            try {
                const result = await (dependencies.runAgentMcpDemo ?? runOfflineAgentMcpDemo)();
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-mcp-config-demo" && positionals.length === 1) {
            try {
                const result = await (
                    dependencies.runAgentMcpConfigDemo ?? runConfiguredAgentMcpDemo
                )();
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-command-demo") {
            const decision = positionals[1];
            const program = positionals[2];
            if ((decision !== "allow" && decision !== "deny") || program === undefined) {
                io.stderr("Usage: ctvodejs agent-command-demo <allow|deny> <program> [args...]");
                return 2;
            }
            try {
                const result = await (dependencies.runAgentCommandDemo ?? runOfflineCommandDemo)(
                    decision,
                    program,
                    positionals.slice(3),
                );
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-write-demo") {
            const mode = positionals[1];
            if (
                (mode !== "create" && mode !== "replace" && mode !== "deny") ||
                positionals.length !== 2
            ) {
                io.stderr("Usage: ctvodejs agent-write-demo <create|replace|deny>");
                return 2;
            }
            try {
                const result = await (dependencies.runAgentWriteDemo ?? runOfflineWriteDemo)(mode);
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-patch-demo" && positionals.length === 1) {
            try {
                const result = await (dependencies.runAgentPatchDemo ?? runOfflinePatchDemo)();
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        if (positionals[0] === "agent-search-demo" && positionals.length <= 2) {
            const query = positionals[1] ?? "needle";
            try {
                const result = await (dependencies.runAgentSearchDemo ?? runOfflineSearchDemo)(
                    query,
                );
                io.stdout(result.content);
                io.stdout(`Session: ${result.session_id}`);
                return 0;
            } catch (error) {
                io.stderr(error instanceof Error ? error.message : String(error));
                return 1;
            }
        }
        io.stderr(`Unknown command: ${positionals.join(" ")}`);
        return 2;
    }

    const events: ThreadEvent[] = [
        { type: "thread.started", thread_id: "demo-thread" },
        {
            type: "item.started",
            item: { id: "message-1", type: "agent_message", text: "Starting the demo." },
        },
        {
            type: "item.completed",
            item: { id: "message-1", type: "agent_message", text: "Demo complete." },
        },
        {
            type: "thread.completed",
            thread_id: "demo-thread",
            session_id: "demo-session",
            subtype: "success",
            outcome_code: "completed",
            result: "Lifecycle event contract is running.",
            usage: {
                input_tokens: 0,
                cached_input_tokens: 0,
                cache_creation_tokens: 0,
                output_tokens: 0,
            },
            num_turns: 0,
        },
    ];

    for (const event of events) {
        io.stdout(JSON.stringify(serializeThreadEvent(event)));
    }

    return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runCli(process.argv.slice(2)).then((exitCode) => {
        process.exitCode = exitCode;
    });
}
