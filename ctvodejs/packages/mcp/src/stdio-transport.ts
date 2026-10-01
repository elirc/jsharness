import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { lstat } from "node:fs/promises";

import { ensureWorkspaceContainedWithoutLinks } from "@ctvodejs/safety";

import {
    isRecord,
    type JsonObject,
    type JsonRpcId,
    type JsonRpcNotification,
    type JsonRpcRequest,
} from "./protocol.js";
import type { McpTransport, McpTransportOptions } from "./transport.js";

const default_max_stdout_line_bytes = 1024 * 1024;
const default_max_stderr_bytes = 64 * 1024;
const default_max_pending_requests = 64;
const default_notification_timeout_ms = 1_000;
const default_shutdown_timeout_ms = 1_000;

const hard_max_stdout_line_bytes = 16 * 1024 * 1024;
const hard_max_stderr_bytes = 1024 * 1024;
const hard_max_pending_requests = 1_024;
const hard_max_timeout_ms = 30_000;

export type StdioMcpTransportErrorKind =
    | "cancelled"
    | "closed"
    | "limit"
    | "policy"
    | "protocol"
    | "spawn"
    | "write";

export class StdioMcpTransportError extends Error {
    constructor(
        readonly kind: StdioMcpTransportErrorKind,
        message: string,
        options: { cause?: unknown } = {},
    ) {
        super(message, { cause: options.cause });
        this.name = "StdioMcpTransportError";
    }
}

export interface StdioMcpServerConfig {
    program: string;
    args?: readonly string[];
    cwd: string;
    env?: Readonly<Record<string, string>>;
    inherit_env?: readonly string[];
}

export type McpServerNotificationHandler = (
    notification: JsonRpcNotification,
    options: { signal: AbortSignal },
) => Promise<void> | void;

export interface StdioMcpTransportFactoryOptions {
    workspace_root: string;
    allowed_programs: readonly string[];
    environment?: NodeJS.ProcessEnv;
    max_stdout_line_bytes?: number;
    max_stderr_bytes?: number;
    max_pending_requests?: number;
    notification_timeout_ms?: number;
    shutdown_timeout_ms?: number;
    on_notification?: McpServerNotificationHandler;
}

export interface StdioDiagnosticSnapshot {
    bytes: number;
    text: string;
    truncated: boolean;
}

export type StdioMcpTransportState = "closed" | "closing" | "running" | "starting";

interface ResolvedTransportOptions {
    max_stdout_line_bytes: number;
    max_stderr_bytes: number;
    max_pending_requests: number;
    notification_timeout_ms: number;
    shutdown_timeout_ms: number;
    on_notification?: McpServerNotificationHandler;
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    on_abort?: () => void;
}

function validateBound(name: string, value: number, maximum: number): number {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
    return value;
}

function validateText(name: string, value: string): void {
    if (value.trim() === "" || value.includes("\0")) {
        throw new TypeError(`${name} must be a non-empty string without NUL bytes`);
    }
}

function validateEnvironmentName(name: string): void {
    if (name === "" || name.includes("=") || name.includes("\0")) {
        throw new TypeError("environment variable names must be non-empty and exclude '=' and NUL");
    }
}

function validateEnvironmentValue(value: string): void {
    if (value.includes("\0")) {
        throw new TypeError("environment variable values must exclude NUL bytes");
    }
}

function buildEnvironment(
    config: StdioMcpServerConfig,
    environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
    const childEnvironment: NodeJS.ProcessEnv = {};
    for (const name of config.inherit_env ?? []) {
        validateEnvironmentName(name);
        const value = environment[name];
        if (value !== undefined) childEnvironment[name] = value;
    }
    for (const [name, value] of Object.entries(config.env ?? {})) {
        validateEnvironmentName(name);
        validateEnvironmentValue(value);
        childEnvironment[name] = value;
    }
    return childEnvironment;
}

