/**
 * Authenticated ESPN fantasy REST helpers.
 *
 * Uses the Playwright BrowserContext's own request client (`context.request`), so every call
 * automatically carries the espn_s2/SWID cookies that auth.js injected — same pattern draft_sync.js
 * uses for its mDraftDetail reconciliation, and the reason no cookie plumbing is duplicated here.
 *
 * Why REST instead of clicking the roster page: recon on 2026-08-11 (src/bots/lineup_recon.js)
 * found that ESPN's roster table exposes NO per-player identifier in the DOM at all —
 * `tr[data-player-id]`, `tr[data-playerid]`, and a sweep for any attribute matching /player.?id/i
 * all return zero matches. Rows carry only `data-idx`, a positional index. Since WORKER-03
 * explicitly forbids targeting by positional coordinates, DOM clicking cannot satisfy the
 * requirement, while this API is keyed on real playerId/lineupSlotId values.
 */

const fs = require("fs");
const path = require("path");
const { classifyHttpStatusError, PermanentError, SessionExpiredError } = require("../errors");
const { isEnabled: isDebugCaptureEnabled } = require("./debug_capture");
const { logger } = require("../telemetry/logger");

const READS_HOST = "https://lm-api-reads.fantasy.espn.com";
const WRITES_HOST = "https://lm-api-writes.fantasy.espn.com";

// ESPN answers an expired or rejected espn_s2/SWID pair with one of these. The request itself is
// fine, so it is retried once the session is refreshed, never dropped as a PermanentError.
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

const WRITE_CAPTURE_DIR =
  process.env.DEBUG_OUTPUT_DIR ||
  path.join(__dirname, "..", "..", "recon-output");

/**
 * Appends one JSONL record of a real write's request/response to recon-output/espn-write-log.jsonl
 * — on by default (DEBUG_CAPTURE=0/false/no to disable), since this is the only ongoing empirical
 * evidence of ESPN's actual write-endpoint behavior. A single growing log, not one file per call
 * (unlike lineup_bot.js's captureFailure, which fires only on failure) — this fires on every write.
 * Never includes cookies: those live on the BrowserContext, not in the headers object built below.
 */
function captureWriteArtifact(record) {
  appendCapture("espn-write-log.jsonl", record);
}

function appendCapture(filename, record) {
  if (!isDebugCaptureEnabled()) return;
  try {
    fs.mkdirSync(WRITE_CAPTURE_DIR, { recursive: true });
    fs.appendFileSync(
      path.join(WRITE_CAPTURE_DIR, filename),
      JSON.stringify({ capturedAt: new Date().toISOString(), ...record }) + "\n",
    );
  } catch (err) {
    logger.error(`[ESPN API] Could not capture ${filename} record: ${err.message}`, { err });
  }
}

function buildLeagueReadUrl(leagueId, seasonId, views) {
  const query = views.map((v) => `view=${encodeURIComponent(v)}`).join("&");
  return `${READS_HOST}/apis/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}?${query}`;
}

function buildTransactionsUrl(leagueId, seasonId) {
  return `${WRITES_HOST}/apis/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}/transactions/`;
}

/**
 * Reads the current roster for one team.
 *
 * Returns the live slot assignments plus the league's scoringPeriodId (needed by the write call)
 * and its actual roster shape — read from the API rather than trusted from lineup_slots.json, so a
 * league settings change can't silently invalidate the bot.
 */
async function readRoster(context, { leagueId, seasonId, teamId }) {
  const body = await fetchLeagueRosters(context, { leagueId, seasonId });
  return parseTeamRoster(body, { leagueId, teamId });
}

/**
 * Several teams' rosters from ONE league read. The mRoster view already carries every team, so a
 * caller that needs both sides of a trade (trade_builder.js) shouldn't fetch the league twice.
 * Returns a Map of teamId (as given) -> the same shape readRoster returns.
 */
async function readRosters(context, { leagueId, seasonId, teamIds }) {
  const body = await fetchLeagueRosters(context, { leagueId, seasonId });
  return new Map(
    teamIds.map((teamId) => [teamId, parseTeamRoster(body, { leagueId, teamId })]),
  );
}

async function fetchLeagueRosters(context, { leagueId, seasonId }) {
  const url = buildLeagueReadUrl(leagueId, seasonId, [
    "mRoster",
    "mSettings",
    "mTeam",
  ]);
  const response = await context.request.get(url);

  if (!response.ok()) {
    throw new Error(
      `[ESPN API] Roster read failed with HTTP ${response.status()} — ${(await response.text()).slice(0, 300)}`,
    );
  }

  return response.json();
}

/**
 * Whether ESPN reports this roster entry as locked. The field is read from one place so a live
 * capture that shows a different name is a one-line change; an absent field means unlocked.
 */
