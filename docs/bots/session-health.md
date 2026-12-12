---
title: Session health check
description: What to do when the ESPN session health check fails: what the failure means, how to check the cookies and how to refresh them.
sidebar_position: 14
---

ESPN cookies expire, and the login form can't be scripted. The session health check finds a dead session before a draft or matchup does. Use this page when `espn-session-healthcheck` fails or a bot raises `SessionExpiredError`.

```mermaid
flowchart LR
    job["espn-session-healthcheck<br/>launcher job"] --> auth["inject stored cookies"]
    auth --> page["open roster page"]
    page --> ok{"roster table<br/>rendered?"}
    ok -->|yes| pass["exit 0"]
    ok -->|"login redirect or<br/>no table"| fail["SessionExpiredError<br/>exit 1"]
```

## What starts it?

The `espn-session-healthcheck` [launcher job](/overview/job-launcher) runs `node src/bots/check_espn_session.js` once a week. A failed run fires a [job alert](/infra/cronjob-alerts). The check needs `ESPN_LEAGUE_ID`, `ESPN_TEAM_ID` and cookies from `ESPN_S2` and `SWID`.

## What does each failure mean?

| Condition | Error | Retried? |
|---|---|---|
| HTTP 401 or 403 | `SessionExpiredError`: the cookies have expired. | Yes, after 30 s |
| Redirect to a login page, or no roster table | `SessionExpiredError` | Yes |
| HTTP 404 for the league | `PermanentError`: the room or league is gone. | No |
| Other non-2xx status | Plain `Error`. The session isn't treated as expired. | Yes |

## What checks run?

| Tier | Function | Needs a browser? | Used by |
|---|---|---|---|
| Cookie and REST | `assertCookieSessionValid` | No | Draft clicker, before any authenticated call. |
| Rendered page | `assertRenderedSessionValid` | Yes | This job. |

## How do I fix an expired session?

1. Sign in to ESPN in a browser and copy the `espn_s2` and `SWID` cookie values.
2. Store them in `<secret-store>/fantasy/espn` as fields `espn_s2` and `swid`. The worker reads them as the `ESPN_S2` and `SWID` environment variables. Never commit the values.
3. If rendered pages show "Log in Required", also refresh the saved session with the [remote login Job](../espn/session-and-auth.md#refreshing-the-login-remotely).
4. **Verify:** start an `espn-session-healthcheck` run and check that it ends `success`.

## Related

- [Session and auth](../espn/session-and-auth.md)
- [How bots run](../how-bots-run.md)