function resolvedOptions(options: StdioMcpTransportFactoryOptions): ResolvedTransportOptions {
    return {
        max_stdout_line_bytes: validateBound(
            "max_stdout_line_bytes",
            options.max_stdout_line_bytes ?? default_max_stdout_line_bytes,
            hard_max_stdout_line_bytes,
        ),
        max_stderr_bytes: validateBound(
            "max_stderr_bytes",
            options.max_stderr_bytes ?? default_max_stderr_bytes,
            hard_max_stderr_bytes,
        ),
        max_pending_requests: validateBound(
            "max_pending_requests",
            options.max_pending_requests ?? default_max_pending_requests,
            hard_max_pending_requests,
        ),
        notification_timeout_ms: validateBound(
            "notification_timeout_ms",
            options.notification_timeout_ms ?? default_notification_timeout_ms,
            hard_max_timeout_ms,
        ),
        shutdown_timeout_ms: validateBound(
            "shutdown_timeout_ms",
            options.shutdown_timeout_ms ?? default_shutdown_timeout_ms,
            hard_max_timeout_ms,
        ),
        on_notification: options.on_notification,
    };
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
                shell: false,
                stdio: "ignore",
                windowsHide: true,
            });
            killer.once("error", () => {
                child.kill();
                resolve();
            });
            killer.once("close", () => resolve());
        });
        return;
    }
    try {
        process.kill(-child.pid, "SIGTERM");
    } catch {
        child.kill("SIGTERM");
    }
    const forceKill = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
        try {
            process.kill(-child.pid, "SIGKILL");
        } catch {
            child.kill("SIGKILL");
        }
    }, 250);
    forceKill.unref();
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, milliseconds);
        timer.unref();
    });
}

export class StdioMcpTransport implements McpTransport {
    readonly #child: ChildProcessWithoutNullStreams;
    readonly #options: ResolvedTransportOptions;
    readonly #pending = new Map<JsonRpcId, PendingRequest>();
    readonly #retired_ids = new Set<JsonRpcId>();
    readonly #notification_controllers = new Set<AbortController>();
    #state: StdioMcpTransportState = "starting";
    #failure?: StdioMcpTransportError;
    #stdout_buffer = Buffer.alloc(0);
    #stderr_buffer = Buffer.alloc(0);
    #stderr_truncated = false;
    #write_tail: Promise<void> = Promise.resolve();
    #close_promise?: Promise<void>;
    readonly #exit_promise: Promise<void>;
    #resolve_exit!: () => void;

