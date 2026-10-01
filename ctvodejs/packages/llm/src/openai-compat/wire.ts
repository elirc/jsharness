import { LLMError } from "../errors.js";
import type {
    ContentPart,
    JsonValue,
    LLMRequest,
    Message,
    ToolChoice,
    ToolDefinition,
} from "../types.js";

export interface OpenAIChatRequest extends Record<string, JsonValue | undefined> {
    model: string;
    messages: JsonValue[];
    stream: true;
}

function contentPartToWire(part: ContentPart): JsonValue {
    switch (part.type) {
        case "text":
            return { type: "text", text: part.text };
        case "image":
            return {
                type: "image_url",
                image_url: { url: `data:${part.mime_type};base64,${part.data}` },
            };
        case "file":
        case "input_file":
            return {
                type: "file",
                file: {
                    ...(part.filename === undefined ? {} : { filename: part.filename }),
                    ...(part.file_id === undefined ? {} : { file_id: part.file_id }),
                    ...(part.file_data === undefined ? {} : { file_data: part.file_data }),
                    ...(part.file_url === undefined ? {} : { file_url: part.file_url }),
                },
            };
    }
}

function messageToWire(message: Message): JsonValue {
    const wire: Record<string, JsonValue> = {
        role: message.role,
        content: Array.isArray(message.content)
            ? message.content.map(contentPartToWire)
            : message.content,
    };
    if (message.tool_call_id !== undefined) wire.tool_call_id = message.tool_call_id;
    if (message.reasoning !== undefined) wire.reasoning = message.reasoning;
    if (message.reasoning_details !== undefined) wire.reasoning_details = message.reasoning_details;
    if (message.tool_calls !== undefined) {
        wire.tool_calls = message.tool_calls.map((call) => ({
            id: call.id,
            type: call.type,
            ...(call.function === undefined
                ? {}
                : {
                      function: {
                          name: call.function.name,
                          arguments: call.function.arguments,
                      },
                  }),
        }));
    }
    return wire;
}

function toolToWire(tool: ToolDefinition): JsonValue {
    if (tool.function !== undefined) {
        return {
            type: tool.type,
            function: {
                name: tool.function.name,
                description: tool.function.description,
                parameters: tool.function.parameters,
                ...(tool.strict === undefined ? {} : { strict: tool.strict }),
            },
        };
    }
    return { type: tool.type, ...(tool.provider_options ?? {}) };
}

function toolChoiceToWire(choice: ToolChoice): JsonValue {
    if (typeof choice === "string") {
        return choice === "any" ? "required" : choice;
    }
    if ("tools" in choice) {
        return choice.mode;
    }
    return choice;
}

export function toOpenAIChatRequest(request: LLMRequest): OpenAIChatRequest {
    if (request.model.trim() === "") {
        throw new LLMError("invalid_request", "model must not be empty");
    }

    const messages: JsonValue[] = [];
    if (request.system_prompt !== undefined) {
        messages.push({ role: "system", content: request.system_prompt });
    }
    messages.push(...request.messages.map(messageToWire));

    return {
        model: request.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(request.tools === undefined ? {} : { tools: request.tools.map(toolToWire) }),
        ...(request.max_tokens === undefined ? {} : { max_tokens: request.max_tokens }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.output_format === undefined ? {} : { response_format: request.output_format }),
        ...(request.tool_choice === undefined
            ? {}
            : { tool_choice: toolChoiceToWire(request.tool_choice) }),
        ...(request.parallel_tool_calls === undefined
            ? {}
            : { parallel_tool_calls: request.parallel_tool_calls }),
        ...(request.reasoning_effort === undefined
            ? {}
            : { reasoning_effort: request.reasoning_effort }),
        ...(request.verbosity === undefined ? {} : { verbosity: request.verbosity }),
        ...(request.top_p === undefined ? {} : { top_p: request.top_p }),
        ...(request.top_k === undefined ? {} : { top_k: request.top_k }),
        ...(request.presence_penalty === undefined
            ? {}
            : { presence_penalty: request.presence_penalty }),
        ...(request.frequency_penalty === undefined
            ? {}
            : { frequency_penalty: request.frequency_penalty }),
        ...(request.stop_sequences === undefined ? {} : { stop: request.stop_sequences }),
        ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
        ...(request.previous_response_id === undefined
            ? {}
            : { previous_response_id: request.previous_response_id }),
        ...(request.response_store === undefined ? {} : { store: request.response_store }),
        ...(request.service_tier === undefined ? {} : { service_tier: request.service_tier }),
        ...(request.prompt_cache_key === undefined
            ? {}
            : { prompt_cache_key: request.prompt_cache_key }),
        ...(request.provider_options ?? {}),
    };
}
