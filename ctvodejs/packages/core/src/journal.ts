import type { ThreadEvent } from "@ctvodejs/exec-events";

export interface EventJournal {
    append(event: ThreadEvent): Promise<void>;
    flush(options?: { durable?: boolean }): Promise<void>;
    manifest(): { event_count: number; turn_count: number };
}

export type AgentEventObserver = (event: ThreadEvent) => void | Promise<void>;
export type ObserverErrorHandler = (error: unknown, event: ThreadEvent) => void;

export class MemoryEventJournal implements EventJournal {
    readonly events: ThreadEvent[] = [];
    flush_count = 0;

    async append(event: ThreadEvent): Promise<void> {
        this.events.push(structuredClone(event));
    }

    async flush(): Promise<void> {
        this.flush_count += 1;
    }

    manifest(): { event_count: number; turn_count: number } {
        return {
            event_count: this.events.length,
            turn_count: this.events.filter(
                (event) => event.type === "turn.completed" || event.type === "turn.failed",
            ).length,
        };
    }
}
