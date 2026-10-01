import { LLMError } from "../errors.js";
import type {
    ContentPart,
    JsonValue,
    LLMRequest,
    Message,
    ToolChoice,
    ToolDefinition,
} from "../types.js";

export interface AnthropicMessage extends Record<string, JsonValue> {
    role: "assistant" | "user";
    content: JsonValue[];
}

export interface AnthropicMessagesRequest extends Record<string, JsonValue | undefined> {
    model: string;
    max_tokens: number;
    messages: JsonValue[];
    stream: true;
}

function invalid(message: string): never {
    throw new LLMError("invalid_request", message);
}

function textFromSystemMessage(message: Message): string {
    if (typeof message.content === "string") return message.content;
    const text: string[] = [];
    for (const part of message.content) {
        if (part.type !== "text") {
            invalid("Anthropic system messages only support text content in this adapter");
        }
        text.push(part.text);
    }
    return text.join("\n");
}

function contentPartToWire(part: ContentPart): JsonValue {
    switch (part.type) {
        case "text":
            return { type: "text", text: part.text };
        case "image":
            return {
                type: "image",
                source: { type: "base64", media_type: part.mime_type, data: part.data },
            };
        case "file":
        case "input_file":
            return invalid("Anthropic file content is outside this adapter's current scope");
    }
}

function contentToBlocks(message: Message): JsonValue[] {
    if (typeof message.content === "string") {
        return message.content === "" ? [] : [{ type: "text", text: message.content }];
    }
    return message.content.map(contentPartToWire);
}

function parseToolInput(argumentsText: string, callId: string): JsonValue {
    let parsed: unknown;
    try {
        parsed = JSON.parse(argumentsText);
    } catch (error) {
        throw new LLMError("invalid_request", `Tool call ${callId} has invalid JSON arguments`, {
            cause: error,
        });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return invalid(`Tool call ${callId} arguments must encode a JSON object`);
    }
    return parsed as JsonValue;
}

function reasoningBlocks(message: Message): JsonValue[] {
    const blocks: JsonValue[] = [];
    for (const rawDetail of message.reasoning_details ?? []) {
        let detail: JsonValue = rawDetail;
        if (typeof detail === "string") {
            try {
                detail = JSON.parse(detail) as JsonValue;
            } catch {
                continue;
            }
        }
        if (typeof detail !== "object" || detail === null || Array.isArray(detail)) continue;
        if (detail.type === "thinking" && typeof detail.thinking === "string") {
            blocks.push({
                type: "thinking",
                thinking: detail.thinking,
                ...(typeof detail.signature === "string" ? { signature: detail.signature } : {}),
            });
        } else if (detail.type === "redacted_thinking" && typeof detail.data === "string") {
            blocks.push({ type: "redacted_thinking", data: detail.data });
        }
    }
    return blocks;
}

function messageToWire(message: Message): AnthropicMessage | undefined {
    if (message.role === "system") return undefined;
    if (message.role === "tool") {
        if (message.tool_call_id === undefined || message.tool_call_id === "") {
            return invalid("Anthropic tool messages require a tool_call_id");
        }
        const content =
            typeof message.content === "string"
                ? message.content
                : message.content.map(contentPartToWire);
        return {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: message.tool_call_id,
                    content,
                    ...(message.metadata?.is_error === true ? { is_error: true } : {}),
                },
            ],
        };
    }

    const blocks = contentToBlocks(message);
    if (message.role === "assistant") {
        blocks.unshift(...reasoningBlocks(message));
        for (const call of message.tool_calls ?? []) {
            if (call.function === undefined) {
                return invalid(
                    `Anthropic only supports function tool calls; ${call.id} has no function`,
                );
            }
            blocks.push({
                type: "tool_use",
                id: call.id,
                name: call.function.name,
                input: parseToolInput(call.function.arguments, call.id),
            });
        }
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    return { role: message.role, content: blocks };
}

function mergeAdjacentMessages(messages: readonly AnthropicMessage[]): AnthropicMessage[] {
    const merged: AnthropicMessage[] = [];
    for (const message of messages) {
        const previous = merged.at(-1);
        if (previous?.role === message.role) {
            previous.content.push(...message.content);
        } else {
            merged.push({ role: message.role, content: [...message.content] });
        }
    }
    return merged;
}

function toolToWire(tool: ToolDefinition): JsonValue {
    if (tool.function === undefined) {
        return invalid(`Anthropic function tool ${tool.type} is missing its function definition`);
    }
    return {
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters,
        ...(tool.input_examples === undefined ? {} : { input_examples: tool.input_examples }),
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
        ...(tool.allowed_callers === undefined ? {} : { allowed_callers: tool.allowed_callers }),
        ...(tool.defer_loading === undefined ? {} : { defer_loading: tool.defer_loading }),
    };
}

function toolChoiceToWire(choice: ToolChoice, parallelToolCalls?: boolean): JsonValue {
    let wire: Record<string, JsonValue>;
    if (typeof choice === "string") {
        wire = { type: choice };
    } else if ("tools" in choice) {
        wire =
            choice.mode === "required" && choice.tools.length === 1
                ? { type: "tool", name: choice.tools[0] as string }
                : { type: choice.mode === "required" ? "any" : "auto" };
    } else {
        wire = { type: "tool", name: choice.function.name };
    }
    if (parallelToolCalls === false) wire.disable_parallel_tool_use = true;
    return wire;
}

export function toAnthropicMessagesRequest(
    request: LLMRequest,
    defaultMaxTokens = 4_096,
): AnthropicMessagesRequest {
    if (request.model.trim() === "") invalid("model must not be empty");

    const systemParts = [
        request.system_prompt,
        ...request.messages
            .filter((message) => message.role === "system")
            .map(textFromSystemMessage),
    ].filter((part): part is string => part !== undefined && part !== "");
    const converted = request.messages
        .map(messageToWire)
        .filter((message): message is AnthropicMessage => message !== undefined);
    const messages = mergeAdjacentMessages(converted);
    if (messages.length === 0) invalid("Anthropic request has no user or assistant messages");

    const toolChoice =
        request.tool_choice === undefined && request.parallel_tool_calls !== false
            ? undefined
            : toolChoiceToWire(request.tool_choice ?? "auto", request.parallel_tool_calls);
    return {
        model: request.model,
        max_tokens: request.max_tokens ?? defaultMaxTokens,
        messages,
        stream: true,
        ...(systemParts.length === 0 ? {} : { system: systemParts.join("\n\n") }),
        ...(request.tools === undefined || request.tools.length === 0
            ? {}
            : { tools: request.tools.map(toolToWire) }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.top_p === undefined ? {} : { top_p: request.top_p }),
        ...(request.top_k === undefined ? {} : { top_k: request.top_k }),
        ...(request.stop_sequences === undefined ? {} : { stop_sequences: request.stop_sequences }),
        ...(request.thinking_budget === undefined
            ? {}
            : { thinking: { type: "enabled", budget_tokens: request.thinking_budget } }),
        ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
        ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
        ...(request.service_tier === undefined ? {} : { service_tier: request.service_tier }),
        ...(request.provider_options ?? {}),
    };
}
