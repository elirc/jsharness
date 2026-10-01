# OpenAI-compatible streaming adapter

The OpenAI-compatible adapter uses native Node.js `fetch` and the shared
provider-neutral LLM contract. It currently provides constructors for OpenAI
and OpenRouter; other compatible services can reuse the same class.

## Three layers

| Layer | Input | Output | Owns |
| --- | --- | --- | --- |
| HTTP | URL, headers, JSON body | Response bytes or HTTP error | Authentication, status metadata, cancellation |
| SSE | Arbitrary byte chunks | Complete SSE data records | UTF-8 boundaries, CRLF, multi-line `data:` |
| Adapter | Chat Completion JSON chunks | Neutral stream events | Text, reasoning, tools, usage, finish reason |

Keeping these layers separate makes failures easier to locate. SSE tests do not
need an LLM response shape, and request-mapping tests do not need a network.

## Constructors

```ts
import { createOpenAIProvider, createOpenRouterProvider } from "@ctvodejs/llm";

const openai = createOpenAIProvider({ api_key: process.env.OPENAI_API_KEY ?? "" });
const openrouter = createOpenRouterProvider({
    api_key: process.env.OPENROUTER_API_KEY ?? "",
    site_url: "https://example.com",
    app_name: "my-agent",
});
```

API keys are passed through the `Authorization` header and are never included
in errors or CLI output. `ctvodejs provider-check openai` and
`ctvodejs provider-check openrouter` validate local configuration without
making an API request.

## Adding another compatible provider

Construct `OpenAICompatibleProvider` with a provider name, base URL, API key,
optional default headers, capability flags, and optional custom `fetch`.
Provider-specific request fields belong in `LLMRequest.provider_options` until
they become shared contract fields. Do not fork SSE parsing or stream assembly.

Every new constructor should test:

- the final endpoint URL;
- authentication and attribution headers;
- any capability differences;
- one recorded stream fixture if its delta fields differ;
- status/error metadata mapping.

Retry policy is intentionally outside the adapter. Errors carry `retryable`
classification and `Retry-After`; orchestration decides whether and when to
retry.
