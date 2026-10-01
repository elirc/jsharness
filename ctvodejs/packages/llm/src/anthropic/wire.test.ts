import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { LLMRequest } from "../types.js";
import { toAnthropicMessagesRequest } from "./wire.js";

const expectedRequest = JSON.parse(
    readFileSync(new URL("../../fixtures/anthropic-request.json", import.meta.url), "utf8"),
);

describe("boundary 1: neutral request to Anthropic wire request", () => {
    it("converts system, content, function calls, error results, tools, and tool choice", () => {
        const request: LLMRequest = {
            model: "claude-sonnet-4-6",
            max_tokens: 512,
            system_prompt: "Be precise.",
            messages: [
                { role: "system", content: "Use repository evidence." },
                {
                    role: "user",
                    content: [
                        { type: "text", text: "inspect the file" },
                        { type: "image", mime_type: "image/png", data: "aW1hZ2U=" },
                    ],
                },
                {
                    role: "assistant",
                    content: "I'll inspect it.",
                    tool_calls: [
                        {
                            id: "toolu_1",
                            type: "function",
                            function: {
                                name: "read_file",
                                arguments: '{"path":"README.md"}',
                            },
                        },
                    ],
                },
                {
                    role: "tool",
                    tool_call_id: "toolu_1",
                    content: "not found",
                    metadata: { is_error: true },
                },
            ],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: {
                            type: "object",
                            properties: { path: { type: "string" } },
                            required: ["path"],
                        },
                    },
                },
            ],
            temperature: 0.5,
            tool_choice: { type: "function", function: { name: "read_file" } },
            parallel_tool_calls: false,
        };

        expect(toAnthropicMessagesRequest(request)).toEqual(expectedRequest);
    });

    it("merges adjacent tool results into one Anthropic user turn", () => {
        const wire = toAnthropicMessagesRequest({
            model: "claude-sonnet-4-6",
            messages: [
                { role: "user", content: "go" },
                {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                        {
                            id: "one",
                            type: "function",
                            function: { name: "first", arguments: "{}" },
                        },
                        {
                            id: "two",
                            type: "function",
                            function: { name: "second", arguments: "{}" },
                        },
                    ],
                },
                { role: "tool", content: "one", tool_call_id: "one" },
                { role: "tool", content: "two", tool_call_id: "two" },
            ],
        });

        expect(wire.messages).toHaveLength(3);
        expect(wire.messages[2]).toMatchObject({
            role: "user",
            content: [
                { type: "tool_result", tool_use_id: "one" },
                { type: "tool_result", tool_use_id: "two" },
            ],
        });
    });

    it("round-trips signed thinking kept in the neutral assistant history", () => {
        const wire = toAnthropicMessagesRequest({
            model: "claude-sonnet-4-6",
            messages: [
                { role: "user", content: "think" },
                {
                    role: "assistant",
                    content: "answer",
                    reasoning_details: [
                        JSON.stringify({
                            type: "thinking",
                            thinking: "private plan",
                            signature: "signed",
                        }),
                    ],
                },
            ],
        });

        expect(wire.messages[1]).toMatchObject({
            role: "assistant",
            content: [
                {
                    type: "thinking",
                    thinking: "private plan",
                    signature: "signed",
                },
                { type: "text", text: "answer" },
            ],
        });
    });

    it.each([
        [{ role: "tool", content: "missing id" }, "tool_call_id"],
        [
            {
                role: "assistant",
                content: "",
                tool_calls: [
                    {
                        id: "bad",
                        type: "function",
                        function: { name: "bad", arguments: "not-json" },
                    },
                ],
            },
            "invalid JSON",
        ],
    ] as const)("rejects invalid neutral messages before I/O", (message, expected) => {
        expect(() =>
            toAnthropicMessagesRequest({
                model: "claude-sonnet-4-6",
                messages: [message as LLMRequest["messages"][number]],
            }),
        ).toThrow(expected);
    });
});
