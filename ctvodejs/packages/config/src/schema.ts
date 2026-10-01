import { z } from "zod";

const safeCounterSchema = z.number().int().nonnegative().safe();
const positiveCounterSchema = safeCounterSchema.refine((value) => value > 0, {
    message: "must be greater than zero",
});
const boundedTextSchema = z
    .string()
    .min(1)
    .max(32_768)
    .refine((value) => !value.includes("\0"), { message: "must not contain NUL bytes" });
const environmentNameSchema = z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a portable environment variable name");
const environmentValueSchema = z
    .string()
    .max(1_048_576)
    .refine((value) => !value.includes("\0"), { message: "must not contain NUL bytes" });
const httpHeaderNameSchema = z
    .string()
    .min(1)
    .max(256)
    .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u, "must be an HTTP field name");
const httpHeaderValueSchema = z
    .string()
    .max(32_768)
    .refine((value) => !/[\r\n\0]/u.test(value), {
        message: "must not contain CR, LF, or NUL bytes",
    });
const mcpEndpointSchema = boundedTextSchema.max(8_192).refine(
    (value) => {
        try {
            const protocol = new URL(value).protocol;
            return protocol === "https:" || protocol === "http:";
        } catch {
            return false;
        }
    },
    { message: "must be an absolute HTTP(S) URL" },
);

export const harnessConfigSchema = z
    .object({
        max_tool_calls_per_turn: safeCounterSchema,
        max_tool_wall_clock_secs: safeCounterSchema,
        max_tool_retries: safeCounterSchema.max(4_294_967_295),
        max_parallel_tool_calls: safeCounterSchema,
        auto_compaction_enabled: z.boolean(),
        compact_on_model_switch: z.boolean(),
        max_budget_usd: z.number().finite().nonnegative().optional(),
        budget_warning_threshold: z.number().min(0).max(1),
        context_reset_mode: z.enum(["off", "on_stall", "on_compaction"]),
        context_reset_stall_threshold: positiveCounterSchema.max(4_294_967_295),
        event_log_path: z.string().optional(),
        max_revision_rounds: safeCounterSchema,
    })
    .loose();

export const fullAutoConfigSchema = z
    .object({
        enabled: z.boolean(),
        max_turns: positiveCounterSchema,
        allowed_tools: z.array(z.string()),
        require_profile_ack: z.boolean(),
        profile_path: z.string().optional(),
        verify_mutations: z.boolean(),
    })
    .loose();

export const dynamicContextConfigSchema = z
    .object({
        enabled: z.boolean(),
        tool_output_threshold: safeCounterSchema.min(1_024),
        sync_terminals: z.boolean(),
        persist_history: z.boolean(),
        retained_user_messages: positiveCounterSchema,
        sync_mcp_tools: z.boolean(),
        sync_skills: z.boolean(),
        spool_max_age_secs: safeCounterSchema,
        max_spooled_files: positiveCounterSchema,
    })
    .loose();

const mcpProviderCommonShape = {
    name: boundedTextSchema.max(128),
    enabled: z.boolean().default(true),
    max_concurrent_requests: positiveCounterSchema.max(1_024).default(64),
    startup_timeout_ms: positiveCounterSchema.max(30_000).optional(),
};

export const mcpStdioProviderConfigSchema = z
    .object({
        ...mcpProviderCommonShape,
        transport: z.literal("stdio").default("stdio"),
        command: boundedTextSchema,
        args: z
            .array(
                z
                    .string()
                    .max(32_768)
                    .refine((value) => !value.includes("\0")),
            )
            .max(256)
            .default([]),
        working_directory: boundedTextSchema.optional(),
        env: z.record(environmentNameSchema, environmentValueSchema).default({}),
        inherit_env: z.array(environmentNameSchema).max(256).default([]),
    })
    .loose()
    .superRefine((provider, context) => {
        for (const field of [
            "endpoint",
            "api_key_env",
            "protocol_version",
            "http_headers",
            "env_http_headers",
            "allow_loopback_http",
        ]) {
            if (field in provider) {
                context.addIssue({
                    code: "custom",
                    message: "is not valid for stdio transport",
                    path: [field],
                });
            }
        }
    });