function isEntryLocked(entry) {
  return entry.playerPoolEntry?.lineupLocked === true;
}

function parseTeamRoster(body, { leagueId, teamId }) {
  const team = (body.teams || []).find((t) => String(t.id) === String(teamId));
  if (!team) {
    throw new Error(
      `[ESPN API] Team ${teamId} not found in league ${leagueId}. Available: ${
        (body.teams || []).map((t) => t.id).join(", ") || "none"
      }`,
    );
  }

  // playerId -> lineupSlotId for everyone currently rostered.
  const slotByPlayerId = new Map();
  // playerId -> display name (null when ESPN omits playerPoolEntry). trade_builder.js needs this:
  // the trade-builder DOM is keyed by what's rendered, not by player id, and a D/ST row's logo
  // carries no id at all, so its name is the only way to find it.
  const nameByPlayerId = new Map();
  const positionByPlayerId = new Map();
  // playerId -> ESPN's injuryStatus ("ACTIVE", "OUT", "INJURY_RESERVE", ...), null when omitted.
  // lineup_bot.js checks it before an IR move: ESPN, not Sleeper, decides IR eligibility.
  const injuryStatusByPlayerId = new Map();
  // playerId -> whether ESPN has locked this entry (their game has kicked off). Locks are per
  // player, so a team whose lineupLocked is still false can hold started players.
  const lockedByPlayerId = new Map();
  for (const entry of team.roster?.entries || []) {
    slotByPlayerId.set(String(entry.playerId), entry.lineupSlotId);
    positionByPlayerId.set(
      String(entry.playerId),
      entry.playerPoolEntry?.player?.defaultPositionId ?? null,
    );
    nameByPlayerId.set(
      String(entry.playerId),
      entry.playerPoolEntry?.player?.fullName ?? null,
    );
    injuryStatusByPlayerId.set(
      String(entry.playerId),
      entry.playerPoolEntry?.player?.injuryStatus ?? null,
    );
    lockedByPlayerId.set(String(entry.playerId), isEntryLocked(entry));
  }

  return {
    slotByPlayerId,
    nameByPlayerId,
    positionByPlayerId,
    injuryStatusByPlayerId,
    lockedByPlayerId,
    scoringPeriodId: body.scoringPeriodId,
    slotCounts: body.settings?.rosterSettings?.lineupSlotCounts || {},
    entryCount: slotByPlayerId.size,
    // Present on the mTeam view. ESPN sets these once games kick off; a submit against a locked
    // lineup fails server-side, so surfacing them lets the bot say *why* rather than relaying an
    // opaque API error.
    lineupLocked: team.lineupLocked === true,
    rosterLocked: team.rosterLocked === true,
  };
}

/**
 * Whether readPendingTrades' populated shape has been confirmed against a captured pending trade.
 * Until it has, trade_response.js treats every offer it reads as unconfirmed and will not respond
 * to one. Set this only in a change that adds the capture as a fixture.
 */
const PENDING_TRADE_SHAPE_VERIFIED = false;

// Copied only when ESPN sends them, so a caller can tell "absent" from "null". trade_builder.js
// relies on that for `comment`; the trade inbox does for expiry and counter links.
const OPTIONAL_TRADE_FIELDS = ["comment", "expirationDate", "relatedTransactionId", "isPending"];
const OPTIONAL_TRADE_ITEM_FIELDS = ["acquisitionBudget", "overallPickNumber"];

function pickPresent(source, keys) {
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

// A rejected session is retried once credentials are refreshed; any other failed read is an
// ordinary transient Error.
function readFailure(label, status, text) {
  const message = `[ESPN API] ${label} read failed with HTTP ${status} — ${text.slice(0, 300)}`;
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
    return new SessionExpiredError(message);
  }
  return new Error(message);
}

/**
 * Pending trades involving one team, plus a member-id -> team-id map for attributing chat posts.
 *
 * Reads the same views the team clubhouse page loads on entry (recon 2026-10-03, issue #101):
 * mPendingTransactions is the only pending-specific view it asks for, mRoster supplies player
 * names, and mTeam's `owners` maps members to teams. The clubhouse has no trade DOM to scrape.
 *
 * Verified live: with nothing pending, ESPN omits the key entirely rather than sending [].
 * UNVERIFIED: the populated shape, including which key holds it. ESPN's own league store reads
 * the raw response's `pendingTransactions` (frontend bundle, #124), so that key is read, plus
 * `transactions` in case the view uses that instead; entries are de-duplicated by id. This
 * assumes mTransactions2's verified per-transaction shape (`type`, `status`, `teamId`,
 * `proposedDate`, `items[].{playerId, type, fromTeamId, toTeamId}`) with a TRADE_* type, and keeps
 * any transactions it sees in recon-output/espn-pending-transactions.jsonl so the first real
 * pending trade can confirm or correct that.
 *
 * Each trade carries `proposedDate`, and `comment` only when ESPN sends one: trade_builder.js uses
 * both to tell our offer from an older one for the same players. `expirationDate`,
 * `relatedTransactionId` and `isPending` are likewise copied only when present.
 */
