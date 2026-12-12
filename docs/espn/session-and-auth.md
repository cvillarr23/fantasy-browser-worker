---
title: Session and auth
description: How the worker authenticates to ESPN with cookies or a saved login, how a human refreshes that login remotely over VNC, how the session registry shares the draft-room socket, and what happens when cookies expire.
sidebar_position: 8
---

ESPN auth has two surfaces, and only one of them needs a real login. This page explains which bots need which, where credentials come from, and what to do when they expire.

:::tip[The short version]
- `espn_s2` + `SWID` cookies are enough for REST reads, writes and the draft WebSocket.
- A **rendered** ESPN page also needs a Disney identity session, which only a real interactive login creates.
- Scripting the login form doesn't work: invisible reCAPTCHA Enterprise blocks it. A human logs in, over VNC if remote, and the full session is saved.
- An expired session raises `SessionExpiredError`, which retries after 30 s. The weekly health check catches it early.
:::

## Two auth surfaces

```mermaid
flowchart LR
    subgraph cookie["Cookie auth"]
        c["espn_s2 + SWID"]
    end
    subgraph full["Full login"]
        s["storageState:\ncookies + localStorage\n(Disney SDK session)"]
    end
    c --> rest["REST reads + writes"]
    c --> ws["draft WebSocket"]
    s --> rest
    s --> ws
    s --> ui["rendered pages:\ndraft room DOM, lobby,\ntrade builder"]
    c -.->|"'Log in Required'"| ui
```

| Surface | Needs | Used by |
|---|---|---|
| REST API and draft WebSocket | `espn_s2` and `SWID` cookies | Lineup, waiver sniper, draft clicker's socket path, trade reads and writes |
| Rendered pages | A real interactive login (Disney/MyDisney identity SDK, a JWT from `espn.connections.edge.bamgrid.com`) | Draft room DOM fallback, practice-draft lobby, DOM observer, trade builder |

A Playwright page with valid cookies showed ESPN's "Log in Required" overlay, while REST and the socket kept working with the same cookies. The overlay is client-side React, so it never appears in HTTP logs.

## Where credentials come from

| Credential | Primary source | Fallback |
|---|---|---|
| `espn_s2`, `SWID` | `ESPN_S2` and `SWID` environment variables, normally filled from `<secret-store>/fantasy/espn` | The secret store, read through its CLI at the path in `OPENBAO_ESPN_SECRET_PATH` (fields `espn_s2` and `swid`) |
| Saved full session | A file at `ESPN_SESSION_STATE_FILE` | The secret store, at the path in `OPENBAO_ESPN_SESSION_STATE_PATH` (field `state`) |
| Recon login | `.espn-storage-state.json` in the repo root, gitignored | None |

The secret-store fallbacks shell out to an already-authenticated `bao` CLI and never log in themselves. Only the remote login Job writes to the store. Use the fallbacks for local runs; a deployed worker gets its cookies as environment variables.

## Opening a session

`auth.js` has two entry points. Bots that render a page try the saved session first.

```mermaid
flowchart TD
    start["bot needs a browser"] --> stored["createSessionFromStoredState()"]
    stored --> has{"saved state?"}
    has -->|no| cookie["createAuthenticatedSession()"]
    has -->|yes| exp{"espn_s2 expired\nor missing?"}
    exp -->|yes| cookie
    exp -->|no| probe{"mTeam read\n401/403?"}
    probe -->|yes| cookie
    probe -->|"no (or network error)"| use["use saved session"]
    cookie --> creds{"cookies in env\nor secret store?"}
    creds -->|yes| inject["inject espn_s2 + SWID"]
    creds -->|no| fail["throw: cookies missing"]
```

| Function | What it does |
|---|---|
| `createSessionFromStoredState` | Loads the saved `storageState`. Returns `null`, not an error, when there's none, its `espn_s2` has expired, or a 5 s `mTeam` probe gets 401 or 403. A network error or 5xx keeps the saved session. The probe is skipped without `ESPN_LEAGUE_ID` and `CURRENT_YEAR`. |
| `createAuthenticatedSession` | Injects `espn_s2` (httpOnly) and `SWID` on `.espn.com`. Fails before launching Chromium if no cookies are found. |