export const mcpHttpProviderConfigSchema = z
    .object({
        ...mcpProviderCommonShape,
        transport: z.literal("http"),
        endpoint: mcpEndpointSchema,
        api_key_env: environmentNameSchema.optional(),
        protocol_version: z.literal("2025-11-25").default("2025-11-25"),
        http_headers: z
            .record(httpHeaderNameSchema, httpHeaderValueSchema)
            .refine((headers) => Object.keys(headers).length <= 256, {
                message: "must contain at most 256 headers",
            })
            .default({}),
        env_http_headers: z
            .record(httpHeaderNameSchema, environmentNameSchema)
            .refine((headers) => Object.keys(headers).length <= 256, {
                message: "must contain at most 256 headers",
            })
            .default({}),
        allow_loopback_http: z.boolean().default(false),
    })
    .loose()
    .superRefine((provider, context) => {
        for (const field of ["command", "args", "working_directory", "env", "inherit_env"]) {
            if (field in provider) {
                context.addIssue({
                    code: "custom",
                    message: "is not valid for HTTP transport",
                    path: [field],
                });
            }
        }
        let protocol: string | undefined;
        try {
            protocol = new URL(provider.endpoint).protocol;
        } catch {
            return;
        }
        if (protocol === "http:" && !provider.allow_loopback_http) {
            context.addIssue({
                code: "custom",
                message: "must be true for a plain HTTP endpoint",
                path: ["allow_loopback_http"],
            });
        }
    });

export const mcpProviderConfigSchema = z.union([
    mcpHttpProviderConfigSchema,
    mcpStdioProviderConfigSchema,
]);

export const mcpClientConfigSchema = z
    .object({
        enabled: z.boolean(),
        providers: z.array(mcpProviderConfigSchema).max(64),
        requirements: z
            .object({
                allowed_stdio_commands: z.array(boundedTextSchema).max(64),
            })
            .loose(),
        max_concurrent_connections: positiveCounterSchema.max(32),
        request_timeout_seconds: positiveCounterSchema.max(300),
        startup_timeout_seconds: positiveCounterSchema.max(30).optional(),
    })
    .loose()
    .superRefine((config, context) => {
        const names = new Set<string>();
        for (const [provider_index, provider] of config.providers.entries()) {
            if (names.has(provider.name)) {
                context.addIssue({
                    code: "custom",
                    message: `duplicate MCP provider name: ${provider.name}`,
                    path: ["providers", provider_index, "name"],
                });
            }
            names.add(provider.name);
        }
    });

export const vtcodeConfigSchema = z
    .object({
        agent: z
            .object({
                provider: z.string(),
                default_model: z.string(),
                harness: harnessConfigSchema,
            })
            .loose(),
        automation: z
            .object({
                full_auto: fullAutoConfigSchema,
            })
            .loose(),
        context: z
            .object({
                dynamic: dynamicContextConfigSchema,
            })
            .loose(),
        mcp: mcpClientConfigSchema,
    })
    .loose();

export type HarnessConfig = z.infer<typeof harnessConfigSchema>;
export type FullAutoConfig = z.infer<typeof fullAutoConfigSchema>;
export type DynamicContextConfig = z.infer<typeof dynamicContextConfigSchema>;
export type McpStdioProviderConfig = z.infer<typeof mcpStdioProviderConfigSchema>;
export type McpHttpProviderConfig = z.infer<typeof mcpHttpProviderConfigSchema>;
export type McpProviderConfig = z.infer<typeof mcpProviderConfigSchema>;
export type McpClientConfig = z.infer<typeof mcpClientConfigSchema>;
export type VTCodeConfig = z.infer<typeof vtcodeConfigSchema>;

export const DEFAULT_CONFIG: VTCodeConfig = {
    agent: {
        provider: "openrouter",
        default_model: "openrouter/auto",
        harness: {
            max_tool_calls_per_turn: 0,
            max_tool_wall_clock_secs: 600,
            max_tool_retries: 2,
            max_parallel_tool_calls: 4,
            auto_compaction_enabled: true,
            compact_on_model_switch: true,
            budget_warning_threshold: 0.75,
            context_reset_mode: "off",
            context_reset_stall_threshold: 2,
            max_revision_rounds: 2,
        },
    },
    automation: {
        full_auto: {
            enabled: false,
            max_turns: 100,
            allowed_tools: ["exec_command", "write_stdin", "apply_patch", "code_search"],
            require_profile_ack: true,
            verify_mutations: false,
        },
    },
    context: {
        dynamic: {
            enabled: true,
            tool_output_threshold: 8_192,
            sync_terminals: true,
            persist_history: true,
            retained_user_messages: 4,
            sync_mcp_tools: true,
            sync_skills: true,
            spool_max_age_secs: 3_600,
            max_spooled_files: 100,
        },
    },
    mcp: {
        enabled: false,
        providers: [],
        requirements: {
            allowed_stdio_commands: [],
        },
        max_concurrent_connections: 4,
        request_timeout_seconds: 30,
    },
};