async function readPendingTrades(context, { leagueId, seasonId, teamId }) {
  const url = buildLeagueReadUrl(leagueId, seasonId, ["mPendingTransactions", "mRoster", "mTeam"]);
  const response = await context.request.get(url);
  if (!response.ok()) {
    throw readFailure("Pending-trade", response.status(), await response.text());
  }
  const body = await response.json();

  const seen = new Set();
  const transactions = [...(body.pendingTransactions || []), ...(body.transactions || [])].filter(
    (t) => !seen.has(t.id) && seen.add(t.id),
  );
  if (transactions.length > 0) {
    appendCapture("espn-pending-transactions.jsonl", { leagueId, teamId, transactions });
  }

  const nameByPlayerId = new Map();
  const teamIdByMemberId = new Map();
  for (const team of body.teams || []) {
    for (const memberId of team.owners || []) teamIdByMemberId.set(memberId, String(team.id));
    for (const entry of team.roster?.entries || []) {
      nameByPlayerId.set(String(entry.playerId), entry.playerPoolEntry?.player?.fullName ?? null);
    }
  }

  const ours = String(teamId);
  const involvesUs = (t) =>
    String(t.teamId) === ours ||
    (t.items || []).some((i) => String(i.fromTeamId) === ours || String(i.toTeamId) === ours);

  const trades = transactions
    .filter((t) => /^TRADE/.test(t.type || "") && involvesUs(t))
    .map((t) => ({
      id: t.id,
      type: t.type,
      status: t.status,
      proposingTeamId: String(t.teamId),
      proposedDate: t.proposedDate,
      ...pickPresent(t, OPTIONAL_TRADE_FIELDS),
      items: (t.items || []).map((i) => ({
        // Draft-pick and FAAB items carry no player, and String(undefined) would read as an id.
        playerId: i.playerId === undefined || i.playerId === null ? null : String(i.playerId),
        playerName: nameByPlayerId.get(String(i.playerId)) ?? null,
        type: i.type,
        fromTeamId: String(i.fromTeamId),
        toTeamId: String(i.toTeamId),
        ...pickPresent(i, OPTIONAL_TRADE_ITEM_FIELDS),
      })),
    }));

  return { trades, teamIdByMemberId };
}

/**
 * Recent league-chat posts, oldest first: `{authorId, date, content}`, where authorId is a member
 * id (`{SWID}`) or "LM" for ESPN's league-manager system posts.
 *
 * The Fantasy Chat widget's iframe (chat.espn.com) opens on a room list, not messages, so it can't
 * be read without clicking into a room (recon 2026-10-03, #101). This feed's CHAT_ALL_MEMBERS topic
 * is the same conversation the widget's "League Chat" room shows (same topic id). Posts without
 * `content` are ESPN's templated system cards (recaps, power rankings) and are dropped.
 */
async function readLeagueChat(context, { leagueId, seasonId, limit = 25 }) {
  const url = `${READS_HOST}/apis/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}/communication/?view=kona_league_communication`;
  const filter = {
    topics: {
      filterType: { value: ["CHAT_ALL_MEMBERS"] },
      limit: 1,
      limitPerMessageSet: { value: limit },
      sortMessageDate: { sortPriority: 1, sortAsc: false },
    },
  };
  const response = await context.request.get(url, {
    headers: { "x-fantasy-filter": JSON.stringify(filter) },
  });
  if (!response.ok()) {
    throw new Error(
      `[ESPN API] League chat read failed with HTTP ${response.status()} — ${(await response.text()).slice(0, 300)}`,
    );
  }
  const body = await response.json();

  // Filtered again here: the server honoring x-fantasy-filter isn't something to rely on.
  return (body.topics || [])
    .filter((topic) => topic.type === "CHAT_ALL_MEMBERS")
    .flatMap((topic) => topic.messages || [])
    .filter((m) => !m.isDeleted && typeof m.content === "string" && m.content.trim() !== "")
    // Member posts' shape is unconfirmed; without a numeric date the sort and slice go wrong.
    .filter((m) => Number.isFinite(m.date))
    .map((m) => ({ authorId: m.author, date: m.date, content: m.content }))
    .sort((a, b) => a.date - b.date)
    .slice(-limit);
}

