import { z } from "zod";

import { counterSchema, i32Schema, jsonValueSchema, u32Schema } from "./shared.js";

export const commandExecutionStatusSchema = z.enum(["completed", "failed", "in_progress"]);
export const toolCallStatusSchema = z.enum(["completed", "failed", "in_progress"]);
export const toolOutcomeSchema = z.enum([
    "success",
    "error",
    "permission_rejected",
    "permission_cancelled",
    "followup",
    "hook_denied",
    "invalid_tool",
    "cancelled",
]);
export const patchApplyStatusSchema = z.enum(["completed", "failed"]);
export const patchChangeKindSchema = z.enum(["add", "delete", "update"]);
export const mcpToolCallStatusSchema = z.enum(["started", "completed", "failed"]);
export const harnessEventKindSchema = z.enum([
    "planning_started",
    "planning_completed",
    "continuation_started",
    "continuation_skipped",
    "blocked_handoff_written",
    "evaluation_started",
    "evaluation_passed",
    "evaluation_failed",
    "revision_started",
    "escalation_triggered",
    "escalation_bypassed",
    "verification_started",
    "verification_passed",
    "verification_failed",
    "error_recovered",
    "tool_retry_attempted",
    "tool_latency_recorded",
    "snapshot_created",
    "snapshot_restored",
]);

const itemIdSchema = z.object({ id: z.string() });

export const knownThreadItemSchema = z.discriminatedUnion("type", [
    itemIdSchema.extend({
        type: z.literal("agent_message"),
        text: z.string(),
    }),
    itemIdSchema.extend({
        type: z.literal("plan"),
        text: z.string(),
    }),
    itemIdSchema.extend({
        type: z.literal("reasoning"),
        text: z.string(),
        stage: z.string().optional(),
    }),
    itemIdSchema.extend({
        type: z.literal("command_execution"),
        command: z.string(),
        arguments: jsonValueSchema.optional(),
        aggregated_output: z.string().default(""),
        exit_code: i32Schema.optional(),
        status: commandExecutionStatusSchema,
    }),
    itemIdSchema.extend({
        type: z.literal("tool_invocation"),
        tool_name: z.string(),
        arguments: jsonValueSchema.optional(),
        tool_call_id: z.string().optional(),
        status: toolCallStatusSchema,
        outcome: toolOutcomeSchema.optional(),
    }),
    itemIdSchema.extend({
        type: z.literal("tool_output"),
        call_id: z.string(),
        tool_call_id: z.string().optional(),
        spool_path: z.string().optional(),
        output: z.string().default(""),
        exit_code: i32Schema.optional(),
        status: toolCallStatusSchema,
    }),
    itemIdSchema.extend({
        type: z.literal("file_change"),
        changes: z.array(
            z.object({
                path: z.string(),
                kind: patchChangeKindSchema,
            }),
        ),
        status: patchApplyStatusSchema,
    }),
    itemIdSchema.extend({
        type: z.literal("mcp_tool_call"),
        tool_name: z.string(),
        arguments: jsonValueSchema.optional(),
        result: z.string().optional(),
        status: mcpToolCallStatusSchema.optional(),
    }),
    itemIdSchema.extend({
        type: z.literal("web_search"),
        query: z.string(),
        provider: z.string().optional(),
        results: z.array(z.string()).optional(),
    }),
    itemIdSchema.extend({
        type: z.literal("harness"),
        event: harnessEventKindSchema,
        message: z.string().optional(),
        command: z.string().optional(),
        path: z.string().optional(),
        exit_code: i32Schema.optional(),
        attempt: u32Schema.optional(),
        error_category: z.string().optional(),
        duration_ms: counterSchema.optional(),
    }),
    itemIdSchema.extend({
        type: z.literal("error"),
        message: z.string(),
    }),
]);

export type KnownThreadItem = z.infer<typeof knownThreadItemSchema>;

export interface UnknownThreadItem {
    id: string;
    type: "unknown";
    original_type: string;
    payload: Record<string, unknown>;
}

const knownItemTypes: ReadonlySet<string> = new Set(
    knownThreadItemSchema.options.map((option) => option.shape.type.value),
);

const unknownThreadItemWireSchema = z
    .object({ id: z.string(), type: z.string() })
    .loose()
    .superRefine((item, context) => {
        if (knownItemTypes.has(item.type)) {
            context.addIssue({
                code: "custom",
                message: `Malformed known thread item: ${item.type}`,
            });
        }
    })
    .transform(
        ({ id, type, ...payload }): UnknownThreadItem => ({
            id,
            type: "unknown",
            original_type: type,
            payload,
        }),
    );

export const threadItemSchema = z.union([knownThreadItemSchema, unknownThreadItemWireSchema]);
export type ThreadItem = z.infer<typeof threadItemSchema>;

export function serializeThreadItem(item: ThreadItem): Record<string, unknown> {
    if (item.type !== "unknown") {
        return item;
    }

    return { id: item.id, ...item.payload, type: item.original_type };
}

export type ToolCallStatus = z.infer<typeof toolCallStatusSchema>;
export type ToolOutcome = z.infer<typeof toolOutcomeSchema>;
export type CommandExecutionStatus = z.infer<typeof commandExecutionStatusSchema>;
export type PatchApplyStatus = z.infer<typeof patchApplyStatusSchema>;
export type PatchChangeKind = z.infer<typeof patchChangeKindSchema>;
export type McpToolCallStatus = z.infer<typeof mcpToolCallStatusSchema>;
export type HarnessEventKind = z.infer<typeof harnessEventKindSchema>;

export function isTerminalToolOutcome(outcome: ToolOutcome): boolean {
    return outcome !== "followup";
}

export function toolOutcomeFromStatus(status: ToolCallStatus): ToolOutcome {
    if (status === "in_progress") {
        throw new Error("in_progress status passed to completion event");
    }

    return status === "completed" ? "success" : "error";
}
