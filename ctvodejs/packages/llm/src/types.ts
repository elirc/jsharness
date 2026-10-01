export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type MessageRole = "system" | "user" | "assistant" | "tool";
export type AssistantPhase = "commentary" | "final_answer";

export interface TextContentPart {
    type: "text";
    text: string;
}

export interface ImageContentPart {
    type: "image";
    data: string;
    mime_type: string;
}

export interface FileContentPart {
    type: "file" | "input_file";
    filename?: string;
    file_id?: string;
    file_data?: string;
    file_url?: string;
}

export type ContentPart = TextContentPart | ImageContentPart | FileContentPart;
export type MessageContent = string | ContentPart[];

export interface FunctionCall {
    namespace?: string;
    name: string;
    /** JSON encoded arguments. Kept as text because streaming may be partial. */
    arguments: string;
}

export interface ToolCall {
    id: string;
    type: string;
    function?: FunctionCall;
    text?: string;
    thought_signature?: string;
}

export interface Message {
    role: MessageRole;
    content: MessageContent;
    reasoning?: string;
    reasoning_details?: JsonValue[];
    tool_calls?: ToolCall[];
    tool_call_id?: string;
    phase?: AssistantPhase;
    origin_tool?: string;
    metadata?: Record<string, JsonValue>;
}

export interface FunctionDefinition {
    name: string;
    description: string;
    parameters: Record<string, JsonValue>;
}

export interface ToolNamespace {
    name: string;
    description: string;
}

export interface ToolDefinition {
    type: string;
    function?: FunctionDefinition;
    allowed_callers?: string[];
    input_examples?: JsonValue[];
    web_search?: JsonValue;
    hosted_tool_config?: JsonValue;
    strict?: boolean;
    defer_loading?: boolean;
    namespace?: ToolNamespace;
    provider_options?: Record<string, JsonValue>;
}

export type ToolChoice =
    | "auto"
    | "none"
    | "any"
    | { type: "function"; function: { name: string } }
    | { mode: "auto" | "required"; tools: string[] };

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type Verbosity = "low" | "medium" | "high";

export interface LLMRequest {
    messages: readonly Message[];
    model: string;
    system_prompt?: string;
    tools?: readonly ToolDefinition[];
    max_tokens?: number;
    temperature?: number;
    output_format?: JsonValue;
    tool_choice?: ToolChoice;
    parallel_tool_calls?: boolean;
    reasoning_effort?: ReasoningEffort;
    verbosity?: Verbosity;
    top_p?: number;
    top_k?: number;
    presence_penalty?: number;
    frequency_penalty?: number;
    stop_sequences?: string[];
    thinking_budget?: number;
    metadata?: Record<string, JsonValue>;
    previous_response_id?: string;
    response_store?: boolean;
    responses_include?: string[];
    service_tier?: string;
    prompt_cache_key?: string;
    provider_options?: Record<string, JsonValue>;
}

export interface Usage {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_prompt_tokens?: number;
    cache_creation_tokens?: number;
    cache_read_tokens?: number;
    iterations?: JsonValue[];
}

export type FinishReason =
    | "stop"
    | "length"
    | "tool_calls"
    | "content_filter"
    | "pause"
    | "refusal"
    | "error";

export interface LLMResponse {
    content?: string;
    tool_calls?: ToolCall[];
    model: string;
    usage?: Usage;
    finish_reason: FinishReason;
    finish_error?: string;
    reasoning?: string;
    reasoning_details?: string[];
    tool_references: string[];
    request_id?: string;
    organization_id?: string;
    compaction?: string;
}

export interface ProviderCapabilities {
    provider_name: string;
    model: string;
    streaming: boolean;
    reasoning: boolean;
    reasoning_effort: boolean;
    tools: boolean;
    parallel_tools: boolean;
    structured_output: boolean;
    context_caching: boolean;
    vision: boolean;
    context_size: number;
}

export function textMessage(role: MessageRole, content: string): Message {
    return { role, content };
}