Callers use `(await createSessionFromStoredState()) ?? (await createAuthenticatedSession())`. Both launch Chromium with `--disable-blink-features=AutomationControlled`, a 1280×720 viewport and a user agent picked from a small pool of desktop Chrome strings. Set `CDP_DEBUG_PORT` to expose DevTools for watching a bot live.

## Refreshing the login remotely

The login form can't be scripted. A human logs in through a real browser instead, and the worker saves the full session. To do that from a phone, run the remote login Job.

```mermaid
sequenceDiagram
    participant H as Human (phone)
    participant V as noVNC :6080
    participant J as remote-login Job
    participant E as ESPN
    participant B as <secret-store>
    J->>J: start-vnc.sh: Xvfb + x11vnc + websockify
    J->>E: headed Chromium opens espn.com/login
    H->>V: connect, drive the login by hand
    V->>E: real X11 input
    J->>J: poll cookie jar for espn_s2 + SWID
    J->>E: open roster page, wait for roster table
    J->>B: log in (Kubernetes auth), write state
    J->>E: open mock draft lobby, stay open
```

:::info[Prerequisites]
- `kubectl` access to `<cluster>`.
- A secret-store Kubernetes-auth role that lets the Job's ServiceAccount write the session-state path. Without it, the login works but the state isn't saved and the Job exits non-zero.
- `ESPN_LEAGUE_ID` and `ESPN_TEAM_ID` set in `k8s/remote-login-job.yaml`, and the store's address in `BAO_ADDR`.
:::

1. Start the Job:
   ```bash
   kubectl delete job remote-login --ignore-not-found -n <namespace>
   kubectl apply -f k8s/remote-login-job.yaml
   kubectl logs -f job/remote-login -n <namespace>
   ```
2. Forward the noVNC port: `kubectl port-forward job/remote-login 6080:6080 -n <namespace>`.
3. Open `http://localhost:6080/vnc.html`, click Connect and log in to ESPN by hand.
4. **Verify:** the log says `Saved full session state to <secret-store>`. The browser then moves to the mock draft lobby and stays usable until `activeDeadlineSeconds` (2 h) ends or you delete the Job.

VNC has no password by default. Keep the port reachable only through `kubectl port-forward` or a private network, or set `VNC_PASSWORD`.

| Variable | Default | Purpose |
|---|---|---|
| `LOGIN_WAIT_TIMEOUT_MS` | 30 min | How long to wait for a login |
| `LOGIN_POLL_INTERVAL_MS` | 5 s | Cookie-jar poll interval |
| `OPENBAO_ESPN_SESSION_STATE_PATH` | `<secret-store>/fantasy/espn-session-state` | Path the state is written to in the secret store |
| `OPENBAO_K8S_ROLE` | `fantasy-browser-worker` | Secret-store Kubernetes-auth role |