    private constructor(child: ChildProcessWithoutNullStreams, options: ResolvedTransportOptions) {
        this.#child = child;
        this.#options = options;
        this.#exit_promise = new Promise((resolve) => {
            this.#resolve_exit = resolve;
        });
        child.stdout.on("data", (chunk: Buffer) => this.#onStdout(chunk));
        child.stdout.once("end", () => {
            if (this.#stdout_buffer.byteLength > 0 && this.#state === "running") {
                this.#fail(
                    new StdioMcpTransportError(
                        "protocol",
                        "MCP stdio stdout ended with an incomplete JSON-RPC line",
                    ),
                );
            }
        });
        child.stdout.once("error", (error) => {
            this.#fail(
                new StdioMcpTransportError("protocol", "MCP stdio stdout failed", {
                    cause: error,
                }),
            );
        });
        child.stderr.on("data", (chunk: Buffer) => this.#onStderr(chunk));
        child.once("error", (error) => {
            this.#fail(
                new StdioMcpTransportError("spawn", "MCP stdio process failed", { cause: error }),
            );
            if (child.pid === undefined) this.#resolve_exit();
        });
        child.once("exit", (code, signal) => this.#onExit(code, signal));
        child.once("close", (code, signal) => this.#onClose(code, signal));
    }

    static async create(
        config: StdioMcpServerConfig,
        options: StdioMcpTransportFactoryOptions,
    ): Promise<StdioMcpTransport> {
        validateText("program", config.program);
        if (!options.allowed_programs.includes(config.program)) {
            throw new StdioMcpTransportError(
                "policy",
                `MCP stdio program is not allowlisted: ${JSON.stringify(config.program)}`,
            );
        }
        for (const argument of config.args ?? []) {
            if (typeof argument !== "string" || argument.includes("\0")) {
                throw new TypeError("MCP stdio arguments must be strings without NUL bytes");
            }
        }
        const canonicalCwd = await ensureWorkspaceContainedWithoutLinks(
            options.workspace_root,
            config.cwd,
        );
        if (!(await lstat(canonicalCwd)).isDirectory()) {
            throw new TypeError("MCP stdio working directory must be a directory");
        }
        const childEnvironment = buildEnvironment(config, options.environment ?? process.env);
        const transportOptions = resolvedOptions(options);
        const child = spawn(config.program, [...(config.args ?? [])], {
            cwd: canonicalCwd,
            detached: process.platform !== "win32",
            env: childEnvironment,
            shell: false,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        const started = new Promise<void>((resolve, reject) => {
            child.once("spawn", resolve);
            child.once("error", reject);
        });
        const transport = new StdioMcpTransport(child, transportOptions);
        try {
            await started;
            if (transport.#state !== "starting") {
                throw (
                    transport.#failure ?? new StdioMcpTransportError("closed", "MCP stdio closed")
                );
            }
            transport.#state = "running";
            return transport;
        } catch (error) {
            await transport.close().catch(() => undefined);
            if (error instanceof StdioMcpTransportError) throw error;
            throw new StdioMcpTransportError("spawn", "MCP stdio process could not start", {
                cause: error,
            });
        }
    }

    processId(): number | undefined {
        return this.#child.pid;
    }

    state(): StdioMcpTransportState {
        return this.#state;
    }

    stderrSnapshot(): StdioDiagnosticSnapshot {
        return {
            bytes: this.#stderr_buffer.byteLength,
            text: this.#stderr_buffer.toString("utf8"),
            truncated: this.#stderr_truncated,
        };
    }

    async request(message: JsonRpcRequest, options: McpTransportOptions = {}): Promise<unknown> {
        this.#requireRunning();
        if (options.signal?.aborted) {
            throw new StdioMcpTransportError("cancelled", "MCP stdio request was cancelled");
        }
        if (this.#pending.has(message.id) || this.#retired_ids.has(message.id)) {
            throw new StdioMcpTransportError(
                "protocol",
                `MCP stdio request ID is already active or retired: ${String(message.id)}`,
            );
        }
        if (this.#pending.size >= this.#options.max_pending_requests) {
            throw new StdioMcpTransportError(
                "limit",
                `MCP stdio pending requests exceed ${this.#options.max_pending_requests}`,
            );
        }
        let pending!: PendingRequest;
        const response = new Promise<unknown>((resolve, reject) => {
            pending = { resolve, reject, signal: options.signal };
        });
        // Cancellation can win while the serialized stdin write is still completing. Attach a
        // rejection observer now so that race never becomes a process-level unhandled rejection;
        // the returned request promise still carries the same error to its caller below.
        void response.catch(() => undefined);
        if (options.signal !== undefined) {
            pending.on_abort = () => {
                if (this.#pending.get(message.id) !== pending) return;
                this.#pending.delete(message.id);
                this.#retire(message.id);
                pending.reject(
                    new StdioMcpTransportError("cancelled", "MCP stdio request was cancelled"),
                );
                void this.#sendCancellation(message.id);
            };
            options.signal.addEventListener("abort", pending.on_abort, { once: true });
        }
        this.#pending.set(message.id, pending);
        try {
            await this.#send(message);
        } catch (error) {
            if (this.#pending.get(message.id) === pending) {
                this.#pending.delete(message.id);
                options.signal?.removeEventListener("abort", pending.on_abort as () => void);
                pending.reject(error instanceof Error ? error : new Error(String(error)));
            }
        }
        return await response;
    }

    async notify(message: JsonRpcNotification, options: McpTransportOptions = {}): Promise<void> {
        this.#requireRunning();
        if (options.signal?.aborted) {
            throw new StdioMcpTransportError("cancelled", "MCP stdio notification was cancelled");
        }
        await this.#send(message);
    }

    close(): Promise<void> {
        this.#close_promise ??= this.#closeInternal();
        return this.#close_promise;
    }

    async #closeInternal(): Promise<void> {
        if (this.#state === "running" || this.#state === "starting") {
            this.#state = "closing";
            this.#rejectPending(
                new StdioMcpTransportError("closed", "MCP stdio transport is closing"),
            );
            for (const controller of this.#notification_controllers) controller.abort();
            this.#child.stdin.end();
        }
        let exited = await Promise.race([
            this.#exit_promise.then(() => true),
            delay(this.#options.shutdown_timeout_ms).then(() => false),
        ]);
        if (!exited) {
            await terminateProcessTree(this.#child);
            exited = await Promise.race([
                this.#exit_promise.then(() => true),
                delay(this.#options.shutdown_timeout_ms).then(() => false),
            ]);
        }
        this.#state = "closed";
        if (!exited && this.#child.exitCode === null && this.#child.signalCode === null) {
            throw new StdioMcpTransportError(
                "closed",
                "MCP stdio process did not exit after termination",
            );
        }
    }

    #requireRunning(): void {
        if (this.#state !== "running") {
            throw (
                this.#failure ??
                new StdioMcpTransportError(
                    "closed",
                    `MCP stdio transport is not running: ${this.#state}`,
                )
            );
        }
    }

    #send(message: JsonRpcRequest | JsonRpcNotification): Promise<void> {
        this.#requireRunning();
        const write = this.#write_tail.then(async () => {
            this.#requireRunning();
            let encoded: string;
            try {
                encoded = `${JSON.stringify(message)}\n`;
            } catch (error) {
                throw new StdioMcpTransportError("protocol", "MCP message is not serializable", {
                    cause: error,
                });
            }
            await new Promise<void>((resolve, reject) => {
                this.#child.stdin.write(encoded, "utf8", (error) => {
                    if (error !== null && error !== undefined) {
                        reject(
                            new StdioMcpTransportError("write", "MCP stdio stdin write failed", {
                                cause: error,
                            }),
                        );
                    } else {
                        resolve();
                    }
                });
            });
        });
        this.#write_tail = write.catch((error) => {
            this.#fail(
                error instanceof StdioMcpTransportError
                    ? error
                    : new StdioMcpTransportError("write", "MCP stdio write failed", {
                          cause: error,
                      }),
            );
        });
        return write;
    }

    async #sendCancellation(request_id: JsonRpcId): Promise<void> {
        if (this.#state !== "running") return;
        await this.#send({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: request_id, reason: "Caller cancelled the request" },
        }).catch(() => undefined);
    }

    #retire(id: JsonRpcId): void {
        this.#retired_ids.add(id);
        const maximum = this.#options.max_pending_requests * 4;
        while (this.#retired_ids.size > maximum) {
            const oldest = this.#retired_ids.values().next().value;
            if (oldest === undefined) break;
            this.#retired_ids.delete(oldest);
        }
    }

    #onStdout(chunk: Buffer): void {
        if (this.#state === "closed") return;
        this.#stdout_buffer = Buffer.concat([this.#stdout_buffer, chunk]);
        while (true) {
            const newline = this.#stdout_buffer.indexOf(0x0a);
            if (newline < 0) break;
            let line = this.#stdout_buffer.subarray(0, newline);
            this.#stdout_buffer = this.#stdout_buffer.subarray(newline + 1);
            if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
            if (line.byteLength === 0) {
                this.#fail(
                    new StdioMcpTransportError("protocol", "MCP stdio emitted a blank line"),
                );
                return;
            }
            if (line.byteLength > this.#options.max_stdout_line_bytes) {
                this.#fail(
                    new StdioMcpTransportError(
                        "limit",
                        `MCP stdio line exceeds ${this.#options.max_stdout_line_bytes} bytes`,
                    ),
                );
                return;
            }
            try {
                const source = new TextDecoder("utf-8", { fatal: true }).decode(line);
                this.#routeMessage(JSON.parse(source) as unknown);
            } catch (error) {
                this.#fail(
                    error instanceof StdioMcpTransportError
                        ? error
                        : new StdioMcpTransportError(
                              "protocol",
                              "MCP stdio emitted invalid UTF-8 or JSON",
                              { cause: error },
                          ),
                );
                return;
            }
        }
        if (this.#stdout_buffer.byteLength > this.#options.max_stdout_line_bytes) {
            this.#fail(
                new StdioMcpTransportError(
                    "limit",
                    `MCP stdio line exceeds ${this.#options.max_stdout_line_bytes} bytes`,
                ),
            );
        }
    }

    #routeMessage(value: unknown): void {
        if (!isRecord(value) || value.jsonrpc !== "2.0") {
            throw new StdioMcpTransportError(
                "protocol",
                "MCP stdio message must be a JSON-RPC 2.0 object",
            );
        }
        if ("id" in value) {
            if (typeof value.id !== "string" && typeof value.id !== "number") {
                throw new StdioMcpTransportError("protocol", "MCP stdio response ID is invalid");
            }
            if (typeof value.method === "string") {
                throw new StdioMcpTransportError(
                    "protocol",
                    "Server-initiated MCP requests are not supported",
                );
            }
            if (this.#retired_ids.delete(value.id)) return;
            const pending = this.#pending.get(value.id);
            if (pending === undefined) {
                throw new StdioMcpTransportError(
                    "protocol",
                    `MCP stdio response has no pending request: ${String(value.id)}`,
                );
            }
            this.#pending.delete(value.id);
            pending.signal?.removeEventListener("abort", pending.on_abort as () => void);
            pending.resolve(value);
            return;
        }
        if (typeof value.method !== "string" || value.method.trim() === "") {
            throw new StdioMcpTransportError(
                "protocol",
                "MCP stdio notification must have a method",
            );
        }
        if (value.params !== undefined && !isRecord(value.params)) {
            throw new StdioMcpTransportError(
                "protocol",
                "MCP stdio notification params must be an object",
            );
        }
        this.#dispatchNotification({
            jsonrpc: "2.0",
            method: value.method,
            ...(value.params === undefined ? {} : { params: value.params as JsonObject }),
        });
    }

    #dispatchNotification(notification: JsonRpcNotification): void {
        if (this.#options.on_notification === undefined) return;
        if (this.#notification_controllers.size >= this.#options.max_pending_requests) {
            throw new StdioMcpTransportError(
                "limit",
                "MCP stdio server emitted too many concurrent notifications",
            );
        }
        const controller = new AbortController();
        this.#notification_controllers.add(controller);
        let timeout: NodeJS.Timeout | undefined;
        const timed_out = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
                controller.abort();
                reject(
                    new StdioMcpTransportError(
                        "limit",
                        `MCP notification handler exceeded ${this.#options.notification_timeout_ms}ms`,
                    ),
                );
            }, this.#options.notification_timeout_ms);
            timeout.unref();
        });
        const handled = Promise.resolve().then(async () =>
            this.#options.on_notification?.(structuredClone(notification), {
                signal: controller.signal,
            }),
        );
        void Promise.race([handled, timed_out])
            .catch((error) => {
                this.#fail(
                    error instanceof StdioMcpTransportError
                        ? error
                        : new StdioMcpTransportError(
                              "protocol",
                              "MCP notification handler failed",
                              { cause: error },
                          ),
                );
            })
            .finally(() => {
                if (timeout !== undefined) clearTimeout(timeout);
                this.#notification_controllers.delete(controller);
            });
    }

    #onStderr(chunk: Buffer): void {
        const remaining = Math.max(
            0,
            this.#options.max_stderr_bytes - this.#stderr_buffer.byteLength,
        );
        const accepted = chunk.subarray(0, remaining);
        if (accepted.byteLength > 0) {
            this.#stderr_buffer = Buffer.concat([this.#stderr_buffer, accepted]);
        }
        if (accepted.byteLength < chunk.byteLength) this.#stderr_truncated = true;
    }

    #onExit(code: number | null, signal: NodeJS.Signals | null): void {
        if (this.#state === "closing" || this.#failure !== undefined) return;
        this.#failure = new StdioMcpTransportError(
            "closed",
            `MCP stdio process exited (code=${String(code)}, signal=${String(signal)})`,
        );
        this.#state = "closed";
        this.#rejectPending(this.#failure);
        for (const controller of this.#notification_controllers) controller.abort();
    }

    #onClose(code: number | null, signal: NodeJS.Signals | null): void {
        const wasClosing = this.#state === "closing";
        this.#state = "closed";
        if (!wasClosing && this.#failure === undefined) {
            this.#failure = new StdioMcpTransportError(
                "closed",
                `MCP stdio process exited (code=${String(code)}, signal=${String(signal)})`,
            );
        }
        this.#rejectPending(
            this.#failure ?? new StdioMcpTransportError("closed", "MCP stdio transport closed"),
        );
        for (const controller of this.#notification_controllers) controller.abort();
        this.#resolve_exit();
    }

    #rejectPending(error: StdioMcpTransportError): void {
        for (const [id, pending] of this.#pending) {
            this.#pending.delete(id);
            pending.signal?.removeEventListener("abort", pending.on_abort as () => void);
            pending.reject(error);
        }
    }

    #fail(error: StdioMcpTransportError): void {
        if (this.#failure !== undefined || this.#state === "closed") return;
        this.#failure = error;
        this.#state = "closed";
        this.#rejectPending(error);
        for (const controller of this.#notification_controllers) controller.abort();
        this.#child.stdin.destroy();
        void terminateProcessTree(this.#child);
    }
}

export async function createStdioMcpTransport(
    config: StdioMcpServerConfig,
    options: StdioMcpTransportFactoryOptions,
): Promise<StdioMcpTransport> {
    return await StdioMcpTransport.create(config, options);
}
