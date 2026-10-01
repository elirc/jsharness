#!/usr/bin/env node

import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "normal";
const delayed_responses = new Map();
let write_tail = Promise.resolve();

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function writeMessage(value) {
    const line = `${JSON.stringify(value)}\n`;
    write_tail = write_tail.then(async () => {
        if (mode !== "fragmented") {
            process.stdout.write(line);
            return;
        }
        const first = Math.max(1, Math.floor(line.length / 3));
        const second = Math.max(first + 1, Math.floor((line.length * 2) / 3));
        process.stdout.write(line.slice(0, first));
        await delay(2);
        process.stdout.write(line.slice(first, second));
        await delay(2);
        process.stdout.write(line.slice(second));
    });
}

function respond(id, result) {
    writeMessage({ jsonrpc: "2.0", id, result });
}

function handleRequest(message) {
    if (mode === "malformed") {
        process.stdout.write("not-json\n");
        return;
    }
    if (mode === "non-object") {
        process.stdout.write("42\n");
        return;
    }
    if (mode === "blank") {
        process.stdout.write("\n");
        return;
    }
    if (mode === "invalid-utf8") {
        process.stdout.write(Buffer.from([0xff, 0x0a]));
        return;
    }
    if (mode === "oversized") {
        process.stdout.write("x".repeat(4096));
        return;
    }
    if (mode === "early-exit") {
        process.exit(17);
    }
    if (mode === "server-request") {
        writeMessage({ jsonrpc: "2.0", id: "server-1", method: "roots/list", params: {} });
        return;
    }

    if (message.method === "initialize") {
        const initialize = () =>
            respond(message.id, {
                protocolVersion: "2025-11-25",
                capabilities: { tools: { listChanged: true } },
                serverInfo: { name: "ctvodejs-stdio-fixture", version: "1.0.0" },
            });
        if (mode === "slow-initialize") {
            setTimeout(initialize, 500);
        } else {
            initialize();
        }
        return;
    }
    if (message.method === "tools/list") {
        if (message.params?.cursor === "page-2") {
            respond(message.id, {
                tools: [
                    {
                        name: "environment",
                        description: "Report fixture-safe environment metadata.",
                        inputSchema: { type: "object", properties: {} },
                    },
                ],
            });
            return;
        }
        respond(message.id, {
            tools: [
                {
                    name: "echo",
                    description: "Echo a message after an optional delay.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            message: { type: "string" },
                            delay_ms: { type: "number" },
                        },
                        required: ["message"],
                    },
                },
            ],
            nextCursor: "page-2",
        });
        return;
    }
    if (message.method === "tools/call") {
        if (mode === "malformed-tool-result") {
            respond(message.id, { unexpected: true });
            return;
        }
        const name = message.params?.name;
        const argumentsValue = message.params?.arguments ?? {};
        if (name === "environment") {
            respond(message.id, {
                content: [{ type: "text", text: "environment inspected" }],
                structuredContent: {
                    explicit: process.env.CTVODE_EXPLICIT ?? null,
                    inherited: process.env.CTVODE_INHERITED ?? null,
                    secretPresent: process.env.CTVODE_SECRET !== undefined,
                },
            });
            return;
        }
        const finish = () => {
            delayed_responses.delete(message.id);
            respond(message.id, {
                content: [{ type: "text", text: String(argumentsValue.message ?? "") }],
                structuredContent: { requestId: message.id },
            });
        };
        const delayMs = Number(argumentsValue.delay_ms ?? 0);
        if (delayMs > 0) {
            delayed_responses.set(message.id, setTimeout(finish, delayMs));
        } else {
            finish();
        }
    }
}

if (mode === "stderr") {
    process.stderr.write(`fixture diagnostic ${"x".repeat(4096)}\n`);
}

if (mode === "ignore-eof") {
    setInterval(() => undefined, 1_000);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
lines.on("line", (line) => {
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        process.exitCode = 2;
        return;
    }
    if (message.method === "notifications/cancelled") {
        const timer = delayed_responses.get(message.params?.requestId);
        if (timer !== undefined) {
            clearTimeout(timer);
            delayed_responses.delete(message.params.requestId);
        }
        return;
    }
    if (message.method === "notifications/initialized") {
        writeMessage({
            jsonrpc: "2.0",
            method: "notifications/tools/list_changed",
            params: { source: "fixture" },
        });
        return;
    }
    if ("id" in message) handleRequest(message);
});
