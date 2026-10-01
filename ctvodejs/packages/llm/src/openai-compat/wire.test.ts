import { describe, expect, it } from "vitest";

import { textMessage, type LLMRequest } from "../types.js";
import { toOpenAIChatRequest } from "./wire.js";

describe("toOpenAIChatRequest", () => {
    it("converts messages, prior calls, tools, and generation settings", () => {
        const request: LLMRequest = {
            model: "gpt-5.4",
            system_prompt: "Be concise.",
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Inspect this" },
                        { type: "image", data: "YWJj", mime_type: "image/png" },
                    ],
                },
                {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                        {
                            id: "call-1",
                            type: "function",
                            function: { name: "read_file", arguments: '{"path":"README.md"}' },
                        },
                    ],
                },
                { role: "tool", content: "contents", tool_call_id: "call-1" },
            ],
            tools: [
                {
                    type: "function",
                    strict: true,
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ],
            tool_choice: "any",
            parallel_tool_calls: false,
            max_tokens: 100,
            temperature: 0.2,
            stop_sequences: ["STOP"],
            provider_options: { seed: 7 },
        };

        expect(toOpenAIChatRequest(request)).toMatchObject({
            model: "gpt-5.4",
            stream: true,
            stream_options: { include_usage: true },
            messages: [
                { role: "system", content: "Be concise." },
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Inspect this" },
                        {
                            type: "image_url",
                            image_url: { url: "data:image/png;base64,YWJj" },
                        },
                    ],
                },
                {
                    role: "assistant",
                    tool_calls: [
                        {
                            id: "call-1",
                            type: "function",
                            function: { name: "read_file", arguments: '{"path":"README.md"}' },
                        },
                    ],
                },
                { role: "tool", content: "contents", tool_call_id: "call-1" },
            ],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: { type: "object", properties: {} },
                        strict: true,
                    },
                },
            ],
            tool_choice: "required",
            parallel_tool_calls: false,
            max_tokens: 100,
            temperature: 0.2,
            stop: ["STOP"],
            seed: 7,
        });
    });

    it("keeps the simplest text request small", () => {
        expect(
            toOpenAIChatRequest({
                model: "model",
                messages: [textMessage("user", "hello")],
            }),
        ).toEqual({
            model: "model",
            messages: [{ role: "user", content: "hello" }],
            stream: true,
            stream_options: { include_usage: true },
        });
    });
});