/**
 * Submits a roster transaction (a batch of LINEUP moves) to ESPN.
 *
 * VERIFIED against a real captured save (2026-09-12, league 1234567890 team 8, a FLEX/Bench swap
 * confirmed live and then reverted): this body and header shape match ESPN's real web client
 * exactly, including `memberId`'s brace-wrapped SWID format. The one correction from the original
 * guess: `x-fantasy-platform` is `"espn-fantasy-web"`, not `"kona-PROD"` (`x-fantasy-source: "kona"`
 * was already correct). The real request also carried a `?platformVersion=<hash>` query param — a
 * frontend build id that appears unstable across ESPN deploys, so it's deliberately not replicated
 * here; the capture succeeded without evidence the server requires it from a non-browser client.
 *
 * IR moves use the same body with one item into or out of lineupSlotId 21, verified live on
 * 2026-10-06 (moved and reverted). See docs/espn/transactions.md "IR moves".
 *
 * A 4xx rejection (except 429) is a PermanentError, same heuristic as submitWaiverClaim below: an
 * ineligible IR move or an illegal slot keeps failing identically, and requeuing it would starve
 * every consumer under connection.js's prefetch(1). 401/403 are the exception: they mean the
 * session, not the request, is bad, so they raise SessionExpiredError and retry after a delay.
 */
async function submitLineup(
  context,
  { leagueId, seasonId, teamId, memberId, scoringPeriodId, items, trackingId },
) {
  const url = buildTransactionsUrl(leagueId, seasonId);
  const payload = {
    isLeagueManager: false,
    teamId: Number(teamId),
    type: "ROSTER",
    memberId,
    scoringPeriodId,
    executionType: "EXECUTE",
    items,
  };
  const headers = {
    "Content-Type": "application/json",
    "x-fantasy-source": "kona",
    "x-fantasy-platform": "espn-fantasy-web",
  };

  const startedAt = Date.now();
  const response = await context.request.post(url, { headers, data: payload });
  const text = await response.text();

  captureWriteArtifact({
    kind: "lineup",
    trackingId,
    leagueId,
    teamId,
    url,
    requestHeaders: headers,
    requestBody: payload,
    responseStatus: response.status(),
    responseOk: response.ok(),
    responseBodySnippet: text.slice(0, 500),
    durationMs: Date.now() - startedAt,
  });

  if (!response.ok()) {
    const status = response.status();
    const message = `[ESPN API] Lineup submit failed with HTTP ${status} — ${text.slice(0, 500)}`;
    if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
      throw new SessionExpiredError(message);
    }
    throw classifyHttpStatusError(status, message);
  }

  return text ? JSON.parse(text) : {};
}

/**
 * One player's acquisition status in a league: "FREEAGENT", "WAIVERS" or "ONTEAM" (ESPN's own
 * values), plus `onTeamId` (0 unless rostered) and, for a player on waivers, `waiverProcessDate`
 * (epoch ms). Read via the same kona_player_info view + x-fantasy-filter the Players page uses
 * (verified live 2026-11-04: Braelon Allen read as WAIVERS the day his FREEAGENT add got a 409).
 */
async function readPlayerStatus(context, { leagueId, seasonId, playerId }) {
  const url = buildLeagueReadUrl(leagueId, seasonId, ["kona_player_info"]);
  const filter = { players: { filterIds: { value: [Number(playerId)] } } };
  const response = await context.request.get(url, {
    headers: { "x-fantasy-filter": JSON.stringify(filter) },
  });
  if (!response.ok()) {
    throw readFailure("Player status", response.status(), await response.text());
  }
  const body = await response.json();
  // Filtered again here, same as readLeagueChat: the server honoring x-fantasy-filter isn't
  // something to rely on.
  const entry = (body.players || []).find((p) => String(p.id) === String(playerId));
  if (!entry) {
    throw new PermanentError(`[ESPN API] Player ${playerId} not found in league ${leagueId}.`);
  }
  return {
    status: entry.status,
    onTeamId: entry.onTeamId ?? 0,
    name: entry.player?.fullName ?? null,
    waiverProcessDate: entry.waiverProcessDate ?? null,
  };
}

