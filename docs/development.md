---
title: Development
description: The source layout, how to run tests and lint, the helper scripts and how the container image is published.
sidebar_position: 9
---

Use this page to find your way around the source and run the checks CI runs.

## What is in the repository?

| Path | Holds |
|---|---|
| `src/index.js` | Queue consumer. Routes each message to a bot. |
| `src/queue/` | RabbitMQ connection, consumer and events. |
| `src/bots/` | One file per bot, plus the ESPN API client (`espn_api.js`), auth and recon tools. |
| `src/lib/` | Shared code: LLM client, notifications, trade scoring and the trade inbox. |
| `src/db/` | Postgres writers for `execution_log`, `run_log`, activity and the inbox. |
| `src/selectors/` | ESPN DOM selectors and the lineup slot map. |
| `src/telemetry/` | Logging, OpenTelemetry and run instrumentation. |
| `tests/` | Jest tests, mirroring `src/`. |
| `scripts/` | Image, VNC and draft-watching helpers. |
| `k8s/` | Example Job manifests: the remote login Job and manual test Jobs for the lineup, draft sync, rumor digest and trade bots. They are not synced by any GitOps tool. |
| `dev/plans/` | Working plans. Not part of the docs. |

## How do I run the checks?

```bash
npm test          # Jest
npm run lint      # ESLint over src/ and tests/
npm run format    # Prettier over src/
bash scripts/test-check-publish-head.sh
```

CI runs lint, the tests and the publish-head test on every push and pull request.

## How is the image published?

A push to `main` builds the `Dockerfile` and publishes `ghcr.io/cvillarr23/fantasy-browser-worker:latest` and `ghcr.io/cvillarr23/fantasy-browser-worker:<commit sha>`. `scripts/check-publish-head.sh` skips the push when a newer commit has landed, so an older build never overwrites a newer one. The workflow summary records the pushed digest; pin `@sha256:<digest>` for repeatable installs.

## What do the scripts do?

| Script | Purpose |
|---|---|
| `scripts/start-vnc.sh` | Starts Xvfb, x11vnc and noVNC for the remote login Job. |
| `scripts/watch_draft_picks.js` | Prints the draft feed from Redis. |
| `scripts/draft-watch.js` | A read-only watcher that connects to the draft room WebSocket and alerts you on your turn. |
| `scripts/openbao-connect.sh` | Port-forwards `<secret-store>` and signs a local `bao` CLI in, so a local run can read the ESPN cookies. |
| `scripts/build-and-import.sh`, `scripts/remote-build-and-import.sh` | Build the image on `<node>` and import it into its container runtime for local testing. |
| `scripts/practice-draft-test.js`, `scripts/test-draft-pick.js`, `scripts/test-llm-client.js` | Manual checks for a practice draft, a draft pick and the LLM client. |

## Related

- [Configuration](configuration.md)
- [How bots run](how-bots-run.md)
