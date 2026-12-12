---
title: LLM client
description: How the worker calls Groq, Gemini and Ollama in order, falls through on failure, and records every attempt.
sidebar_position: 8
---

`src/lib/llm_client.js` exports `completeWithFallback`, which the trade bot, trade proposal and rumor digest use. It tries each configured provider in order and moves to the next on a rate limit, quota exhaustion or any other request failure.

```mermaid
flowchart TD
    caller["trade bot, trade proposal,<br/>rumor digest"] --> fallback["completeWithFallback()"]
    fallback -->|"1st"| groq["Groq<br/>(fetch)"]
    groq -->|"rate limited or failed"| gemini["Gemini<br/>(fetch)"]
    gemini -->|"rate limited or failed"| ollama["Ollama<br/>(node:http/https)"]
    ollama --> interceptor["on-demand scaling proxy"]
    interceptor -.->|"scales 0 to 1"| pod["Ollama Deployment"]
```

## How is the chain set?

`LLM_PROVIDER_PRIORITY` is a comma-separated list of `provider:model`. The default is `groq:openai/gpt-oss-120b,gemini:gemini-3.1-flash-lite,ollama:llama3.1:8b`. An unknown provider is skipped with a warning.

| Provider | Key | Timeout | Request budget |
|---|---|---|---|
| Groq | `GROQ_API_KEY` | `LLM_REQUEST_TIMEOUT_MS`, default 15 s | 30 requests per minute |
| Gemini | `GEMINI_API_KEY` | `LLM_REQUEST_TIMEOUT_MS`, default 15 s | 15 requests per minute |
| Ollama | None | `OLLAMA_REQUEST_TIMEOUT_MS`, default 100 s | None |

Ollama is the last resort. The client sends it through an on-demand scaling proxy, with `OLLAMA_URL` as the target and `OLLAMA_HOST_HEADER` as the `Host` header the proxy routes on. It uses `node:http` because `fetch` drops that header. `OLLAMA_DIRECT_URL` is only for a passive readiness check.

## What gets recorded?

Every attempt, winner or not, writes a best-effort row to `llm_call_metrics`. A metrics failure never fails the call. Prompts and responses are stored as a hash and length unless `LLM_HISTORY_CAPTURE_CONTENT=true`. See [Telemetry](telemetry.md).

## Related

- [Configuration](configuration.md)
- [Async LLM requests](bots/async-llm-requests.md)
