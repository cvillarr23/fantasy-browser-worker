---
title: Trade inbox
description: How trade_inbox.js lists, scores and ranks offers other managers send you, and what each CLI mode does.
sidebar_position: 10
---

The trade inbox reads every pending offer sent to your team, scores each with core's deterministic scorer, and stores one ranked row per offer. It never writes to ESPN and uses no LLM.

```mermaid
flowchart LR
    cron["trade-inbox launcher job\nevery 2 h, 08:00-22:00 Chicago"] --> refresh["--refresh"]
    refresh --> espn["ESPN: pending offers\n+ trade history (GET)"]
    refresh --> score["core: POST /v1/trade/score\n(max 10 per refresh)"]
    refresh --> db[("execution_log\n1 row per transaction id")]
    db --> ui["web UI / --list"]
    ui -->|"counter"| neg["trade_negotiations"]
    ui -->|"accept / decline"| resp["trade_responses"]
```

## What starts it?

The `trade-inbox` [launcher job](/overview/job-launcher) runs `node src/bots/trade_inbox.js --refresh` every two hours from 08:00 to 22:00 America/Chicago. It has an 11-minute deadline and one attempt, so no retries.

## What are the CLI modes?

| Command | Effect |
|---|---|
| `--check` | Read and score, print the ranked inbox, write nothing. |
| `--refresh` | The same, persisted. This is the scheduled job. |
| `--list [--all]` | Print the ranked inbox from the database. |
| `--triage <id> <new\|seen\|snoozed\|dismissed> <you> [snooze-until ISO]` | Set your triage state. |
| `--counter-payload <id>` | Print a `trade_negotiations` payload for a counter. |
| `--thread <id>` | Print the negotiation an offer or counter belongs to. |

## How are offers ranked?

Offers with a numeric `final_score` come first, highest first. Every other offer follows, soonest expiry first. Ties go to the earlier expiry.

| Reason for no score | Meaning |
|---|---|
| `unavailable` | Core couldn't score it, for example when it has no matchup weeks. |
| `unscorable` | One-sided, or involves more than two teams. |
| `stale_ownership` | A player moved since the offer was made. |

When core is down, the last score for the same offer is kept, marked stale and retried on the next refresh. Incomplete horizons, unmapped players, draft-pick or FAAB items and roster-limit overages are flagged but not re-ranked.

## What score evidence is stored?

Each entry's `counter_offer.evaluation` is nullable, advisory evidence. It holds the version `incoming-trade-evaluation-v1`, `evaluated_at`, `scored_fingerprint`, the exact score `request` and the complete `score` response. It keeps lineup gains, schedule adjustments, horizon coverage and the reasons weeks went unscored. Any `trade-score-vN` response is accepted, and the request omits `horizon` so the scorer's default applies.

- **Size.** Evidence adds at most 65,536 bytes of serialized JSON per entry. Oversized, unknown-version or invalid evidence is stored as `null`.
- **Freshness.** The evaluation time equals the score's `scored_at`, and its fingerprint must match the current offer. A changed fingerprint clears evidence at once, including when the refresh defers scoring.
- **Failures.** A transient scoring failure keeps evidence only alongside a retained numeric score for the same offer, marked stale. Ownership conflicts, rejected requests and locally unscorable offers clear it.
- **Triage and settlement** keep evidence, and retired entries keep it for history.

## How does an offer's status change?

Each refresh keeps triage and decisions, and rescores only new or changed offers, a new week, or a failed score.

| Status | Set when |
|---|---|
| `accepted`, `accepted_pending_processing`, `declined`, `countered`, `vetoed`, `withdrawn` | The offer left ESPN's pending list and the trade history says why. |
| `expired` | It left the list and its expiration has passed. |
| `closed_unknown` | Two unexplained misses in a row. |

A failed ESPN read changes nothing. `countered` comes from ESPN's evidence. ESPN may link a pending offer to the original. Otherwise the history has a `TRADE_DECLINE` of the original and `execution_log` holds our counter to it, which is how ESPN's Decline & Counter and the trade builder's counter both end an offer. ESPN's counter names nothing, so the refresh links our counter to the original from `execution_log`. While that counter is still being sent, the original is left as it is.

## What is a negotiation thread?

A thread is a chain of their offers and our counters that share the first offer's `thread_root_id`. `--thread` reports the state from the latest turn.

| State | Meaning |
|---|---|
| `awaiting_us` | Their offer is open. |
| `awaiting_them` | Our counter is pending. |
| `agreed`, `rejected`, `expired` | The thread ended that way. |
| `abandoned` | Withdrawn or closed unexplained. |

Nothing queues a counter on its own. A person decides each turn.

## What does the shadow policy do?

`TRADE_INBOX_SHADOW_ACCEPT_MIN_SCORE` and `TRADE_INBOX_SHADOW_DECLINE_MAX_SCORE` (both unset by default) record what a score threshold would do with each offer. Nothing acts on it. It abstains for stale scores, unmapped players, non-player items and roster overages.

## How does core learn how our own offers ended?

`--refresh` also reports the outcome of offers we sent. It lists the offers core still shows as `submitted`, finds each one's ESPN transaction id (recorded when the offer was submitted), and skips any offer ESPN still lists as pending. Core keeps a resolved offer listed as `submitted` but sets its `resolution` field, and offers with that field are skipped, so each outcome is reported once. For the rest it reads the trade history through the same classification the table above uses, then calls core's `POST /v1/trade/offers/{offer_key}/resolution` with `X-API-Key` (`TRIGGER_API_KEY`).

| History shows | Reported as |
|---|---|
| An executed accept | `accepted` |
| A decline | `declined` |
| A veto | `vetoed` |
| A cancel of our own offer | `withdrawn` |
| A passed expiration, when the expiration was known | `expired` |

Anything else is not reported: an accept still processing, a counter, an unexplained disappearance, or an offer submitted before its transaction id was recorded. Core then releases those players after `OUTGOING_COMMIT_HOURS`. A repeated report answers `duplicate: true` and counts as success. A `409` (a different outcome already on record) is logged and not retried. Any other failure is retried on the next refresh. Without `TRIGGER_API_KEY` nothing is reported. ESPN ids stay ESPN ids throughout; core's own player ids are never substituted. `--check` reports nothing.

## What does a refresh emit?

For each offer seen for the first time, `--refresh` publishes a `trade.offer_received` event to core's `job_events` exchange once every new offer is stored. The subject is `trade_offer:<transaction id>`, and the payload carries the league id, transaction id, proposing team and expiration. A launcher job can subscribe to it through the catalog's `on_event`. `--check` emits nothing.

Publishing is best-effort: a broker failure is logged and the refresh still succeeds. If the process stops between storing an offer and publishing, that offer's event is not sent again, so a subscribed job should keep its schedule.

## What can go wrong?

| Failure | Result |
|---|---|
| Pending-offer read fails | It throws before anything is written. Offers are retired only after a successful pending read and a successful history read. |
| Core is unavailable | Scores are kept, marked stale and retried. Outcome reports are retried on the next refresh. |
| Broker unavailable | Events are skipped with a warning, after one ten-second attempt. |
| Outside the regular season | Returns `off_season` and writes nothing. |

## Related

- [Trade response](trade-response.md)
- [Trade evaluation and negotiation](trade-evaluation-and-negotiation.md)
