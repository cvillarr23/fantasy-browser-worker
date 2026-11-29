---
title: Trades
description: How ESPN proposes, accepts, declines, withdraws and counters trades on the transactions endpoint, how pending offers are read back, and what is still unverified.
sidebar_position: 4
---

Trades use the same `transactions/` endpoint and envelope as [lineup moves](transactions.md), with `TRADE_*` types. Most of this page comes **from the bundle**: no trade has been proposed, accepted or declined on the wire yet, so `espn_api.js` keeps those writes behind flags until a capture confirms them.

:::tip[The short version]
- A proposal is a `TRADE_PROPOSAL` with one `TRADE` item per player.
- Accept and decline are `TRADE_ACCEPT` and `TRADE_DECLINE` with `relatedTransactionId` set to the offer.
- **ESPN has no linked counter.** "Decline & Counter" declines the offer, then sends a new, unlinked proposal.
- A withdrawal is a related `TRADE_PROPOSAL` with `executionType: "CANCEL"`.
:::

```mermaid
stateDiagram-v2
    [*] --> Pending: TRADE_PROPOSAL
    Pending --> Accepted: TRADE_ACCEPT (relatedTransactionId)
    Pending --> Declined: TRADE_DECLINE (relatedTransactionId)
    Pending --> Withdrawn: TRADE_PROPOSAL + executionType CANCEL
    Pending --> Expired: expirationDate passes
    Declined --> [*]: a counter is a new, unlinked TRADE_PROPOSAL
    Accepted --> [*]
    Withdrawn --> [*]
    Expired --> [*]
```

## Sources

| Source | What it showed |
|---|---|
| Bundle build `35f16ade75be-1.504`, read 10-03 | `sendTrade` → `TransactionService.proposeTrade` → `saveTransaction`. The live page load ran under a write guard that blocked 0 and allowed 0 ESPN writes. |
| Bundle build `d77c8eabc3df-1.513`, read 10-09 | The trade review page, Decline & Counter, `acceptTrade`, `declineTrade`, `cancelTrade`. Fetched with plain unauthenticated GETs; no session ran. |
| Bundle build `d7e761657d6d-1.528`, read 11-29 | Rechecked the counter flow. No proposal path sets `relatedTransactionId`, and the review page's hand-off to the builder (below) carries no offer id. Plain unauthenticated GETs; no session ran. |
| Live reads, 10-03 | `mPendingTransactions` empty state and `mTransactions2` history. |

The minified function names change with every ESPN build.

## Proposing a trade

```json
{
  "isLeagueManager": false,
  "teamId": 8,
  "type": "TRADE_PROPOSAL",
  "memberId": "{SWID-WITH-BRACES}",
  "scoringPeriodId": 4,
  "executionType": "EXECUTE",
  "items": [
    { "playerId": 3117251, "type": "TRADE", "fromTeamId": 1, "toTeamId": 8 },
    { "playerId": -16019,  "type": "TRADE", "fromTeamId": 1, "toTeamId": 8 },
    { "playerId": 4429795, "type": "TRADE", "fromTeamId": 8, "toTeamId": 1 }
  ],
  "expirationDate": "2026-10-05T15:04:05.123Z",
  "comment": ""
}
```

| Field | Meaning |
|---|---|
| `teamId` | The **proposer**: you. |
| `items[].fromTeamId` / `toTeamId` | Direction comes from the player's current team. Their players go to you, yours go to them. |
| `scoringPeriodId` | `league.status.latestScoringPeriod` |
| `expirationDate` | Now plus 1 to 7 days, default **2**, as ISO-8601 UTC with milliseconds. Only proposals carry it. |
| `comment` | Note to the other manager. `""` when empty. |

Optional extra items:

| Item | Shape |
|---|---|
| Draft pick | `{overallPickNumber, type: "DRAFT_TRADE", fromTeamId, toTeamId}` |
| FAAB | `{acquisitionBudget, type: "ACQUISITION_BUDGET_TRADE", fromTeamId, toTeamId}` |
| Roster-fix drop | `{playerId, type: "DROP", fromTeamId}`, added when ESPN answers that a drop is required |

