---
title: Browser worker
description: What the browser worker does, where each bot is documented, and how to read these pages.
sidebar_position: 1
---

The browser worker turns decisions from the core pipeline into actions on ESPN. It consumes RabbitMQ queues and runs a few jobs the core job launcher starts. Start here to find the page you need.

```mermaid
flowchart LR
    core["core pipeline API"] -->|"queue messages"| mq[("RabbitMQ")]
    mq --> worker["worker Jobs\n(src/index.js)"]
    launcher["core job launcher"] -->|"k8s Jobs: node src/bots/*.js"| worker
    worker -->|"REST + Playwright"| espn["ESPN"]
    worker --> db[("Postgres\nexecution_log, activity_*")]
    worker --> redis[("Redis\ndraft feed")]
```

## Where do I look?

| I want to… | Read |
|---|---|
| Understand scaling, acks, retries, `DRY_RUN` and idempotency | [How bots run](how-bots-run.md) |
| Find which bot handles a queue or job | [Bots](bots/index.md) |
| Check the JSON a queue expects | [Message contracts](message-contracts.md) |
| Read or write logs, spans and `execution_log` rows | [Telemetry](telemetry.md) |
| Look up every environment variable | [Configuration](configuration.md) |
| Set up phone alerts | [Notifications](notifications.md) |
| Understand the Groq, Gemini and Ollama fallback | [LLM client](llm-client.md) |
| Run tests, lint and read the source layout | [Development](development.md) |
| Look up ESPN's undocumented endpoints, draft protocol, error codes and auth | [ESPN reverse-engineering](./espn/index.md) |
| Capture ESPN traffic safely | [Recon tools](espn/recon-tools.md) |

## Related

- The core pipeline publishes every queue message except the ones the worker publishes itself. See [Message contracts](message-contracts.md) for who sends what.
- Install and first-run steps are in the repository `README.md`.
