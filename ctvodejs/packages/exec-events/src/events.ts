import { z } from "zod";

import { serializeThreadItem, threadItemSchema } from "./items.js";
import { counterSchema, forwardCompatibleEnum, u32Schema } from "./shared.js";
import { tokenBreakdownSchema, usageSchema } from "./usage.js";

export const EVENT_SCHEMA_VERSION = "0.8.0";

export const completionSubtypeSchema = forwardCompatibleEnum([
    "success",
    "error_max_turns",
    "error_max_budget_usd",
    "error_during_execution",
    "cancelled",
    "unknown",
]);
export const compactionTriggerSchema = forwardCompatibleEnum([
    "manual",
    "auto",
    "recovery",
    "model_switch",
    "unknown",
]);
export const compactionModeSchema = forwardCompatibleEnum(["provider", "local", "unknown"]);
export const permissionDecisionSchema = z.enum(["allow", "deny", "cancelled", "followup"]);
export const interjectionSourceSchema = z.enum(["direct", "queue"]);
export const redirectKindSchema = z.enum(["interjection"]);

export type ThreadCompletionSubtype = z.infer<typeof completionSubtypeSchema>;
export type CompactionTrigger = z.infer<typeof compactionTriggerSchema>;
export type CompactionMode = z.infer<typeof compactionModeSchema>;
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>;
export type InterjectionSource = z.infer<typeof interjectionSourceSchema>;
export type RedirectKind = z.infer<typeof redirectKindSchema>;

export function isSuccessfulCompletion(subtype: ThreadCompletionSubtype): boolean {
    return subtype === "success";
}

export const knownThreadEventSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("thread.started"), thread_id: z.string() }),
    z.object({
        type: z.literal("thread.completed"),
        thread_id: z.string(),
        session_id: z.string(),
        subtype: completionSubtypeSchema,
        outcome_code: z.string(),
        result: z.string().optional(),
        stop_reason: z.string().optional(),
        usage: usageSchema,
        total_cost_usd: z.number().finite().optional(),
        num_turns: counterSchema,
    }),
    z.object({
        type: z.literal("thread.compact_boundary"),
        thread_id: z.string(),
        trigger: compactionTriggerSchema,
        mode: compactionModeSchema,
        original_message_count: counterSchema,
        compacted_message_count: counterSchema,
        history_artifact_path: z.string().optional(),
    }),
    z.object({ type: z.literal("turn.started"), token_breakdown: tokenBreakdownSchema.optional() }),
    z.object({ type: z.literal("turn.completed"), usage: usageSchema }),
    z.object({
        type: z.literal("turn.failed"),
        message: z.string(),
        usage: usageSchema.optional(),
    }),
    z.object({ type: z.literal("item.started"), item: threadItemSchema }),
    z.object({ type: z.literal("item.updated"), item: threadItemSchema }),
    z.object({ type: z.literal("item.completed"), item: threadItemSchema }),
    z.object({ type: z.literal("permission.requested"), tool_name: z.string() }),
    z.object({
        type: z.literal("permission.resolved"),
        tool_name: z.string(),
        decision: permissionDecisionSchema,
        wait_ms: counterSchema,
    }),
    z.object({
        type: z.literal("interjected"),
        source: interjectionSourceSchema,
        image_count: u32Schema,
        redirect_kind: redirectKindSchema,
    }),
    z.object({
        type: z.literal("plan.delta"),
        thread_id: z.string(),
        turn_id: z.string(),
        item_id: z.string(),
        delta: z.string(),
    }),
    z.object({ type: z.literal("error"), message: z.string() }),
]);

export type KnownThreadEvent = z.infer<typeof knownThreadEventSchema>;

export interface UnknownThreadEvent {
    type: "unknown";
    original_type: string;
    payload: Record<string, unknown>;
}

export type ThreadEvent = KnownThreadEvent | UnknownThreadEvent;
export type ThreadEventEmitter = (event: ThreadEvent) => void;

const eventEnvelopeSchema = z.object({ type: z.string() }).loose();
const knownEventTypes: ReadonlySet<string> = new Set(
    knownThreadEventSchema.options.map((option) => option.shape.type.value),
);

export function parseThreadEvent(input: unknown): ThreadEvent {
    const envelope = eventEnvelopeSchema.parse(input);
    if (knownEventTypes.has(envelope.type)) {
        return knownThreadEventSchema.parse(input);
    }

    const { type: originalType, ...payload } = envelope;
    return { type: "unknown", original_type: originalType, payload };
}

export function serializeThreadEvent(event: ThreadEvent): Record<string, unknown> {
    if (event.type === "unknown") {
        return { ...event.payload, type: event.original_type };
    }

    if (
        event.type === "item.started" ||
        event.type === "item.updated" ||
        event.type === "item.completed"
    ) {
        return { ...event, item: serializeThreadItem(event.item) };
    }

    return event;
}

export interface VersionedThreadEvent {
    schema_version: string;
    event: ThreadEvent;
}

const versionedEnvelopeSchema = z.object({
    schema_version: z.string(),
    event: z.unknown(),
});

export function wrapThreadEvent(event: ThreadEvent): VersionedThreadEvent {
    return { schema_version: EVENT_SCHEMA_VERSION, event };
}

export function parseVersionedThreadEvent(input: unknown): VersionedThreadEvent {
    const envelope = versionedEnvelopeSchema.parse(input);
    return { schema_version: envelope.schema_version, event: parseThreadEvent(envelope.event) };
}

export function serializeVersionedThreadEvent(
    versionedEvent: VersionedThreadEvent,
): Record<string, unknown> {
    return {
        schema_version: versionedEvent.schema_version,
        event: serializeThreadEvent(versionedEvent.event),
    };
}