/**
 * Submits an add (optionally paired with a drop) to ESPN, as an instant free-agent pickup or a
 * queued waiver claim.
 *
 * VERIFIED (live web-UI capture 2026-11-04, league 1248158344 team 8, fixtures in
 * tests/bots/fixtures/espn/): a claim for a player on waivers is this same envelope with
 * `type: "WAIVER"` and `bidAmount: null` (no FAAB in that league), still `executionType: "EXECUTE"`.
 * ESPN answers 200 with `status: "PENDING"`/`isPending: true`; the claim then appears under
 * `pendingTransactions` (view=mPendingTransactions) with a `processDate`, not on the roster.
 * Sending `type: "FREEAGENT"` for that same player is rejected with HTTP 409
 * TRAN_PLAYER_NOT_FREEAGENT. ADD items name the receiving team and DROP items the releasing team
 * (an ADD without `toTeamId` is a 409 TRAN_ITEM_TO_TEAM_ID_MISSING).
 *
 * STILL UNVERIFIED: a successful `type: "FREEAGENT"` pickup (no capture yet), and a FAAB league's
 * `bidAmount`. Callers pick `claimType` from readPlayerStatus: "WAIVER" for a WAIVERS player,
 * otherwise "FREEAGENT".
 *
 * `addPlayerId`/`dropPlayerId` are each independently optional (though at least one must be set) —
 * a caller that already knows one half of a claim landed (e.g. re-processing a redelivered queue
 * message) can submit just the remaining item instead of resending a half that's already applied.
 *
 * Failure classification: a 4xx (except 429) is a PermanentError, since the same payload will
 * fail identically on retry and requeuing it under connection.js's channel-wide prefetch(1) would
 * starve every other queue. TRAN_PLAYER_NOT_FREEAGENT gets a plain-language message (the player
 * went to waivers or another team between the status read and the write). 429/5xx/network
 * failures stay ordinary Errors so connection.js retries them; 401/403 raise SessionExpiredError.
 */
async function submitWaiverClaim(
  context,
  {
    leagueId,
    seasonId,
    teamId,
    memberId,
    scoringPeriodId,
    addPlayerId,
    dropPlayerId,
    claimType = "FREEAGENT",
    trackingId,
  },
) {
  const url = buildTransactionsUrl(leagueId, seasonId);
  const ourTeamId = Number(teamId);
  const items = [];
  // ESPN rejects an ADD without the receiving team (HTTP 409 TRAN_ITEM_TO_TEAM_ID_MISSING), and
  // its own frontend names the releasing team on a DROP, so each item carries our team id.
  if (addPlayerId) items.push({ playerId: Number(addPlayerId), type: "ADD", toTeamId: ourTeamId });
  if (dropPlayerId) items.push({ playerId: Number(dropPlayerId), type: "DROP", fromTeamId: ourTeamId });

  const payload = {
    isLeagueManager: false,
    teamId: ourTeamId,
    type: claimType,
    memberId,
    scoringPeriodId,
    executionType: "EXECUTE",
    items,
    ...(claimType === "WAIVER" ? { bidAmount: null } : {}),
  };
  const headers = {
    "Content-Type": "application/json",
    "x-fantasy-source": "kona",
    "x-fantasy-platform": "espn-fantasy-web",
  };

  const startedAt = Date.now();
  const response = await context.request.post(url, { headers, data: payload });
  const text = await response.text();

  captureWriteArtifact({
    kind: "waiver",
    trackingId,
    leagueId,
    teamId,
    url,
    requestHeaders: headers,
    requestBody: payload,
    responseStatus: response.status(),
    responseOk: response.ok(),
    responseBodySnippet: text.slice(0, 500),
    durationMs: Date.now() - startedAt,
  });

  if (!response.ok()) {
    const status = response.status();
    const message = `[ESPN API] Waiver claim submit failed with HTTP ${status} — ${text.slice(0, 500)}`;
    if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
      throw new SessionExpiredError(message);
    }
    const details = parseRejectionDetails(text);
    if (
      details.some((d) => d?.type === "TRAN_PLAYER_NOT_FREEAGENT") ||
      text.includes("TRAN_PLAYER_NOT_FREEAGENT")
    ) {
      const error = new PermanentError(
        `[ESPN API] Player ${addPlayerId} is on waivers or owned by another team, so ESPN refused a ` +
          `${claimType} add (TRAN_PLAYER_NOT_FREEAGENT) — ${text.slice(0, 300)}`,
      );
      error.details = details;
      throw error;
    }
    throw classifyHttpStatusError(status, message);
  }

  return text ? JSON.parse(text) : {};
}

/**
 * Fetches the draft-room player pool — the same `view=draftInit` call ESPN's own draft room loads
 * on entry (confirmed via draft_recon.js capture, HTTP 200, 2026-08-10/2026-08-16), including each
 * player's `defaultPositionId` (16 = D/ST, 5 = K, among the standard ESPN position ids),
 * `proTeamId` (confirmed present in the raw response, 2026-08-25), and
 * `draftRanksByRankType.STANDARD.rank`. Used by scripts/practice-draft-test.js to pick guaranteed
 * -available low-priority test targets (kickers/D-ST rank far below any position bots draft
 * early) without depending on the draft-pick REST board, which is unreliable for ephemeral
 * practice drafts (see readDraftPicks's header below). Also used by draft_sync.js (issue #31) to
 * resolve a bare AUTOSUGGEST player id into a name/position/team for the published suggestion.
 *
 * Unlike readDraftPicks, this is NOT draft-instance state — it's the current-season player
 * catalog/rankings, which is why it kept working against these same ephemeral leagues when the
 * pick-history endpoint didn't.
 */