Confidence: **high** for the endpoint, headers and envelope, which share `submitLineup`'s live-verified code path. **Medium-high** for the item and expiration encoding, read from code only.

## Accepting, declining and withdrawing

| Action | `type` | `relatedTransactionId` | Other fields |
|---|---|---|---|
| Accept | `TRADE_ACCEPT` | The offer | `items` only for roster-fix `DROP`s |
| Decline | `TRADE_DECLINE` | The offer | `comment`. Optional "dealbreaker" items: `{playerId}` or `{overallPickNumber, type: "DRAFT_TRADE"}`. |
| Withdraw (proposer) | `TRADE_PROPOSAL` | The offer | `executionType: "CANCEL"` |
| Veto, uphold | `TRADE_VETO`, `TRADE_UPHOLD` | The offer | League actions. The worker never sends these. |

`buildTradeResponseBody` builds accept and decline only. `trade_response.js` won't send either until the action is listed in `VERIFIED_TRADE_RESPONSE_ACTIONS` and `PENDING_TRADE_SHAPE_VERIFIED` is `true`. Both are empty or `false` today.

## Countering: Decline & Counter

The review page `/football/tradereview?leagueId={id}&transactionId={offer}` has Accept, Decline and **Decline & Counter** (`button.action-buttons[data-trade-type="TRADE_AND_COUNTER"]`). Both decline buttons call the same handler.

```mermaid
sequenceDiagram
    participant U as Manager
    participant R as Review page
    participant E as transactions/
    participant B as Trade builder
    U->>R: Decline & Counter
    R->>E: TRADE_DECLINE (relatedTransactionId = offer)
    E-->>R: 2xx
    R->>B: open builder (teamId = proposer, step=1)
    U->>B: pick players, send
    B->>E: TRADE_PROPOSAL (no relatedTransactionId)
```

- The decline is `declineTrade`: a `TRADE_DECLINE` from your team with `relatedTransactionId` set to the offer. The review page's comment and "dealbreaker" picks go along when filled in; the worker leaves both empty.
- Only a successful decline moves on. The page then opens `/football/team/trade/?leagueId={id}&seasonId={season}&teamId={proposer}&fromTeamId={yours}&step=1`. That's the same builder a fresh proposal uses, and no offer id is passed to it.
- The counter is an ordinary proposal. The builder's `sendTrade` calls `proposeTrade` without a `relatedTransactionId`, and the `Transaction` model only serializes one on a proposal when it's given. Only `cancelTrade` gives one.
- The decline can't be undone. If the counter then fails, the original offer is already gone.

### How the worker counters

`trade_builder.js` does what the web client does. ESPN never links the two transactions, so the worker keeps the link in its own records:

1. It checks the countered offer is still pending to us, and rehearses the builder fill.
2. It claims the offer key in `execution_log`, then clicks Decline & Counter. The write guard lets through that one decline and nothing else.
3. Once ESPN accepts the decline, it stamps the claim with `decline_sent_at`. Then it fills and sends the counter like any other offer.
4. It finds the counter in the pending list by its items, time and comment, and records its ESPN id beside `related_transaction_id`.
5. The inbox refresh reads the original's `TRADE_DECLINE` together with that link, and marks the original **countered**. A decline without a link reads as **declined**.

A failure after the decline is never retried. The claim either stays `submitting` or is closed with a note that the offer is already declined. A counter claim still unconfirmed after 30 minutes counts as stuck. The refresh reads the original as **declined** (the decline did happen) and logs the `execution_log` row for a person to reconcile.

