# Provider-neutral LLM streaming contract

`@ctvodejs/llm` is the boundary between the agent runtime and vendor APIs. A
provider exposes an async iterable of normalized events; consumers never need
to understand vendor-specific server-sent events or SDK objects.

## Event sequence

| Event | Meaning | Ordering rule |
| --- | --- | --- |
| `text.delta` | Assistant output fragment | Before `done` |
| `reasoning.delta` | Reasoning fragment | Before `done` |
| `tool_call.started` | Declares call ID and optional name | Once per call ID |
| `tool_call.delta` | Appends raw argument text | After matching start |
| `usage` | Latest provider usage snapshot | Before `done` |
| `done` | Carries the provider's final response | Exactly once and last |

Tool argument fragments are concatenated without parsing. A provider may split
JSON between any two characters, and incomplete JSON is expected until the
stream finishes. The runtime validates event order, then exposes the complete
argument string to the tool boundary.

## Cancellation

Providers accept an `AbortSignal`. Cancellation is normalized to an `LLMError`
with kind `cancelled` and is not retryable. Vendor adapters must attach the
signal to their HTTP request and check it while decoding buffered events.

## Error taxonomy

| Kind | Retryable by default | Example |
| --- | --- | --- |
| `authentication` | No | Invalid API key |
| `rate_limit` | Adapter decides | HTTP 429 |
| `invalid_request` | No | Unsupported request field |
| `network` | Yes | Connection reset |
| `provider` | Adapter decides | HTTP 5xx or vendor error |
| `protocol` | No | Tool delta before start |
| `cancelled` | No | Aborted request |

## Adapter checklist

For each vendor adapter:

1. Convert neutral messages, tools, and generation settings to the vendor wire.
2. Convert vendor deltas into the six normalized events above.
3. Preserve call IDs and argument fragments exactly.
4. Map the vendor stop reason and usage into the neutral response.
5. Normalize errors with status, request ID, retry hints, and provider name.
6. Run the shared provider contract tests plus adapter-specific fixtures.

## Offline example

```ts
import { generate, ScriptedProvider, textMessage } from "@ctvodejs/llm";

const provider = new ScriptedProvider([
    { event: { type: "text.delta", delta: "hello" } },
    {
        event: {
            type: "done",
            response: { model: "demo", finish_reason: "stop", tool_references: [] },
        },
    },
]);

const response = await generate(provider, {
    model: "demo",
    messages: [textMessage("user", "Say hello")],
});
```