async function fetchDraftPlayerPool(context, { leagueId, seasonId }) {
  const filter = JSON.stringify({ players: { filterStatsForContainerIds: { value: ["002025", "102026"] } } });
  const url =
    `${READS_HOST}/apis/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}` +
    `?filter=${encodeURIComponent(filter)}&view=draftInit&view=mSettings`;

  const response = await context.request.get(url);
  if (!response.ok()) {
    throw new Error(
      `[ESPN API] Draft player pool fetch failed with HTTP ${response.status()} — ${(await response.text()).slice(0, 300)}`,
    );
  }

  const body = await response.json();
  return (body.players || []).map((entry) => {
    const p = entry.player;
    return {
      id: p.id,
      name: p.fullName,
      positionId: p.defaultPositionId,
      proTeamId: p.proTeamId ?? null,
      rank: p.draftRanksByRankType?.STANDARD?.rank ?? null,
      percentOwned: p.ownership?.percentOwned ?? null,
    };
  });
}

/**
 * Reads the current draft board for a league — thin wrapper around draft_sync.js's
 * fetchDraftDetail so draft_clicker.js's idempotency/conflict check and post-submit verification
 * reuse the same mDraftDetail parsing, instead of re-implementing it here.
 *
 * KNOWN GAP, confirmed 2026-08-16 against a real practice draft (league 284946361): this REST
 * endpoint returned ZERO picks throughout the entire draft despite multiple confirmed real picks
 * landing (verified via the WS SELECTED broadcast, which reflected every pick correctly and
 * immediately) — and after the draft completed, returned a completely empty draftDetail (0 pick
 * slots, no inProgress/drafted flags), not even a final snapshot. Ephemeral mock/practice-draft
 * rooms appear not to be backed by the same persisted-league data this endpoint reads from.
 *
 * This means draft_clicker.js's pre-submit idempotency/conflict check (built on this function)
 * cannot be trusted against a practice draft — it will read as "nothing drafted yet" even when
 * picks have landed. Whether it's reliable against a REAL, persisted league draft (not
 * ephemeral/torn-down the way mock rooms are) is UNVERIFIED — untestable until an actual league
 * draft is available. Left as-is rather than speculatively replaced with a WS-based check: WS has
 * no history query (a freshly-connecting client only sees broadcasts after it joins), so it can't
 * backfill "what's already been picked" the way this is supposed to, and swapping to it on data
 * from ephemeral test rooms alone would trade a possibly-fine mechanism for a more complex one on
 * a guess. Re-verify this against a real league draft before trusting it in production.
 */
async function readDraftPicks(context, { leagueId, seasonId }) {
  // Required at call time, not at module load, to avoid a circular require: draft_sync.js doesn't
  // depend on espn_api.js today, but keeping the edge one-directional (draft_clicker -> espn_api,
  // draft_clicker -> draft_sync) avoids introducing one later by accident.
  const { fetchDraftDetail } = require("./draft_sync");
  return fetchDraftDetail(context, { leagueId, seasonId });
}

/**
 * REST fallback for submitting a draft pick — NOT the primary mechanism and NOT currently called
 * by draft_clicker.js.
 *
 * draft_sync.js's own recon (2026-08-10), confirmed by a 2026-08-15/16 capture of a real submitted
 * pick, found picks go out as a `SELECT <playerId>` frame over the same raw WebSocket
 * draft_sync.js reads `SELECTED` broadcasts from — not REST. WORKER-06's primary path is
 * therefore that WebSocket send (src/bots/draft_room_socket.js's sendPick, now implemented and
 * verified). This function is kept as a documented, unverified fallback only — the body below is
 * a guess mirroring submitLineup's ROSTER shape, never confirmed against a real capture, and
 * should not be wired in unless the WS path is somehow found to stop working.
 */
async function submitDraftPick(
  context,
  { leagueId, seasonId, teamId, memberId, playerId },
) {
  const url = buildTransactionsUrl(leagueId, seasonId);
  const payload = {
    isLeagueManager: false,
    teamId: Number(teamId),
    type: "DRAFT",
    memberId,
    items: [{ playerId: Number(playerId), type: "DRAFT" }],
  };

  const response = await context.request.post(url, {
    headers: {
      "Content-Type": "application/json",
      "x-fantasy-source": "kona",
      "x-fantasy-platform": "kona-PROD",
    },
    data: payload,
  });

  const text = await response.text();
  if (!response.ok()) {
    throw new Error(
      `[ESPN API] Draft pick submit failed with HTTP ${response.status()} — ${text.slice(0, 500)}`,
    );
  }

  return text ? JSON.parse(text) : {};
}

