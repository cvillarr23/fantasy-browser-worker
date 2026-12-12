---
title: Notifications
description: Which events send a phone push through ntfy, where each push opens, and how repeats are suppressed.
sidebar_position: 7
---

The worker pushes short alerts to an [ntfy](https://ntfy.sh) server, and you read them in the ntfy app. Each push has one button that opens the matching page of the web UI, where you approve anything that needs it. Pushes never call back into core.

## What sends a push?

| Event | Sent from | Opens |
|---|---|---|
| A bot run failed | Every instrumented bot | `/activity/runs/<run id>` |
| The ESPN session expired (urgent) | `check_espn_session` failing | `/settings` |
| A staged trade or counter-offer needs approval | `submitTradeOffer` | `/trades?offer=<offer key>` |
| A new incoming trade offer | `trade_inbox.js --refresh` | `/inbox?offer=<ESPN transaction id>` |

Links start from `WEB_UI_BASE_URL`, for example `https://fantasy.<your-domain>`.

## How do I turn it on?

| Variable | Purpose |
|---|---|
| `NTFY_URL` | The ntfy server root, such as `https://ntfy.<your-domain>`. With it or `NTFY_TOKEN` unset, nothing is sent. |
| `NTFY_TOKEN` | An access token with write access to the topic. |
| `NTFY_TOPIC` | The topic. Defaults to `fantasy`. |
| `WEB_UI_BASE_URL` | The base for the buttons' links. |

## How are repeats suppressed?

Sending is best-effort and never fails a bot. Redis keys `notify:<key>` suppress repeats:

- The same bot failing with the same error, for 1 hour.
- The same offer, for 24 hours.

If Redis is unreachable, the push is sent anyway. With `DRY_RUN=true`, titles start with `[dry run]`. Trade pushes follow `TRADE_DRY_RUN` instead.

## Related

- [Configuration](configuration.md)
- [Trade builder](bots/trade-builder.md), [Trade inbox](bots/trade-inbox.md)