:::warning[Don't automate the login]
Filling the Disney OneID form correctly still fails: submit silently does nothing because invisible reCAPTCHA Enterprise holds the callback. Repeated automated attempts risk the account being flagged.

The remote login uses real VNC on purpose. x11vnc injects input at the X server, which looks like a real mouse and keyboard to Chromium. CDP-dispatched input (`page.mouse`, `page.keyboard`) is still programmatic and falls in the category reCAPTCHA already blocked. Don't replace VNC with a CDP relay.
:::

For local recon, `draft_recon.js` saves the same kind of state to `.espn-storage-state.json` after you log in by hand. Set `FORCE_MANUAL_LOGIN=1` to force a fresh login. See [Recon tools](recon-tools.md#how-recon-logs-in).

## The session registry

The draft room allows one connection per league, team and member, and a new JOIN evicts the old one. Draft sync holds the socket for the whole draft, so the draft clicker must not open its own. `session_registry.js` lets the clicker hand its pick to the socket owner instead.

```mermaid
sequenceDiagram
    participant C as draft_clicker.js
    participant R as Redis
    participant S as draft_sync.js (owner)
    participant E as ESPN socket
    S->>R: heartbeat draft:{leagueId}:health<br/>owner_pod, owner_session_id, lease_expires_at
    C->>R: decideOwnership()
    R-->>C: delegate (lease live)
    C->>R: SUBSCRIBE draft_commands:{leagueId}:results
    C->>R: XADD draft_commands:{leagueId} {command_id, submit_pick}
    S->>R: XREAD (non-blocking poll)
    S->>E: SELECT <playerId>
    E-->>S: SELECTED …
    S->>R: PUBLISH result {command_id, …}
    R-->>C: result
```

| Piece | Key or channel | Notes |
|---|---|---|
| Ownership lease | `owner_pod`, `owner_session_id`, `lease_expires_at` inside `draft:{leagueId}:health` | The lease is a few heartbeats long, much shorter than the key's 1 h TTL, so a crashed owner stops looking live within seconds. |
| Command stream | `draft_commands:{leagueId}` | `XADD` with a JSON `payload`. The owner polls it with a non-blocking `XREAD` so its other timers keep running. |
| Results | `draft_commands:{leagueId}:results` (pub/sub) | The requester subscribes **before** it publishes, then waits for its `command_id`. |
| Rejections | `draft_pick_rejected:{leagueId}` (pub/sub) | Published when ESPN refuses a pick, so core can react within the same clock. |

`decideOwnership()` returns `delegate` when a live lease exists and `become_owner` otherwise. A Redis error or unparseable lease falls back to `become_owner`, so a broken registry doesn't wedge the clicker. If delegation fails, the clicker opens a direct session.

## Session health checks

`session_health.js` checks each surface before a bot depends on it.

| Check | Surface | Runs in |
|---|---|---|
| `assertCookieSessionValid` | An authenticated `mTeam` REST read. No navigation. | Draft clicker before submitting. Draft sync at start and every 15 s REST reconcile. |
| `assertRenderedSessionValid` | Opens the roster page and waits for the roster table | The weekly `espn-session-healthcheck` launcher job. Draft sync at start when `DRAFT_MODE=mock`. |

The [Session health check](../bots/session-health.md) page covers the job's schedule.

## When cookies expire

| Symptom | Raised as | What happens |
|---|---|---|
| HTTP 401 or 403 from REST or a write | `SessionExpiredError` | The message is requeued after 30 s, not dropped. It succeeds once credentials are refreshed. |
| Redirect to `/login`, or no roster table | `SessionExpiredError` | Same |
| HTTP 404 for the league | `PermanentError` | Not an auth problem. The league or room is gone. |
| Saved session expired or rejected | `null` from `createSessionFromStoredState` | Falls back to cookie injection. Rendered pages then show "Log in Required". |
| No cookies in env or the secret store | Plain `Error` before launch | Fix the secret. |

To fix an expired session:

1. **Cookies:** copy `espn_s2` and `SWID` from a logged-in browser and store them in `<secret-store>/fantasy/espn` as fields `espn_s2` and `swid`, and let your deployment sync them into `ESPN_S2` and `SWID`. Never commit the values.
2. **Saved session** (needed for rendered pages): run the [remote login Job](#refreshing-the-login-remotely).
3. **Verify:** start an `espn-session-healthcheck` run from the Jobs page or with `python -m src.cli jobs run espn-session-healthcheck`, or wait for the next weekly run, and check the run ends `success`.

The cookie pair and the saved session are refreshed separately. Refresh both before a draft.

## Related

- [Session health check](../bots/session-health.md)
- [Draft room](draft-room.md#the-room-is-single-session)
- [Draft clicker](../bots/draft-clicker.md), [Draft sync](../bots/draft-sync.md)