/**
 * The body ESPN's web client POSTs to transactions/ for "Send Trade Proposal". Pure: nothing is
 * sent from here.
 *
 * INFERRED, NOT YET SEEN ON THE WIRE (#124): read from ESPN's own frontend bundle
 * (TransactionService.proposeTrade -> Transaction.get(), build 35f16ade75be, 2026-10-03), with no
 * trade sent. The envelope is the one submitLineup verified live; a trade adds a TRADE item per
 * player, directed by its current owner, plus `expirationDate` (now + "Keep trade open for" days,
 * default 2, sent as an ISO UTC string) and `comment` (the note, "" when there is none). See
 * docs/espn/trades.md "Proposing a trade". trade_builder.js compares this against the
 * body the click path actually sends, so the first live submit verifies it before any REST
 * submit relies on it.
 *
 * `relatedTransactionId` is added only when given, and nothing here passes it. ESPN's own web
 * client never sends it on a live proposal: its counter ("Decline & Counter") declines the offer
 * and then sends an ordinary, unlinked proposal, and the only proposal it sends with a related id
 * is a cancel (see COUNTER_LINKAGE_VERIFIED).
 */
function buildTradeProposalBody({
  teamId,
  toTeamId,
  memberId,
  scoringPeriodId,
  incomingPlayerIds,
  outgoingPlayerIds,
  expirationDate,
  comment,
  relatedTransactionId,
}) {
  const ours = Number(teamId);
  const theirs = Number(toTeamId);
  const item = (playerId, fromTeamId, toTeam) => ({
    playerId: Number(playerId),
    type: "TRADE",
    fromTeamId,
    toTeamId: toTeam,
  });
  return {
    isLeagueManager: false,
    teamId: ours,
    type: "TRADE_PROPOSAL",
    memberId,
    scoringPeriodId,
    executionType: "EXECUTE",
    items: [
      ...incomingPlayerIds.map((id) => item(id, theirs, ours)),
      ...outgoingPlayerIds.map((id) => item(id, ours, theirs)),
    ],
    expirationDate: new Date(expirationDate).toISOString(),
    comment: comment ?? "",
    ...(relatedTransactionId ? { relatedTransactionId } : {}),
  };
}

/**
 * Whether trade_builder.js may send a counter live. Its counter does what ESPN's own "Decline &
 * Counter" does: decline the offer, then send an ordinary proposal. ESPN never links the two, so
 * the link is our own execution_log row, which the inbox refresh reads to mark the offer countered.
 *
 * ESPN's frontend bundle shows this flow (builds d77c8eabc3df, 2026-10-09, and d7e761657d6d-1.528,
 * 2026-11-29). The review page's Decline & Counter sends a TRADE_DECLINE whose
 * `relatedTransactionId` names the offer. On success it opens
 * /football/team/trade/?leagueId&seasonId&teamId=<proposer>&fromTeamId=<ours>&step=1, the builder
 * trade_builder.js fills, whose sendTrade passes no related id. The only TRADE_PROPOSAL the client
 * sends with one is a cancel (`executionType: "CANCEL"`).
 *
 * Not yet: the flow has never been seen on the wire. Set this only in a change that cites a
 * captured Decline & Counter (the decline body, the counter body, and the pending and history rows
 * that follow) and adds them as fixtures. See docs/espn/trades.md "Countering: Decline & Counter".
 */
const COUNTER_LINKAGE_VERIFIED = false;

const TRADE_TRANSACTION_TYPES = ["TRADE_PROPOSAL", "TRADE_ACCEPT", "TRADE_DECLINE", "TRADE_VETO", "TRADE_UPHOLD"];

/**
 * Trade rows from the league's transaction history (mTransactions2), oldest-first as ESPN sends
 * them. The trade inbox uses this to learn why an offer left the pending list: a TRADE_ACCEPT or
 * TRADE_DECLINE whose `relatedTransactionId` names it.
 *
 * Verified live (2026-10-03): the view returns `transactions[]` and honors an `x-fantasy-filter` on
 * `filterType`, but that read held only the current scoring period and no trades, so the row
 * shape for a trade response and its status strings are UNVERIFIED. `scoringPeriodId` narrows the
 * read to one period when given. Rows are returned raw.
 */
async function readTradeHistory(context, { leagueId, seasonId, scoringPeriodId }) {
  const period = scoringPeriodId === undefined ? "" : `&scoringPeriodId=${encodeURIComponent(scoringPeriodId)}`;
  const url = `${buildLeagueReadUrl(leagueId, seasonId, ["mTransactions2"])}${period}`;
  const filter = { transactions: { filterType: { value: TRADE_TRANSACTION_TYPES } } };
  const response = await context.request.get(url, {
    headers: { "x-fantasy-filter": JSON.stringify(filter) },
  });
  if (!response.ok()) {
    throw readFailure("Trade history", response.status(), await response.text());
  }
  const body = await response.json();
  return (body.transactions || []).filter((t) => TRADE_TRANSACTION_TYPES.includes(t.type));
}

