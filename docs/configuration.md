---
title: Configuration
description: Every environment variable the worker and its bots read, with defaults and the page that uses each one.
sidebar_position: 6
---

The worker reads its settings from the process environment. It doesn't load a `.env` file. Use this page to look up a variable, its default and what it changes.

## Which settings do I need?

| Goal | Set |
|---|---|
| Consume queues | `AMQP_URL`, the database variables, and the ESPN identity and cookies |
| Run any bot without writes | `DRY_RUN=true` |
| Score trades | `CORE_PIPELINE_URL` and `TRIGGER_API_KEY` |
| Get phone alerts | `NTFY_URL`, `NTFY_TOKEN`, `WEB_UI_BASE_URL` |
| Use the LLM chain | `GROQ_API_KEY`, `GEMINI_API_KEY` and optionally `OLLAMA_URL` |

## Connections

| Variable | Default | Purpose |
|---|---|---|
| `AMQP_URL` | An in-cluster RabbitMQ address | RabbitMQ connection URL. It is masked in logs. |
| `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | None | Postgres connection for `execution_log`, `run_log`, activity and trade inbox tables. |
| `REDIS_HOST`, `REDIS_PORT` | An in-cluster Redis address, `6379` | Draft feed, draft commands and notification de-duplication. |
| `CORE_PIPELINE_URL` | An in-cluster core API address | Core API base URL for trade context and scoring. |
| `TRIGGER_API_KEY` | None | Sent to core as `X-API-Key`. |

## ESPN identity and session

| Variable | Default | Purpose |
|---|---|---|
| `ESPN_LEAGUE_ID` (`<league-id>`) | None | Your league. Every bot that acts on a league needs it. |
| `ESPN_TEAM_ID` (`<team-id>`) | None | Your team. |
| `CURRENT_YEAR` | `2026` in most bots | The season. |
| `ESPN_S2`, `SWID` | None | ESPN session cookies. See [Session and auth](espn/session-and-auth.md). |
| `ESPN_SESSION_STATE_FILE` | None | Path to a saved Playwright session state. |
| `OPENBAO_ESPN_SECRET_PATH` | `secret/fantasy/espn` | Where a local run reads the cookies in `<secret-store>` when `ESPN_S2` and `SWID` are unset. |
| `OPENBAO_ESPN_SESSION_STATE_PATH` | `secret/fantasy/espn-session-state` | Where the saved session is read and written in `<secret-store>`. |
| `OPENBAO_K8S_ROLE` | `fantasy-browser-worker` | Kubernetes-auth role the remote login Job uses. |
| `FORCE_MANUAL_LOGIN` | Unset | Set to `1` to make a recon tool ask for a fresh login. |
| `LOGIN_WAIT_TIMEOUT_MS`, `LOGIN_POLL_INTERVAL_MS` | 30 min, 5 s | Remote login wait and poll interval. |
| `CDP_DEBUG_PORT` | Unset | Exposes Chromium DevTools on this port. |

## Write safety

| Variable | Default | Purpose |
|---|---|---|
| `DRY_RUN` | Per bot | Only `false`, `0` and `no` allow writes. When unset, the lineup bot writes and the waiver, draft and trade bots stay in dry run. See [How bots run](how-bots-run.md). |
| `TRADE_DRY_RUN` | Falls back to `DRY_RUN` | The same switch for the trade builder alone. |
| `TRADE_SUBMIT_ENABLED` | Off | `1`, `true` or `yes` lets the [trade builder](bots/trade-builder.md) send an approved offer. |
| `TRADE_RESPONSE_ENABLED` | Off | `1`, `true` or `yes` lets [trade response](bots/trade-response.md) answer an offer. |
| `TRADE_INBOX_SHADOW_ACCEPT_MIN_SCORE`, `TRADE_INBOX_SHADOW_DECLINE_MAX_SCORE` | Unset | Thresholds for the [trade inbox](bots/trade-inbox.md) shadow policy. |

## Worker process

| Variable | Default | Purpose |
|---|---|---|
| `IDLE_EXIT_SECONDS` | Unset | Exit with code 0 after this many seconds with no message. Unset or `0` runs forever. |
| `LOG_LEVEL` | `info` | Pino log level. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Unset | OpenTelemetry collector. See [Telemetry](telemetry.md). |
| `OTEL_SERVICE_NAME` | `fantasy-browser-worker` | Service name on spans. |
| `RUN_ID`, `RUN_PARENT_ID`, `RUN_ATTEMPT` | Unset | Set by the job launcher so the bot adopts its `run_log` row. |
| `POD_NAME`, `HOSTNAME` | `unknown` | Names the draft socket owner. |
| `DEBUG_CAPTURE` | On | `0`, `false` or `no` turns off debug snapshots. |
| `DEBUG_OUTPUT_DIR` | `recon-output/` | Where snapshots and captures are written. |

## Trades

| Variable | Default | Purpose |
|---|---|---|
| `TRADE_SCORE_TIMEOUT_MS` | 30 s (20 s in the inbox) | Timeout for `POST /v1/trade/score`. |
| `TRADE_CONTEXT_TIMEOUT_MS` | 30 s | Timeout for `GET /v1/trade/context`. |
| `TRADE_EVALUATE_TIMEOUT_MS` | 10 s | Timeout for the evaluation call. |
| `TRADE_RECON_TO_TEAM_ID` | None | The other team `trade_recon.js` opens a trade with. |

## Draft

| Variable | Default | Purpose |
|---|---|---|
| `DRAFT_ROOM_URL` | Unset | Join this draft room directly. |
| `DRAFT_MODE` | Unset | `mock` runs against a practice draft. |
| `DRAFT_HEALTH_INTERVAL_MS` | 10 000 | Heartbeat cadence. |
| `DRAFT_PICK_SILENCE_WARN_MS` | 180 000 | Silence before a warning. |
| `DRAFT_STALL_TERMINAL_CYCLES` | 3 | Reconnect cycles with no picks before an error. |
| `DRAFT_DOM_POLL_INTERVAL_MS` | 5 000 | DOM observer poll. |
| `DRAFT_COMMAND_POLL_INTERVAL_MS` | 1 000 | Poll for delegated picks. |
| `DRAFT_COMMAND_CONFIRM_TIMEOUT_MS` | 5 000 | Wait for ESPN to confirm a delegated pick. |

## LLM and notifications

| Variable | Default | Purpose |
|---|---|---|
| `GROQ_API_KEY`, `GEMINI_API_KEY` | None | Provider keys. See [LLM client](llm-client.md). |
| `LLM_PROVIDER_PRIORITY` | `groq`, then `gemini`, then `ollama` | Comma-separated `provider:model` list. |
| `LLM_REQUEST_TIMEOUT_MS` | 15 s | Per-request timeout for Groq and Gemini. |
| `OLLAMA_URL`, `OLLAMA_HOST_HEADER`, `OLLAMA_DIRECT_URL` | In-cluster addresses | Ollama request target, `Host` header and direct readiness URL. |
| `OLLAMA_REQUEST_TIMEOUT_MS` | 100 s | Per-request timeout for Ollama. |
| `LLM_HISTORY_CAPTURE_CONTENT` | Off | `true` stores prompts and responses instead of a hash and length. |
| `RUMOR_DIGEST_CHUNK_SIZE`, `RUMOR_DIGEST_TOKEN_BUDGET`, `RUMOR_DIGEST_CHUNK_DELAY_MS` | 20, 6 000, 60 s | See [Rumor digest](bots/rumor-digest.md). |
| `NTFY_URL`, `NTFY_TOKEN`, `NTFY_TOPIC` | None, None, `fantasy` | See [Notifications](notifications.md). |
| `WEB_UI_BASE_URL` | None | Base for links in notifications, such as `https://fantasy.<your-domain>`. |

## Related

- [How bots run](how-bots-run.md)
- [Notifications](notifications.md)
- [LLM client](llm-client.md)
