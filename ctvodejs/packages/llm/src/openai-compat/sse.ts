export interface ServerSentEvent {
    event?: string;
    data: string;
    id?: string;
    retry?: number;
}

interface PendingEvent {
    event?: string;
    dataLines: string[];
    id?: string;
    retry?: number;
}

function emptyEvent(): PendingEvent {
    return { dataLines: [] };
}

function dispatch(pending: PendingEvent): ServerSentEvent | undefined {
    if (pending.dataLines.length === 0) {
        return undefined;
    }
    return {
        event: pending.event,
        data: pending.dataLines.join("\n"),
        id: pending.id,
        retry: pending.retry,
    };
}

function applyLine(pending: PendingEvent, rawLine: string): void {
    const line = rawLine.startsWith("\uFEFF") ? rawLine.slice(1) : rawLine;
    if (line.startsWith(":")) {
        return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
        value = value.slice(1);
    }

    switch (field) {
        case "event":
            pending.event = value;
            break;
        case "data":
            pending.dataLines.push(value);
            break;
        case "id":
            if (!value.includes("\0")) pending.id = value;
            break;
        case "retry": {
            const retry = Number(value);
            if (/^\d+$/.test(value) && Number.isSafeInteger(retry)) pending.retry = retry;
            break;
        }
    }
}

/** Decode an SSE byte stream across arbitrary network chunk boundaries. */
export async function* decodeServerSentEvents(
    stream: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
): AsyncIterable<ServerSentEvent> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let pending = emptyEvent();
    const abortError = () => new DOMException("The operation was aborted", "AbortError");
    const abort = () => void reader.cancel(abortError());
    const isAborted = () => signal?.aborted === true;

    try {
        if (isAborted()) throw abortError();
        signal?.addEventListener("abort", abort, { once: true });
        while (true) {
            const { done, value } = await reader.read();
            if (isAborted()) throw abortError();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let newline = buffer.indexOf("\n");
            while (newline !== -1) {
                const line = buffer.slice(0, newline).replace(/\r$/, "");
                buffer = buffer.slice(newline + 1);
                if (line === "") {
                    const event = dispatch(pending);
                    if (event !== undefined) yield event;
                    pending = emptyEvent();
                } else {
                    applyLine(pending, line);
                }
                newline = buffer.indexOf("\n");
            }
        }

        buffer += decoder.decode();
        if (buffer !== "") {
            applyLine(pending, buffer.replace(/\r$/, ""));
        }
        const event = dispatch(pending);
        if (event !== undefined) yield event;
    } finally {
        signal?.removeEventListener("abort", abort);
        reader.releaseLock();
    }
}