Known limits, until the capture settles them:
- A counter is confirmed from the pending list by its players, note and time, because ESPN gives it no link. If an unrelated proposal with the same players and note were sent after the claim, it could confirm a stuck counter by mistake.
- The bundle shows no confirmation or comment dialog after Decline & Counter, but the live page hasn't been seen. If one appears, no decline is sent. The run times out waiting for one and holds the claim as an unknown outcome for a person to check. `COUNTER_LINKAGE_VERIFIED` stays `false`, and the flow is never sent live, until a real Decline & Counter has been captured.

## How the client judges the response

| Response | Client branch | What the worker does |
|---|---|---|
| Status < 400 | Success. The body is the created transaction. | Records success |
| Status ≥ 400 | Error. The body has `details[]` of `{type, message, resolution?, metaData.teamid}`. | 401/403 → `SessionExpiredError`. Other 4xx except 429 → `PermanentError` with `status` and `details`. |
| 429 or 5xx | Error | Marked `outcomeUnknown`: the offer may have changed anyway. Reconcile before retrying. |
| Thrown request (timeout after 50 s) | Exception | Unknown outcome |

A `details[].type` of `TRAN_ROSTER_LIMIT_EXCEEDED_*`, `TRAN_ROSTER_POSITION_LIMIT_EXCEEDED*` or `TRAN_ROSTER_SLOT_LIMIT_EXCEEDED*` makes ESPN's builder ask for a roster-fix drop and resubmit. See [Error codes](error-codes.md).

## Reading offers back

| Read | What to look for |
|---|---|
| `mPendingTransactions` | `pendingTransactions[]` entries with `type` in `TRADE_PROPOSAL` or `TRADE_ACCEPT` where `teamId` or any item's team is yours. The key is absent when nothing is pending. |
| `mTransactions2` + TRADE_* filter | How an offer left the pending list (below). |

How the inbox reads an offer that disappeared from the pending list:

| History row | Read as |
|---|---|
| `TRADE_ACCEPT` naming the offer | Accepted |
| `TRADE_DECLINE` naming the offer | Declined, or countered if `execution_log` holds our counter for it (left as is while that counter is still being sent) |
| `TRADE_VETO` naming the offer | Vetoed |
| `TRADE_PROPOSAL` naming the offer, `executionType: "CANCEL"` | Withdrawn |
| Any other `TRADE_PROPOSAL` naming the offer | Countered |
| `status: "CANCELED"` on the offer itself | Withdrawn |

None of these rows has been seen live yet. The inbox records unexpected values in `parse_issues` instead of guessing: a status other than `PENDING`, a missing `expirationDate`, more than two teams, or an unknown item type.

## Clubhouse findings

A read-only probe on 10-03, under the write guard, found:
- The clubhouse loads `mPendingTransactions` as part of a larger view set, and makes no other trade call.
- The clubhouse page has no inline pending-trade section. Whether a real pending trade adds a card, banner or modal is unobserved.

## What's still to capture

Read-only first. With a real incoming offer, the manager clicks the buttons themselves in a headed session while traffic is recorded. The bot never clicks. Each run needs explicit approval.

1. Leave `trade_inbox.js --refresh` running. The first real offer is appended to `espn-pending-transactions.jsonl`. Turn it into a fixture with SWIDs redacted and set `PENDING_TRADE_SHAPE_VERIFIED` in the same change.
2. Read `mTransactions2` for earlier weeks with the TRADE_* filter to see real trade rows and how they link.
3. Record an Accept or Decline to confirm the response body, then list the action in `VERIFIED_TRADE_RESPONSE_ACTIONS`.
4. Record a Decline & Counter on a real offer the manager wants to counter. Confirm the decline body, that ESPN doesn't link the new proposal, the decline row in `mTransactions2`, and the counter's pending row. Add them as fixtures and set `COUNTER_LINKAGE_VERIFIED`, and verify `trade_decline_and_counter_button`, in the same change.

## Related

- [Recon tools](recon-tools.md) for `trade_recon.js` and the write guard
- [Trade builder](../bots/trade-builder.md), [Trade inbox](../bots/trade-inbox.md), [Trade response](../bots/trade-response.md)