const TRADE_RESPONSE_TYPES = { accept: "TRADE_ACCEPT", decline: "TRADE_DECLINE" };

/**
 * Response actions whose request body has been confirmed against a real capture. trade_response.js
 * will not send any action missing from this list, whatever its other switches say. Add an action
 * only in a change that cites the capture and updates buildTradeResponseBody to match it.
 */
const VERIFIED_TRADE_RESPONSE_ACTIONS = Object.freeze([]);

/**
 * The body for accepting or declining an incoming offer. Pure: nothing is sent from here.
 *
 * UNVERIFIED: read from ESPN's frontend bundle (build d77c8eabc3df, TransactionService.acceptTrade
 * and declineTrade), never seen on the wire. The envelope is the one submitLineup verified. Both
 * point at the offer through `relatedTransactionId`. A decline carries `comment`, an accept doesn't.
 * The client leaves `items` out when it has none: an accept adds only roster-fix drops, and a
 * decline only the "dealbreaker" players and picks, neither of which is sent from here. Only accept
 * and decline are built: veto and league-manager actions are never offered.
 */
function buildTradeResponseBody({ action, teamId, memberId, scoringPeriodId, transactionId, comment }) {
  const type = TRADE_RESPONSE_TYPES[action];
  if (!type) {
    throw new PermanentError(`[ESPN API] Unsupported trade response action ${JSON.stringify(action)}.`);
  }
  return {
    isLeagueManager: false,
    teamId: Number(teamId),
    type,
    memberId,
    scoringPeriodId,
    executionType: "EXECUTE",
    relatedTransactionId: transactionId,
    ...(action === "decline" ? { comment: comment ?? "" } : {}),
  };
}

// ESPN's rejection body: `details[]` of `{type, message, resolution?, metaData}` (frontend bundle).
function parseRejectionDetails(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed?.details) ? parsed.details : [];
  } catch {
    return [];
  }
}

/**
 * Sends a trade response built by buildTradeResponseBody. Callers own every safety check:
 * trade_response.js gates this on approval, arming flags and VERIFIED_TRADE_RESPONSE_ACTIONS.
 *
 * Errors say whether ESPN definitely refused:
 * - 401/403 raise SessionExpiredError;
 * - any other 4xx except 429 is a PermanentError with `status` and ESPN's `details`;
 * - a 429 or 5xx carries `outcomeUnknown`, because the offer may have changed state anyway.
 *
 * A thrown request (network, timeout) propagates as-is and is just as unknown.
 */
async function submitTradeResponse(
  context,
  { leagueId, seasonId, teamId, memberId, scoringPeriodId, transactionId, action, comment, trackingId },
) {
  const url = buildTransactionsUrl(leagueId, seasonId);
  const payload = buildTradeResponseBody({ action, teamId, memberId, scoringPeriodId, transactionId, comment });
  const headers = {
    "Content-Type": "application/json",
    "x-fantasy-source": "kona",
    "x-fantasy-platform": "espn-fantasy-web",
  };

  const startedAt = Date.now();
  const response = await context.request.post(url, { headers, data: payload });
  const text = await response.text();

  captureWriteArtifact({
    kind: "trade_response",
    trackingId,
    leagueId,
    teamId,
    url,
    requestHeaders: headers,
    requestBody: payload,
    responseStatus: response.status(),
    responseOk: response.ok(),
    responseBodySnippet: text.slice(0, 500),
    durationMs: Date.now() - startedAt,
  });

  if (!response.ok()) {
    const status = response.status();
    const message = `[ESPN API] Trade ${action} failed with HTTP ${status} — ${text.slice(0, 500)}`;
    if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
      throw new SessionExpiredError(message);
    }
    const error = classifyHttpStatusError(status, message);
    error.status = status;
    error.details = parseRejectionDetails(text);
    if (!error.permanent) error.outcomeUnknown = true;
    throw error;
  }

  return text ? JSON.parse(text) : {};
}

module.exports = {
  captureWriteArtifact,
  readTradeHistory,
  buildTradeResponseBody,
  submitTradeResponse,
  VERIFIED_TRADE_RESPONSE_ACTIONS,
  PENDING_TRADE_SHAPE_VERIFIED,
  COUNTER_LINKAGE_VERIFIED,
  readRoster,
  readRosters,
  readPendingTrades,
  readLeagueChat,
  submitLineup,
  submitWaiverClaim,
  readPlayerStatus,
  buildTradeProposalBody,
  readDraftPicks,
  submitDraftPick,
  fetchDraftPlayerPool,
  buildLeagueReadUrl,
  buildTransactionsUrl,
};
