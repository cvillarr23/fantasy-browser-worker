const crypto = require("crypto");
const {
  createAuthenticatedSession,
  createSessionFromStoredState,
} = require("./auth");
const {
  readRosters,
  readPendingTrades,
  buildTradeProposalBody,
  buildTradeResponseBody,
  captureWriteArtifact,
} = require("./espn_api");
// Read as espnApi.COUNTER_LINKAGE_VERIFIED at submit time, like SELECTORS._verified, so the lock
// tracks the module's current value rather than a copy taken at load.
const espnApi = require("./espn_api");
const { captureDebugSnapshot } = require("./debug_capture");
const {
  findTradeSubmission,
  claimTradeSubmission,
  finalizeTradeSubmission,
  markCounterDeclineSent,
  recordTradeOfferFill,
} = require("../db/execution_log");
const { PermanentError, requirePlainObjectPayload, withRetryDelay } = require("../errors");
const { isNotToggled, buildSelectionRejection } = require("../lib/espn_selection_rejection");
const { requirePlayerId } = require("../lib/espn_ids");
const SELECTORS = require("../selectors/espn_selectors.json");
const { resolveTradeDryRun } = require("../lib/env");
const { notify } = require("../lib/notify");
const { APPROVED_OFFER_STATUSES, fetchOfferByKey } = require("../lib/pending_offers");
const { addSummary } = require("../db/run_log");
const { readTradeDeadline, skipPastTradeDeadline } = require("../lib/trade_deadline");
const { tradeAwaitingApproval } = require("../lib/notifications");
const { openOfferApproval } = require("../lib/offer_approvals");
const { logger } = require("../telemetry/logger");
const { withInstrumentation } = require("../telemetry/instrument");

// The season the other bots assume when CURRENT_YEAR is unset.
const DEFAULT_SEASON = "2026";

/**
 * ESPN trade-builder automation (#90): fills, and only when explicitly approved submits, the
 * "Propose Trade" form for {incoming players, outgoing players, target team}. Used for
 * trade_bot.js's counter-offers and, later, #93's generated proposals.
 *
 * THIS SENDS REAL TRADE OFFERS TO OTHER MANAGERS. A real submit needs all four of:
 *   1. TRADE_DRY_RUN explicitly false — falls back to DRY_RUN when unset; both unset means TRUE
 *                                   (waiver_sniper.js/draft_clicker.js convention). TRADE_DRY_RUN
 *                                   lets trades go live without DRY_RUN=false arming the other
 *                                   bots that share the worker.
 *   2. TRADE_SUBMIT_ENABLED=true  — trade-specific arming switch, default off, so DRY_RUN=false for
 *                                   lineup/waiver work on the same pod doesn't also arm this.
 *   3. a per-offer approval       — {offer_key, approved_by}; offer_key must equal
 *                                   computeOfferKey(offer), so an approval can't be replayed onto a
 *                                   different offer (an LLM re-roll, swapped ids, another team, or
 *                                   a different note to the manager: the message is in the key).
 *   4. verified selectors         — every TRADE_SUBMIT_SELECTOR_KEYS entry must be listed under
 *                                   espn_selectors.json's `_verified`. They start out unverified.
 *   5. verified counter flow      — only for an offer that counters an incoming one
 *                                   (relatedTransactionId): espn_api.js's COUNTER_LINKAGE_VERIFIED,
 *                                   and every TRADE_COUNTER_SELECTOR_KEYS entry under `_verified`.
 * With any lock closed the run is a dry fill: tick the boxes, verify them, screenshot, and stop on
 * the first screen without clicking Continue. A BrowserContext-wide write guard (covering popups
 * too) aborts every non-GET ESPN request until the instant before the final click, so a
 * mis-identified button still can't send.
 *
 * Counters: ESPN has no linked counter. Its "Decline & Counter" declines the offer (a TRADE_DECLINE
 * naming it), then opens the plain builder, which sends an ordinary proposal with no link
 * (docs/espn/trades.md). A live counter does the same, in this order: check the offer is still
 * pending, rehearse the builder fill, claim the key, click Decline & Counter on the review page
 * with the guard lifted for that one decline only, then fill and send the counter like any other
 * offer. The decline can't be undone, so a failure after it is never retried: the claim stays
 * held or is closed as a failure with a note that the offer is already declined. The link between
 * the two lives only in execution_log (related_transaction_id), which the inbox refresh reads.
 *
 * Idempotency: a real submit is claimed in execution_log (advisory-locked, keyed on offer_key)
 * BEFORE the click. A redelivery of an offer already `submitted` is a no-op. When a click's
 * outcome is unknown (no response, a 5xx/429, a throwing click), or a redelivery finds a row stuck
 * at `submitting`, ESPN's pending trades (readPendingTrades, #124) are read: an exact match settles
 * it as submitted. Anything else fails closed as a PermanentError for a human to check in ESPN,
 * since "not pending" can also mean already accepted, declined or expired. It is never re-clicked
 * on a guess.
 *
 * DOM keying: ESPN's roster tables carry no per-player id (espn_selectors.json `_comment`). Rows
 * are found by the player's headshot <img> src, which embeds the ESPN id, falling back to the
 * name from readRoster, matched as the exact text of one element in the row (always the case for
 * D/ST, whose logo has no id; the builder shows a D/ST by team name alone, "Giants", where
 * readRoster says "Giants D/ST", so the suffix is dropped for negative ids). Anything that doesn't resolve to exactly one row fails closed, and
 * after ticking, the number of rows with a checked box must equal the requested count. All of this is UNVERIFIED against the live page until
 * trade_recon.js's safe mode confirms it; see espn_selectors.json.
 */

// Every selector the live-submit path depends on. trade_message_input is deliberately absent:
// a missing note field degrades to messageAttached=false rather than blocking a submit.
const TRADE_SUBMIT_SELECTOR_KEYS = [
  "trade_player_row",
  "trade_player_checkbox",
  "trade_checked_checkbox",
  "trade_headshot_img",
  "trade_continue_button",
  "trade_submit_button",
];

// Selectors a live counter also depends on. Clicking Decline & Counter declines the offer for good.
const TRADE_COUNTER_SELECTOR_KEYS = ["trade_decline_and_counter_button"];

const SOURCES = new Set(["counter_offer", "proposal", "manual"]);
const SUBMIT_RESPONSE_TIMEOUT_MS = 30000;
const DECLINE_RESPONSE_TIMEOUT_MS = 30000;
const TRADE_REVIEW_NAV_TIMEOUT_MS = 20000;
const DECLINE_BUTTON_TIMEOUT_MS = 10000;
// How long to wait for the review page to hand off to the builder after its decline. The fill
// navigates to the builder itself either way, so a slow hand-off only costs this wait.
const COUNTER_BUILDER_HANDOFF_TIMEOUT_MS = 10000;
const TRADE_BUILDER_PATH = /\/football\/team\/trade\/?(\?|$)/;
// How much of ESPN's response body a write artifact keeps, and how much an error message quotes.
const ARTIFACT_RESPONSE_SNIPPET_CHARS = 500;
const ERROR_DETAIL_SNIPPET_CHARS = 300;

function dryRunLockMessage(source) {
  if (source === "TRADE_DRY_RUN") return "TRADE_DRY_RUN is not explicitly false";
  if (source === "DRY_RUN") return "DRY_RUN is not explicitly false (TRADE_DRY_RUN unset)";
  return "TRADE_DRY_RUN and DRY_RUN are unset (dry run by default)";
}

function isSubmitArmed() {
  return /^(1|true|yes)$/i.test((process.env.TRADE_SUBMIT_ENABLED || "").trim());
}

function unverifiedSubmitSelectors({ counter }) {
  const verified = new Set(SELECTORS._verified.keys);
  const keys = counter ? [...TRADE_SUBMIT_SELECTOR_KEYS, ...TRADE_COUNTER_SELECTOR_KEYS] : TRADE_SUBMIT_SELECTOR_KEYS;
  return keys.filter((key) => !verified.has(key));
}

function requireNonEmpty(value, label) {
  const text = String(value ?? "").trim();
  if (text === "") {
    throw new PermanentError(`[Trade Builder] ${label} is required.`);
  }
  return text;
}

function requireIdList(raw, label) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PermanentError(
      `[Trade Builder] ${label} must be a non-empty array of ESPN player ids.`,
    );
  }
  const ids = raw.map((id, index) =>
    requirePlayerId(id, `[Trade Builder] ${label}[${index}]`),
  );
  if (new Set(ids).size !== ids.length) {
    throw new PermanentError(
      `[Trade Builder] ${label} lists a player more than once.`,
    );
  }
  return ids;
}

// An ESPN transaction id is opaque, so only its presence and whitespace are checked.
function optionalTransactionId(raw, label) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.trim() === "" || raw !== raw.trim()) {
    throw new PermanentError(`[Trade Builder] ${label} must be a non-blank ESPN transaction id when present.`);
  }
  return raw;
}

/**
 * Validates and normalizes an offer (all ids to strings). Everything rejected here is a
 * PermanentError, since no redelivery can fix a malformed offer.
 */
function normalizeTradeOffer(raw) {
  const leagueId = requireNonEmpty(raw.leagueId, "leagueId");
  const seasonId = requireNonEmpty(raw.seasonId, "seasonId");
  const fromTeamId = requireNonEmpty(raw.fromTeamId, "fromTeamId");
  const toTeamId = requireNonEmpty(raw.toTeamId, "toTeamId");
  if (toTeamId === fromTeamId) {
    throw new PermanentError(
      `[Trade Builder] toTeamId ${toTeamId} is our own team — a trade needs another manager.`,
    );
  }

  const incomingPlayerIds = requireIdList(raw.incomingPlayerIds, "incomingPlayerIds");
  const outgoingPlayerIds = requireIdList(raw.outgoingPlayerIds, "outgoingPlayerIds");
  const overlap = incomingPlayerIds.filter((id) => outgoingPlayerIds.includes(id));
  if (overlap.length > 0) {
    throw new PermanentError(
      `[Trade Builder] player id(s) ${overlap.join(", ")} cannot appear on both sides of a trade.`,
    );
  }

  if (raw.message !== undefined && raw.message !== null && typeof raw.message !== "string") {
    throw new PermanentError("[Trade Builder] message must be a string when present.");
  }
  const message = raw.message && raw.message.trim() !== "" ? raw.message : null;

  // A counter names the incoming offer it answers (relatedTransactionId) and that offer's thread
  // (threadRootId, the first offer of the counter chain). Both are null for a fresh proposal.
  const relatedTransactionId = optionalTransactionId(raw.relatedTransactionId, "relatedTransactionId");
  const threadRootId = optionalTransactionId(raw.threadRootId, "threadRootId");
  if (threadRootId !== null && relatedTransactionId === null) {
    throw new PermanentError("[Trade Builder] threadRootId needs the relatedTransactionId it belongs to.");
  }

  return {
    leagueId,
    seasonId,
    fromTeamId,
    toTeamId,
    incomingPlayerIds,
    outgoingPlayerIds,
    message,
    relatedTransactionId,
    threadRootId: relatedTransactionId === null ? null : (threadRootId ?? relatedTransactionId),
  };
}

/**
 * The idempotency and approval key: sha256 over a canonical form of the offer. Ids are sorted
 * within each side, so LLM re-ordering doesn't change it, but the sides stay distinct, so a
 * mirrored trade does. The note to the other manager is included: approving an offer approves
 * exactly what they'll read, so a redelivered message with an edited note can't ride an old key.
 * A counter's relatedTransactionId is appended, because it decides which incoming offer is declined
 * before the counter goes out. An unlinked offer keeps its original key. threadRootId is tracing only and is not in
 * the key.
 */
function computeOfferKey(offer) {
  const fields = [
    "trade-offer-v1",
    String(offer.leagueId),
    String(offer.seasonId),
    String(offer.fromTeamId),
    String(offer.toTeamId),
    offer.incomingPlayerIds.map(String).sort(),
    offer.outgoingPlayerIds.map(String).sort(),
    offer.message ?? null,
  ];
  if (offer.relatedTransactionId) fields.push(String(offer.relatedTransactionId));
  const canonical = JSON.stringify(fields);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

// Confirmed live 2026-09-22 (#90's issue notes): teamId is the OTHER manager's team, fromTeamId is
// ours, and navigating straight here works without clicking through their clubhouse.
function buildTradeBuilderUrl({ leagueId, seasonId, fromTeamId, toTeamId }) {
  return (
    `https://fantasy.espn.com/football/team/trade?leagueId=${encodeURIComponent(leagueId)}` +
    `&teamId=${encodeURIComponent(toTeamId)}&fromTeamId=${encodeURIComponent(fromTeamId)}` +
    `&seasonId=${encodeURIComponent(seasonId)}`
  );
}

// The incoming offer's review page, where Accept, Decline and Decline & Counter live
// (docs/espn/trades.md "Countering: Decline & Counter").
function buildTradeReviewUrl({ leagueId, relatedTransactionId }) {
  return (
    `https://fantasy.espn.com/football/tradereview?leagueId=${encodeURIComponent(leagueId)}` +
    `&transactionId=${encodeURIComponent(relatedTransactionId)}`
  );
}

function requireApproval(approval, offerKey) {
  if (approval === null || typeof approval !== "object" || Array.isArray(approval)) {
    throw new PermanentError("[Trade Builder] approval must be an object.");
  }
  if (typeof approval.approved_by !== "string" || approval.approved_by.trim() === "") {
    throw new PermanentError("[Trade Builder] approval.approved_by must be a non-empty string.");
  }
  if (approval.offer_key !== offerKey) {
    throw new PermanentError(
      `[Trade Builder] approval.offer_key ${approval.offer_key} does not match this offer ` +
        `(${offerKey}). The approval was for a different offer; nothing sent.`,
    );
  }
}

/**
 * Aborts every non-GET request to an ESPN host until allowWrites() is called, recording what it
 * blocked. `target` is a BrowserContext (covers popups/new tabs, which a Page route misses) or a
 * Page. Installed for every run, dry or live; on a live run it is lifted only immediately before
 * the final click, so nothing earlier in the flow (a tick, Continue) can send. OPTIONS is let
 * through: a CORS preflight writes nothing, and blocking it could break the page's own reads.
 *
 * allowWrites(only) lifts the guard for the writes `only({method, url, postData})` accepts, and
 * keeps blocking the rest. A counter's decline goes through this way. blockWrites() puts the guard
 * back.
 */
async function installWriteGuard(target) {
  const guard = {
    blocked: [],
    allowed: [],
    writesAllowed: false,
    allowFilter: null,
    allowWrites(only = null) {
      guard.writesAllowed = true;
      guard.allowFilter = only;
    },
    blockWrites() {
      guard.writesAllowed = false;
      guard.allowFilter = null;
    },
  };

  await target.route("**/*", async (route) => {
    const request = route.request();
    const method = request.method();
    let host = "";
    try {
      host = new URL(request.url()).hostname;
    } catch {
      // Unparseable URL: not an ESPN write, let it through.
    }
    const isEspnWrite =
      !["GET", "HEAD", "OPTIONS"].includes(method) && /(^|\.)espn\.com$/i.test(host);
    if (!isEspnWrite) return route.continue();

    const record = { method, url: request.url(), postData: request.postData() };
    if (!guard.writesAllowed || (guard.allowFilter && !guard.allowFilter(record))) {
      guard.blocked.push(record);
      logger.warn(`[Trade Builder] Write guard blocked ${method} ${record.url}`);
      return route.abort("blockedbyclient");
    }
    guard.allowed.push(record);
    return route.continue();
  });

  return guard;
}

/**
 * A blocked write that looks like it belongs to the trade flow itself, as opposed to an analytics
 * beacon that also happens to POST to an espn.com host. Only these make a live submit refuse.
 */
function isTradeFlowWrite({ url }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true; // can't tell, so treat it as the flow's
  }
  // Match the path, not the query: analytics beacons carry the page URL (…/team/trade) in theirs.
  return /^lm-api-writes\./i.test(parsed.hostname) || /trade|transaction/i.test(parsed.pathname);
}

// Same endpoint submitLineup posts to; ESPN's client appends ?platformVersion=<build hash>.
const TRANSACTIONS_URL = /^https:\/\/lm-api-writes\.fantasy\.espn\.com\/.*\/transactions\/?(\?|$)/;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Whether `response` answers our "Send Trade Proposal". ESPN's client POSTs a TRADE_PROPOSAL whose
 * teamId is the proposer (docs/espn/trades.md, #124), so the body is checked too, not
 * just the URL: any other transactions/ POST in the window can't be mistaken for the offer.
 */
function isTradeProposalResponse(response, offer) {
  const request = response.request();
  if (request.method() !== "POST" || !TRANSACTIONS_URL.test(response.url())) return false;
  const body = parseJson(request.postData());
  return (
    body !== null &&
    body.type === "TRADE_PROPOSAL" &&
    String(body.teamId) === String(offer.fromTeamId)
  );
}

/**
 * Whether a request is the decline ESPN's Decline & Counter sends for the offer this counters:
 * a TRADE_DECLINE from our team whose relatedTransactionId names that offer (frontend bundle,
 * TransactionService.declineTrade). It is the only write the guard lets through before the
 * counter's own submit.
 */
function isCounterDeclineRequest({ method, url, postData }, offer) {
  if (method !== "POST" || !TRANSACTIONS_URL.test(url)) return false;
  const body = parseJson(postData);
  return (
    body !== null &&
    body.type === "TRADE_DECLINE" &&
    String(body.teamId) === String(offer.fromTeamId) &&
    String(body.relatedTransactionId) === String(offer.relatedTransactionId)
  );
}

function isCounterDeclineResponse(response, offer) {
  const request = response.request();
  return isCounterDeclineRequest(
    { method: request.method(), url: response.url(), postData: request.postData() },
    offer,
  );
}

/**
 * Where the decline the click actually sent differs from buildTradeResponseBody's decline. Only
 * the fields that identify the decline are compared. The comment and any "dealbreaker" items come
 * from the review page's form, which the worker leaves empty, so they are recorded, not judged.
 */
function diffDeclineBody(postData, offer) {
  const actual = parseJson(postData);
  if (actual === null) return ["request body is not JSON"];
  const expected = buildTradeResponseBody({
    action: "decline",
    teamId: offer.fromTeamId,
    transactionId: offer.relatedTransactionId,
  });
  const mismatches = [];
  for (const key of ["isLeagueManager", "teamId", "type", "executionType"]) {
    if (actual[key] !== expected[key]) {
      mismatches.push(`${key}: sent ${JSON.stringify(actual[key])}, expected ${JSON.stringify(expected[key])}`);
    }
  }
  if (String(actual.relatedTransactionId) !== String(offer.relatedTransactionId)) {
    mismatches.push(
      `relatedTransactionId: sent ${JSON.stringify(actual.relatedTransactionId)}, expected ${offer.relatedTransactionId}`,
    );
  }
  for (const key of ["memberId", "scoringPeriodId"]) {
    if (actual[key] === undefined) mismatches.push(`${key}: missing`);
  }
  return mismatches;
}

// "playerId:from>to" for each TRADE item, sorted: the offer's identity as ESPN stores it.
function tradeItemKeys(items) {
  return (items || [])
    .filter((item) => item.type === "TRADE")
    .map((item) => `${item.playerId}:${item.fromTeamId}>${item.toTeamId}`)
    .sort();
}

function expectedItemKeys(offer) {
  return [
    ...offer.incomingPlayerIds.map((id) => `${id}:${offer.toTeamId}>${offer.fromTeamId}`),
    ...offer.outgoingPlayerIds.map((id) => `${id}:${offer.fromTeamId}>${offer.toTeamId}`),
  ].sort();
}

// Allowance for our clock (or Postgres's, for a stored claim) running ahead of ESPN's.
const CLAIM_CLOCK_SKEW_MS = 60000;

/**
 * Our offer among ESPN's pending trades, or null. A match is a TRADE_PROPOSAL from our team whose
 * TRADE items are exactly the offer's players in the offer's directions, proposed no earlier than
 * `claimedAt` (the claim is written before the click), and whose comment, when ESPN lists one, is
 * `comment`. Without the last two, an older pending offer for the same players, or one with a
 * different note (a different offer_key), would "confirm" a submit that never went out. A missing
 * or unparseable proposedDate is no match. A counter is matched the same way: ESPN's counter is an
 * ordinary proposal that names nothing, so the link comes from execution_log, not this row. Throws
 * when the read fails.
 */
async function findPendingOffer(context, offer, { claimedAt, comment }) {
  const { trades: pending } = await readPendingTrades(context, {
    leagueId: offer.leagueId,
    seasonId: offer.seasonId,
    teamId: offer.fromTeamId,
  });
  const want = JSON.stringify(expectedItemKeys(offer));
  // null would be the epoch (match anything), so a missing claim time is NaN: no match.
  const notBefore = new Date(claimedAt ?? NaN).getTime() - CLAIM_CLOCK_SKEW_MS;
  return (
    pending.find(
      (t) =>
        t.type === "TRADE_PROPOSAL" &&
        t.proposingTeamId === String(offer.fromTeamId) &&
        JSON.stringify(tradeItemKeys(t.items)) === want &&
        new Date(t.proposedDate ?? NaN).getTime() >= notBefore &&
        (!("comment" in t) || (t.comment ?? "") === (comment ?? "")),
    ) ?? null
  );
}

/**
 * Where the body the click actually sent differs from buildTradeProposalBody's inference (#124).
 * Recorded on every live submit, so the first one verifies the REST body before anything relies on
 * it. memberId/scoringPeriodId/expirationDate values aren't known here, so only their presence is.
 * A counter's body is expected without relatedTransactionId, as ESPN's own builder sends it.
 */
function diffProposalBody(postData, offer, messageAttached) {
  const actual = parseJson(postData);
  if (actual === null) return ["request body is not JSON"];
  const expected = buildTradeProposalBody({
    teamId: offer.fromTeamId,
    toTeamId: offer.toTeamId,
    incomingPlayerIds: offer.incomingPlayerIds,
    outgoingPlayerIds: offer.outgoingPlayerIds,
    expirationDate: Date.now(),
    comment: messageAttached ? offer.message : "",
  });
  const mismatches = [];
  for (const key of ["isLeagueManager", "teamId", "type", "executionType", "comment", "relatedTransactionId"]) {
    if (actual[key] !== expected[key]) {
      mismatches.push(`${key}: sent ${JSON.stringify(actual[key])}, expected ${JSON.stringify(expected[key])}`);
    }
  }
  const sentItems = (actual.items || []).map(JSON.stringify).sort();
  const wantItems = expected.items.map(JSON.stringify).sort();
  if (JSON.stringify(sentItems) !== JSON.stringify(wantItems)) {
    mismatches.push(`items: sent ${JSON.stringify(actual.items)}, expected ${JSON.stringify(expected.items)}`);
  }
  for (const key of ["memberId", "scoringPeriodId"]) {
    if (actual[key] === undefined) mismatches.push(`${key}: missing`);
  }
  if (typeof actual.expirationDate !== "string" || Number.isNaN(Date.parse(actual.expirationDate))) {
    mismatches.push(`expirationDate: sent ${JSON.stringify(actual.expirationDate)}, expected an ISO timestamp`);
  }
  const known = new Set([...Object.keys(expected)]);
  const extra = Object.keys(actual).filter((key) => !known.has(key));
  if (extra.length > 0) mismatches.push(`unexpected keys: ${extra.join(", ")}`);
  return mismatches;
}

/**
 * A redelivery found this offer's earlier attempt stuck at `submitting`. Read ESPN's pending trades
 * instead of failing blind: a match finalizes the row as submitted (no click either way).
 */
async function reconcileStuckSubmission(existing, offer, { label, offerKey, providedSession }) {
  let session = providedSession || null;
  let found = null;
  let readFailure = null;
  try {
    if (!session) {
      session = (await createSessionFromStoredState()) ?? (await createAuthenticatedSession());
    }
    // messageAttached isn't recorded, so expect the offer's note; a note that never got attached
    // then fails to match, which fails closed.
    found = await findPendingOffer(session.context, offer, {
      claimedAt: existing.executed_at,
      comment: offer.message,
    });
  } catch (error) {
    readFailure = error;
  } finally {
    if (!providedSession && session && session.browser) await session.browser.close();
  }

  if (found) {
    await finalizeTradeSubmission(existing.id, "submitted", undefined, found.id);
    logger.info(
      `${label} Offer ${offerKey}'s earlier attempt (row ${existing.id}) is pending in ESPN as ` +
        `transaction ${found.id}; marked submitted. No-op.`,
    );
    return {
      status: "already_submitted",
      offerKey,
      dryRun: false,
      confirmedBy: "pending_read",
      transactionId: found.id,
    };
  }
  const why = readFailure
    ? `the pending-trades read failed (${readFailure.message})`
    : "it is not among ESPN's pending trades (it may have been accepted, declined or expired)";
  // A counter's attempt may have stopped between its decline and its proposal.
  const declineNote = offer.relatedTransactionId
    ? ` ESPN offer ${offer.relatedTransactionId} may already be declined for this counter` +
      (existing.decline_sent_at ? ` (decline sent ${existing.decline_sent_at}).` : ".")
    : "";
  throw new PermanentError(
    `${label} Offer ${offerKey} has an earlier submit attempt (row ${existing.id}) whose ` +
      `outcome was never confirmed, and ${why}.${declineNote} Verify in ESPN before re-approving; not re-clicking.`,
  );
}

const CHECK_ATTEMPTS = 3;
// Long enough for a late React hydration or re-render to finish, short enough not to stall a run.
const CHECK_RETRY_DELAY_MS = 300;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A freshly restored ESPN session renders the trade builder but ignores selection clicks for its
// first ~20 s (seen in prod on the first fill of every new session; later fills in the same session
// work). The quick per-box retries above are far too short for that, so a box that stays ignored
// triggers a wait, a reload and a full re-fill. Waits grow so the last attempt lands well past 20 s.
const FULL_FILL_RETRY_DELAYS_MS = [5000, 10000, 15000];
// Past this session age the warm-up theory no longer explains an ignored click, so it is treated
// as a real refusal at once instead of spending the remaining waits (and the scan's runtime budget).
const SESSION_WARMUP_WINDOW_MS = 45000;
const TRADE_BUILDER_NAV_TIMEOUT_MS = 20000;
const TRADE_ROWS_TIMEOUT_MS = 10000;

/** Internal signal: a box stayed unchecked after the quick retries. Never leaves this module. */
class ClickIgnored extends Error {
  constructor(playerId, row) {
    super(`Click on player ${playerId}'s box was ignored`);
    this.playerId = playerId;
    this.row = row;
  }
}

/**
 * Ticks one player's box. ESPN's server-rendered rows can exist before its handlers attach or
 * before a re-render resets the box, which swallows the click and makes Playwright report "did
 * not change its state" with no refusal on the page. So that one error is retried a bounded
 * number of times, re-locating the row's box each time. Only when every attempt fails is
 * ClickIgnored thrown; the caller decides whether that is a refusal. Any other error is thrown
 * at once.
 */
async function checkPlayerBox(id, row) {
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt += 1) {
    try {
      await row.locator(SELECTORS.trade_player_checkbox).first().check();
      return;
    } catch (error) {
      // The click landed but ESPN left the box unchecked: a refusal, not a broken selector.
      if (!isNotToggled(error)) throw error;
      if (attempt === CHECK_ATTEMPTS) throw new ClickIgnored(id, row);
      logger.warn("[Trade Builder] Checkbox click was ignored; retrying", {
        playerId: id,
        attempt,
        maxAttempts: CHECK_ATTEMPTS,
        retryDelayMs: CHECK_RETRY_DELAY_MS,
      });
      await delay(CHECK_RETRY_DELAY_MS);
    }
  }
}

/**
 * Navigates to the trade builder and ticks exactly the offer's players. `names` holds the
 * playerId -> name maps from readRoster for each side. Every row is resolved before any box is
 * ticked, so an unresolvable player fails with nothing checked. Returns {resolvedBy}.
 *
 * If a box is still ignored after checkPlayerBox's quick retries (a fresh session's warm-up, see
 * above), the page is reloaded after a backoff and the whole fill starts over, since a reload
 * clears every tick. Only the last attempt's ignored click is raised as a selection rejection.
 * `sessionStartedAt` (ms epoch, from the session) is used for logging and to stop retrying once
 * the session is too old for warm-up to be the cause. This never sends anything: the write guard
 * lives on the BrowserContext and survives reloads, and the caller lifts it after we return.
 */
async function fillTradeBuilder(page, offer, names, { sessionStartedAt } = {}) {
  const maxAttempts = FULL_FILL_RETRY_DELAYS_MS.length + 1;
  const sessionAgeMs = () => (sessionStartedAt ? Date.now() - sessionStartedAt : undefined);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fillTradeBuilderOnce(page, offer, names);
    } catch (error) {
      if (!(error instanceof ClickIgnored)) throw error;
      const age = sessionAgeMs();
      const warmedUp = age !== undefined && age >= SESSION_WARMUP_WINDOW_MS;
      if (attempt >= maxAttempts || warmedUp) {
        throw await buildSelectionRejection(error.playerId, error.row);
      }
      const waitMs = FULL_FILL_RETRY_DELAYS_MS[attempt - 1];
      logger.warn("[Trade Builder] Selection ignored; reloading the trade builder to re-fill", {
        playerId: error.playerId,
        attempt,
        maxAttempts,
        waitMs,
        sessionAgeMs: age,
      });
      await delay(waitMs);
    }
  }
}

async function fillTradeBuilderOnce(page, offer, names) {
  await page.goto(buildTradeBuilderUrl(offer), {
    waitUntil: "domcontentloaded",
    timeout: TRADE_BUILDER_NAV_TIMEOUT_MS,
  });
  // Prefer a settled page, but ESPN's trade page sometimes keeps background requests going and
  // never goes idle; the row wait below is what actually gates the fill.
  try {
    await page.waitForLoadState("networkidle", { timeout: TRADE_BUILDER_NAV_TIMEOUT_MS });
  } catch (idleError) {
    if (idleError?.name !== "TimeoutError") throw idleError;
    logger.warn("[Trade Builder] Trade builder never went network-idle; continuing once rows load");
  }
  try {
    await page.waitForSelector(SELECTORS.trade_player_row, { timeout: TRADE_ROWS_TIMEOUT_MS });
  } catch (waitError) {
    // Permanent: trade_player_row is unverified, and a selector that doesn't match will keep not
    // matching. A plain Error would requeue forever under connection.js's prefetch(1).
    throw new PermanentError(
      `[Trade Builder] No trade-builder rows (${SELECTORS.trade_player_row}) appeared: ` +
        `${waitError.message}. Re-run trade_recon.js to check the selectors.`,
    );
  }
  const rows = page.locator(SELECTORS.trade_player_row);

  const targets = [
    ...offer.incomingPlayerIds.map((id) => ({ id, name: names.incoming.get(id) })),
    ...offer.outgoingPlayerIds.map((id) => ({ id, name: names.outgoing.get(id) })),
  ];

  const resolved = [];
  const resolvedBy = {};
  for (const target of targets) {
    let row = null;
    // Confirmed live (#123): a D/ST row's name link reads just "Giants" (position column "D/ST"),
    // while readRoster's fullName is "Giants D/ST".
    const displayName =
      target.name && target.id.startsWith("-")
        ? target.name.replace(/\s*D\/ST$/i, "")
        : target.name;
    // D/ST rows render a team logo, not an id-bearing headshot, so negative ids go by name.
    if (!target.id.startsWith("-")) {
      const byHeadshot = rows.filter({
        has: page.locator(SELECTORS.trade_headshot_img.replace("{id}", target.id)),
      });
      const count = await byHeadshot.count();
      if (count > 1) {
        throw new PermanentError(
          `[Trade Builder] Player ${target.id}'s headshot matched ${count} rows on the trade builder; refusing to guess.`,
        );
      }
      if (count === 1) {
        row = byHeadshot;
        resolvedBy[target.id] = "headshot";
      }
    }
    if (!row) {
      if (!target.name) {
        throw new PermanentError(
          `[Trade Builder] No trade-builder row shows player ${target.id}'s headshot, and ` +
            "readRoster returned no name to match on instead.",
        );
      }
      // Exact text of one element (the name link), not a substring of the row: the row's
      // textContent runs the name into the team/position spans ("Eagles D/STPhiD/ST").
      const byName = rows.filter({ has: page.getByText(displayName, { exact: true }) });
      const count = await byName.count();
      if (count !== 1) {
        throw new PermanentError(
          `[Trade Builder] Player ${target.id} ("${displayName}") matched ${count} rows on the ` +
            "trade builder; refusing to guess.",
        );
      }
      row = byName;
      resolvedBy[target.id] = "name";
    }
    resolved.push({ ...target, row });
  }

  // trade_player_checkbox is the visible span[role=checkbox] (it wraps a hidden input; confirmed
  // live in #123). .first() is defensive: a row is expected to hold exactly one.
  for (const { id, row } of resolved) {
    await checkPlayerBox(id, row);
  }

  // Both checks are PermanentErrors: the same page will fail them the same way on every redelivery.
  for (const { id, row } of resolved) {
    if (!(await row.locator(SELECTORS.trade_player_checkbox).first().isChecked())) {
      throw new PermanentError(`[Trade Builder] Player ${id}'s box did not stay checked.`);
    }
  }
  // Rows with a checked box, not checked elements, so a wrapper+input pair counts once.
  const checked = await rows
    .filter({ has: page.locator(SELECTORS.trade_checked_checkbox) })
    .count();
  if (checked !== targets.length) {
    throw new PermanentError(
      `[Trade Builder] Trade builder shows ${checked} checked, expected ${targets.length}; refusing to continue.`,
    );
  }

  return { resolvedBy };
}

function requireOnRoster(ids, roster, teamId) {
  const missing = ids.filter((id) => !roster.slotByPlayerId.has(id));
  if (missing.length > 0) {
    throw new PermanentError(
      `[Trade Builder] player(s) ${missing.join(", ")} are not on team ${teamId}'s roster.`,
    );
  }
}

function unknownOutcome(label, offerKey, detail) {
  return new PermanentError(
    `${label} Clicked submit for offer ${offerKey} but ${detail}. Outcome unknown; left as ` +
      "'submitting'. Verify in ESPN before re-approving.",
  );
}

/**
 * A live counter starts only while the offer it answers is still pending to us. Afterwards that
 * offer may already be declined, so a re-approval after a failed attempt stops here instead of
 * declining twice or sending a counter to an offer that is gone.
 */
async function requireCounteredOfferPending(context, offer, label) {
  const { trades } = await readPendingTrades(context, {
    leagueId: offer.leagueId,
    seasonId: offer.seasonId,
    teamId: offer.fromTeamId,
  });
  const pending = trades.some(
    (t) =>
      String(t.id) === offer.relatedTransactionId &&
      t.type === "TRADE_PROPOSAL" &&
      t.proposingTeamId === String(offer.toTeamId),
  );
  if (!pending) {
    throw new PermanentError(
      `${label} Offer ${offer.relatedTransactionId} from team ${offer.toTeamId} is no longer pending in ESPN, ` +
        "so there is nothing to counter. Nothing was sent.",
    );
  }
}

/**
 * Clicks Decline & Counter on the countered offer's review page, with the guard lifted for that
 * decline only, and waits for ESPN's answer. Calls `onClick` just before the click, so the caller
 * knows a decline may be out. Returns the decline write the guard let through, once ESPN accepted
 * it; the guard is closed again by then. A definite rejection (4xx other than 429) throws a PermanentError with `declineRefused`
 * set: nothing was declined. Any other ending throws with `declineOutcomeUnknown` set: the offer
 * may already be declined.
 */
async function declineForCounter(page, guard, offer, { label, trackingId, onClick }) {
  await page.goto(buildTradeReviewUrl(offer), {
    waitUntil: "domcontentloaded",
    timeout: TRADE_REVIEW_NAV_TIMEOUT_MS,
  });
  const button = page.locator(SELECTORS.trade_decline_and_counter_button).first();
  await button.waitFor({ state: "visible", timeout: DECLINE_BUTTON_TIMEOUT_MS });

  const unknown = (detail) => {
    const error = new PermanentError(
      `${label} Clicked Decline & Counter on offer ${offer.relatedTransactionId} but ${detail}. ` +
        "The offer may already be declined; the counter was not sent. Check ESPN before doing anything else.",
    );
    error.declineOutcomeUnknown = true;
    return error;
  };

  const responsePromise = page.waitForResponse((response) => isCounterDeclineResponse(response, offer), {
    timeout: DECLINE_RESPONSE_TIMEOUT_MS,
  });
  responsePromise.catch(() => {});
  guard.allowWrites((request) => isCounterDeclineRequest(request, offer));
  let response;
  try {
    onClick();
    try {
      await button.click();
    } catch (clickError) {
      throw unknown(`the click itself failed (${clickError.message})`);
    }
    try {
      response = await responsePromise;
    } catch (waitError) {
      throw unknown(`saw no ESPN decline response (${waitError.message})`);
    }
  } finally {
    guard.blockWrites();
  }

  const text = await response.text().catch(() => "");
  const bodyMismatches = diffDeclineBody(response.request().postData(), offer);
  if (bodyMismatches.length > 0) {
    logger.warn(`${label} ESPN's counter decline body differs from buildTradeResponseBody: ${bodyMismatches.join("; ")}`);
  }
  captureWriteArtifact({
    kind: "trade_counter_decline",
    trackingId,
    leagueId: offer.leagueId,
    teamId: offer.fromTeamId,
    url: response.url(),
    requestBody: response.request().postData(),
    bodyMismatches,
    responseStatus: response.status(),
    responseOk: response.ok(),
    responseBodySnippet: text.slice(0, ARTIFACT_RESPONSE_SNIPPET_CHARS),
    otherWrites: guard.allowed,
  });

  if (!response.ok()) {
    const status = response.status();
    const detail = `ESPN answered HTTP ${status}: ${text.slice(0, ERROR_DETAIL_SNIPPET_CHARS)}`;
    if (status >= 400 && status < 500 && status !== 429) {
      const refusal = new PermanentError(
        `${label} ESPN refused to decline offer ${offer.relatedTransactionId} for the counter. ${detail}. Nothing was sent.`,
      );
      refusal.declineRefused = true;
      throw refusal;
    }
    throw unknown(detail);
  }

  // ESPN's page moves on to the builder by itself; the fill navigates there either way.
  try {
    await page.waitForURL(TRADE_BUILDER_PATH, { timeout: COUNTER_BUILDER_HANDOFF_TIMEOUT_MS });
  } catch (handoffError) {
    logger.warn(`${label} The review page did not open the trade builder after the decline (${handoffError.message}); opening it directly`);
  }
  return guard.allowed.find((write) => isCounterDeclineRequest(write, offer)) ?? null;
}

/**
 * Fills (and, with every lock open, submits) one trade offer. See the file header for the gate.
 *
 * opts.session: reuse a caller's already-open session (trade_bot.js does, to avoid a second
 * Chromium under the pod's memory limit). It's left open for the caller to close.
 *
 * Returns {status, offerKey, dryRun, screenshotPath, messageAttached, closedLocks, blockedWrites}.
 * status is one of: awaiting_approval (dry fill, no approval given), submit_blocked (approval
 * given but another lock closed), submitted, already_submitted.
 */
async function submitTradeOffer(
  rawOffer,
  {
    approval,
    source = "manual",
    trackingId = "no-tracking-id",
    session: providedSession,
    evaluation,
    scanRunId,
  } = {},
) {
  const offer = normalizeTradeOffer(rawOffer);
  const offerKey = computeOfferKey(offer);
  const label = `[Trade Builder][${trackingId}]`;
  if (!SOURCES.has(source)) {
    throw new PermanentError(`${label} source must be one of ${[...SOURCES].join(", ")}.`);
  }
  if (approval !== undefined && approval !== null) requireApproval(approval, offerKey);

  const closedLocks = [];
  const tradeDryRun = resolveTradeDryRun(true);
  if (tradeDryRun.dryRun) closedLocks.push(dryRunLockMessage(tradeDryRun.source));
  if (!isSubmitArmed()) closedLocks.push("TRADE_SUBMIT_ENABLED is not true");
  const isCounter = offer.relatedTransactionId !== null;
  const unverified = unverifiedSubmitSelectors({ counter: isCounter });
  if (unverified.length > 0) {
    closedLocks.push(`selectors not yet verified: ${unverified.join(", ")}`);
  }
  if (isCounter && !espnApi.COUNTER_LINKAGE_VERIFIED) {
    closedLocks.push("ESPN counter linkage (Decline & Counter) not yet verified by a capture");
  }
  if (!approval) closedLocks.push("no approval for this offer");
  const live = closedLocks.length === 0;

  const record = {
    leagueId: offer.leagueId,
    season: Number(offer.seasonId),
    source,
    fromTeamId: offer.fromTeamId,
    toTeamId: offer.toTeamId,
    incomingPlayerIds: offer.incomingPlayerIds,
    outgoingPlayerIds: offer.outgoingPlayerIds,
    approvedBy: approval ? approval.approved_by : null,
    message: offer.message,
    relatedTransactionId: offer.relatedTransactionId,
    threadRootId: offer.threadRootId,
    // Score evidence for the reviewer. Only generated proposals are scored, and it is never part
    // of the offer_key: approval binds what the other manager receives, not our reasoning.
    ...(source === "proposal" && evaluation ? { evaluation } : {}),
    // The scan run that staged this offer, so the send it leads to can be shown as its child.
    ...(scanRunId ? { scanRunId } : {}),
  };

  logger.info(
    `${label} Offer ${offerKey} to team ${offer.toTeamId}: receive ${offer.incomingPlayerIds.join(",")} ` +
      `for ${offer.outgoingPlayerIds.join(",")} (${source})` +
      (live ? " — LIVE SUBMIT" : ` — dry fill (${closedLocks.join("; ")})`),
  );

  // Cheap redelivery check before launching Chromium. claimTradeSubmission repeats it atomically
  // right before the click, which is the check that actually guarantees once-only.
  if (live) {
    let existing;
    try {
      existing = await findTradeSubmission(offerKey);
    } catch (dbError) {
      throw withRetryDelay(
        new Error(`${label} Could not check execution_log for a prior submit: ${dbError.message}`, {
          cause: dbError,
        }),
      );
    }
    if (existing && existing.status === "submitted") {
      logger.info(`${label} Offer ${offerKey} was already submitted (row ${existing.id}). No-op.`);
      return { status: "already_submitted", offerKey, dryRun: false };
    }
    if (existing && existing.status === "submitting") {
      return reconcileStuckSubmission(existing, offer, { label, offerKey, providedSession });
    }
  }

  const ownsSession = !providedSession;
  let session = providedSession || null;
  let screenshotPath = null;
  let claim = null;
  let claimedAt = null;
  let clicked = false;
  // A live counter's decline: null before the click, "unknown" from the click until ESPN answers,
  // "sent" once it accepted. It can't be undone, so it changes how every later failure is recorded.
  let decline = null;
  // The decline write itself, and whether execution_log's decline_sent_at stamp failed to write.
  let declineWrite = null;
  let declineStampFailed = false;
  try {
    if (ownsSession) {
      session = (await createSessionFromStoredState()) ?? (await createAuthenticatedSession());
    }
    const { page, context } = session;

    // REST first: it's authoritative about who owns whom, and it supplies the names the DOM
    // fallback needs. A player who moved since the offer was drafted fails here, before any form.
    const rosters = await readRosters(context, {
      leagueId: offer.leagueId,
      seasonId: offer.seasonId,
      teamIds: [offer.toTeamId, offer.fromTeamId],
    });
    const theirs = rosters.get(offer.toTeamId);
    const ours = rosters.get(offer.fromTeamId);
    requireOnRoster(offer.incomingPlayerIds, theirs, offer.toTeamId);
    requireOnRoster(offer.outgoingPlayerIds, ours, offer.fromTeamId);

    const guard = await installWriteGuard(context);
    const names = { incoming: theirs.nameByPlayerId, outgoing: ours.nameByPlayerId };
    const counterLive = live && isCounter;
    if (counterLive) await requireCounteredOfferPending(context, offer, label);
    // For a live counter this fill is a rehearsal: every row must resolve and tick before the
    // irreversible decline. The counter itself is filled again after it.
    await fillTradeBuilder(page, offer, names, { sessionStartedAt: session.startedAt });

    const snapshotLabel = `trade-offer-${offerKey}`;
    screenshotPath = (await captureDebugSnapshot(page, snapshotLabel)) ?? null;

    if (!live) {
      const status = approval ? "submit_blocked" : "awaiting_approval";
      logger.info(`${label} Dry fill complete — ${status}. Nothing was sent.`);
      const recorded = await recordTradeOfferFill({
        ...record,
        offerKey,
        status,
        dryRun: true,
        screenshotPath,
        reasons: closedLocks,
      });
      if (status === "awaiting_approval") {
        if (recorded) await openOfferApproval({ scanRunId, offerKey, offer });
        await notify(tradeAwaitingApproval({ offerKey, offer, source }));
      }
      return {
        status,
        offerKey,
        dryRun: true,
        screenshotPath,
        messageAttached: false,
        closedLocks,
        blockedWrites: guard.blocked.length,
      };
    }

    // Claimed before the first write that can't be taken back: the decline for a counter, the
    // final click otherwise. Returns a result when another attempt already holds the key.
    const claimKey = async () => {
      claimedAt = Date.now();
      claim = await claimTradeSubmission(offerKey, { ...record, screenshotPath });
      if (claim.claimed) return null;
      if (claim.existing === "submitted") {
        logger.info(`${label} Offer ${offerKey} was submitted by a concurrent attempt. No-op.`);
        return { status: "already_submitted", offerKey, dryRun: false, screenshotPath };
      }
      throw new PermanentError(
        `${label} Offer ${offerKey} is already mid-submit elsewhere, outcome unconfirmed. ` +
          "Verify in ESPN before re-approving; not re-clicking.",
      );
    };

    if (counterLive) {
      const concurrent = await claimKey();
      if (concurrent) return concurrent;
      try {
        declineWrite = await declineForCounter(page, guard, offer, {
          label,
          trackingId,
          onClick: () => {
            decline = "unknown";
          },
        });
      } catch (declineError) {
        if (declineError.declineRefused) decline = null;
        throw declineError;
      }
      decline = "sent";
      if (!(await markCounterDeclineSent(claim.id))) {
        // The claim stays `submitting`, which the inbox already treats as a counter in flight; the
        // time is kept in the logs and the proposal's artifact instead.
        declineStampFailed = true;
        logger.error(`${label} Offer ${offer.relatedTransactionId} was declined for counter ${offerKey} at ${new Date().toISOString()}, but execution_log row ${claim.id} could not record it`);
      }
      logger.info(`${label} Declined offer ${offer.relatedTransactionId} for the counter; sending counter ${offerKey}.`);
      await fillTradeBuilder(page, offer, names, { sessionStartedAt: session.startedAt });
      await captureDebugSnapshot(page, `${snapshotLabel}-counter`);
    }

    await page.locator(SELECTORS.trade_continue_button).first().click();
    const submitButton = page.locator(SELECTORS.trade_submit_button).first();
    await submitButton.waitFor({ state: "visible", timeout: 10000 });
    const flowWrites = guard.blocked.filter(isTradeFlowWrite);
    if (flowWrites.length > 0) {
      const [first] = flowWrites;
      throw new PermanentError(
        `${label} ESPN attempted ${flowWrites.length} trade write(s) before the final submit ` +
          `(first: ${first.method} ${first.url}). The flow differs from what this module expects; refusing to submit.`,
      );
    }

    let messageAttached = false;
    if (offer.message) {
      const input = page.locator(SELECTORS.trade_message_input).first();
      if ((await input.count()) > 0) {
        await input.fill(offer.message);
        messageAttached = true;
      } else {
        logger.warn(`${label} No note field on the review screen; message not attached.`);
      }
    }

    if (!claim) {
      const concurrent = await claimKey();
      if (concurrent) return concurrent;
    }

    const responsePromise = page.waitForResponse(
      (response) => isTradeProposalResponse(response, offer),
      { timeout: SUBMIT_RESPONSE_TIMEOUT_MS },
    );
    // If the click itself throws, this promise is never awaited below; without a handler it would
    // reject later (timeout, or browser.close() in finally) as an unhandled rejection.
    responsePromise.catch(() => {});
    const submitted = (extra) => ({
      status: "submitted",
      offerKey,
      dryRun: false,
      screenshotPath,
      messageAttached,
      closedLocks: [],
      blockedWrites: 0,
      ...extra,
    });
    // The click's outcome wasn't observed. ESPN's pending trades are the read-side answer (#124):
    // an exact match is a confirmed submit; anything else stays 'submitting' for a human.
    const settleUnknown = async (detail) => {
      let found = null;
      let readNote = "and the offer is not among ESPN's pending trades";
      try {
        found = await findPendingOffer(context, offer, {
          claimedAt,
          comment: messageAttached ? offer.message : "",
        });
      } catch (readError) {
        readNote = `and the pending-trades read also failed (${readError.message})`;
      }
      if (!found) throw unknownOutcome(label, offerKey, `${detail}, ${readNote}`);
      await finalizeTradeSubmission(claim.id, "submitted", undefined, found.id);
      logger.info(
        `${label} Offer ${offerKey} confirmed pending in ESPN as transaction ${found.id} (${detail}).`,
      );
      return submitted({ confirmedBy: "pending_read", transactionId: found.id });
    };

    guard.allowWrites();
    clicked = true;
    try {
      await submitButton.click();
    } catch (clickError) {
      // The click may or may not have registered, so this is an unknown outcome, not a retry.
      return await settleUnknown(`the click itself failed (${clickError.message})`);
    }

    let response;
    try {
      response = await responsePromise;
    } catch (waitError) {
      return await settleUnknown(`saw no ESPN trade-proposal response (${waitError.message})`);
    }

    const text = await response.text().catch(() => "");
    const bodyMismatches = diffProposalBody(response.request().postData(), offer, messageAttached);
    if (bodyMismatches.length > 0) {
      logger.warn(
        `${label} ESPN's trade-proposal body differs from buildTradeProposalBody: ${bodyMismatches.join("; ")}`,
      );
    }
    // Every write seen after the guard lifted, alongside the transactions call itself, is the raw
    // material for replacing these clicks with a REST submit later (as submitLineup did).
    captureWriteArtifact({
      kind: "trade_proposal",
      trackingId,
      leagueId: offer.leagueId,
      teamId: offer.fromTeamId,
      url: response.url(),
      requestBody: response.request().postData(),
      bodyMismatches,
      responseStatus: response.status(),
      responseOk: response.ok(),
      responseBodySnippet: text.slice(0, ARTIFACT_RESPONSE_SNIPPET_CHARS),
      otherWrites: guard.allowed.filter((write) => write !== declineWrite),
      ...(declineWrite ? { declineWrite } : {}),
      ...(declineStampFailed ? { declineStampFailed } : {}),
    });

    if (!response.ok()) {
      const status = response.status();
      const detail = `ESPN answered HTTP ${status}: ${text.slice(0, ERROR_DETAIL_SNIPPET_CHARS)}`;
      // Only a 4xx (not 429) is a definite rejection. A 5xx or 429 might still have landed.
      if (status >= 400 && status < 500 && status !== 429) {
        const declined =
          decline === "sent" ? ` ESPN offer ${offer.relatedTransactionId} was already declined for this counter.` : "";
        const rejection = `${label} ESPN rejected offer ${offerKey}. ${detail}${declined}`;
        await finalizeTradeSubmission(claim.id, "failure", rejection);
        throw new PermanentError(rejection);
      }
      return await settleUnknown(detail);
    }

    // The response body's shape is unverified, so the transaction id comes from the pending list,
    // read with the same exact match that confirms an unknown outcome. Best-effort: an offer
    // recorded without an id is simply never reported to core, which releases it on its own clock.
    let transactionId;
    try {
      transactionId = (await findPendingOffer(context, offer, {
        claimedAt,
        comment: messageAttached ? offer.message : "",
      }))?.id;
    } catch (readError) {
      logger.warn(`${label} Offer ${offerKey} submitted, but its ESPN transaction id could not be read: ${readError.message}`);
    }
    await finalizeTradeSubmission(claim.id, "submitted", undefined, transactionId);
    await captureDebugSnapshot(page, `${snapshotLabel}-submitted`);
    logger.info(`${label} Offer ${offerKey} submitted to team ${offer.toTeamId}.`);
    return submitted({});
  } catch (error) {
    logger.error(
      `${label} Trade offer ${offerKey} failed${error.permanent ? " (permanent)" : ""}: ${error.message}`,
      { err: error, permanent: error.permanent === true },
    );
    // Written to the pod's disk, which is gone once the Job ends. A classified failure therefore
    // also keeps its evidence in the execution_log row below.
    if (session && session.page) {
      await captureDebugSnapshot(session.page, "trade-offer-failure");
    }
    if (claim && claim.claimed && !clicked && decline !== "unknown") {
      // Claimed but the offer itself was never clicked: definitely not sent, so free the key. A
      // counter whose decline went out says so, since the countered offer is gone for good.
      const reason =
        decline === "sent"
          ? `ESPN offer ${offer.relatedTransactionId} was already declined for this counter, but the counter was not sent: ${error.message}`
          : error.message;
      await finalizeTradeSubmission(claim.id, "failure", reason);
    } else if (!claim) {
      await recordTradeOfferFill({
        ...record,
        offerKey,
        status: "failure",
        dryRun: !live,
        errorMessage: error.message,
        ...(error.classification
          ? { failure: { classification: error.classification, ...error.capture } }
          : {}),
      });
    }
    throw withRetryDelay(error);
  } finally {
    if (ownsSession && session && session.browser) {
      await session.browser.close();
    }
  }
}

/**
 * "trade_submissions" queue entrypoint. The payload names the other team and both player lists.
 * League and our team come from ESPN_LEAGUE_ID / ESPN_TEAM_ID like every other bot:
 *
 *   { "tracking_id": "...", "season": 2026, "to_team_id": "3",
 *     "incoming_player_ids": ["4259545", "-16021"], "outgoing_player_ids": ["3139477"],
 *     "source": "counter_offer" | "proposal" | "manual", "message": "optional note",
 *     "related_transaction_id": "<incoming offer this counters, optional>",
 *     "thread_root_id": "<first offer of that counter chain, optional>",
 *     "approval": { "offer_key": "<computeOfferKey(offer)>", "approved_by": "conor" } }
 *
 * Without `approval` this is a dry fill. Use it to stage an offer and get its offer_key and a
 * screenshot to review. A staged counter keeps its link to the incoming thread but never changes
 * the inbox. Only a sent counter does: the inbox refresh reads ESPN's decline of the offer and this
 * row's related_transaction_id, and marks the offer countered.
 */
async function executeTradeSubmission(payload) {
  requirePlainObjectPayload(payload, "[Trade Builder]");
  const leagueId = process.env.ESPN_LEAGUE_ID;
  const teamId = process.env.ESPN_TEAM_ID;
  if (!leagueId) throw new PermanentError("[Trade Builder] ESPN_LEAGUE_ID is not set.");
  if (!teamId) throw new PermanentError("[Trade Builder] ESPN_TEAM_ID is not set.");

  const { season, to_team_id: toTeamId, approval, message } = payload;
  if (!Number.isInteger(season)) {
    throw new PermanentError("[Trade Builder] season must be an integer.");
  }
  if (
    (typeof toTeamId !== "string" && typeof toTeamId !== "number") ||
    String(toTeamId).trim() === ""
  ) {
    throw new PermanentError("[Trade Builder] to_team_id must be a non-empty team id.");
  }
  if (approval !== undefined && (approval === null || typeof approval !== "object" || Array.isArray(approval))) {
    throw new PermanentError("[Trade Builder] approval must be an object when present.");
  }
  if (message !== undefined && typeof message !== "string") {
    throw new PermanentError("[Trade Builder] message must be a string when present.");
  }

  return submitTradeOffer(
    {
      leagueId,
      seasonId: String(season),
      fromTeamId: teamId,
      toTeamId: String(toTeamId),
      incomingPlayerIds: payload.incoming_player_ids,
      outgoingPlayerIds: payload.outgoing_player_ids,
      message,
      relatedTransactionId: payload.related_transaction_id,
      threadRootId: payload.thread_root_id,
    },
    {
      approval,
      source: payload.source ?? "manual",
      trackingId: payload.tracking_id ?? "no-tracking-id",
    },
  );
}

// core's offer routes take the same form: a lowercase sha256 hex digest.
const OFFER_KEY_PATTERN = /^[0-9a-f]{64}$/;

function requireOfferKey(raw) {
  if (typeof raw !== "string" || !OFFER_KEY_PATTERN.test(raw)) {
    throw new PermanentError("[Trade Builder] --offer-key must be a 64-character lowercase hex offer_key.");
  }
  return raw;
}

/** Throws unless core lists the offer as approved by a person. */
function requireApprovedOffer(offer, offerKey) {
  if (!offer) {
    throw new PermanentError(`[Trade Builder] Core has no offer ${offerKey}; nothing sent.`);
  }
  if (!APPROVED_OFFER_STATUSES.includes(offer.status)) {
    throw new PermanentError(
      `[Trade Builder] Offer ${offerKey} is ${offer.status}, not approved; nothing sent.`,
    );
  }
  if (typeof offer.approval?.approved_by !== "string" || offer.approval.approved_by.trim() === "") {
    throw new PermanentError(`[Trade Builder] Offer ${offerKey} has no recorded approver; nothing sent.`);
  }
}

/**
 * The trade_submissions payload core's approve route publishes for this offer, rebuilt from core's
 * offer list. The approval names the requested key, so submitTradeOffer's offer_key recompute still
 * refuses an offer whose stored fields don't hash to it.
 */
function submissionPayload(offer, offerKey) {
  const payload = {
    tracking_id: offer.approval.tracking_id,
    season: offer.season,
    to_team_id: offer.to_team_id,
    incoming_player_ids: offer.incoming_player_ids,
    outgoing_player_ids: offer.outgoing_player_ids,
    source: offer.source,
    approval: { offer_key: offerKey, approved_by: offer.approval.approved_by },
  };
  for (const field of ["message", "related_transaction_id", "thread_root_id"]) {
    if (offer[field] !== undefined && offer[field] !== null) payload[field] = offer[field];
  }
  return payload;
}

/**
 * The trade-submit launcher job's entrypoint: sends the offer a person approved, by key. Reads it
 * from core, refuses anything not approved, and otherwise runs the same submit path as a
 * trade_submissions message. Once the league's trade deadline has passed it sends nothing and
 * ends the run with a recorded skip.
 */
async function executeApprovedOffer(
  rawOfferKey,
  { fetchOffer = fetchOfferByKey, readDeadline = readTradeDeadline, now = new Date() } = {},
) {
  const offerKey = requireOfferKey(rawOfferKey);
  addSummary({ offerKey });
  // Past the deadline ESPN's builder has no rows, so end the run cleanly before any ESPN request.
  // A missing league id is left for the submit path to reject.
  const leagueId = process.env.ESPN_LEAGUE_ID;
  const season = process.env.CURRENT_YEAR || DEFAULT_SEASON;
  const pastDeadline = leagueId && (await skipPastTradeDeadline({ leagueId, season, now, readDeadline }));
  if (pastDeadline) return { ...pastDeadline, offerKey };
  const offer = await fetchOffer(offerKey);
  requireApprovedOffer(offer, offerKey);
  return executeTradeSubmission(submissionPayload(offer, offerKey));
}

const NODE_CLI_ARGUMENT_OFFSET = 2;
const CLI_MODE_INDEX = 0;
const CLI_OFFER_KEY_INDEX = 1;
const OFFER_KEY_ARGUMENT_COUNT = 2;
const PAYLOAD_ARGUMENT_COUNT = 1;
const EXIT_FAILURE = 1;

const USAGE =
  "Usage: node src/bots/trade_builder.js --offer-key <offer_key>\n" +
  "   or: node src/bots/trade_builder.js '<trade_submissions JSON payload>'\n" +
  "Dry fill (TRADE_DRY_RUN and DRY_RUN unset = no submit): ESPN_LEAGUE_ID=1234567890 ESPN_TEAM_ID=8 \\\n" +
  "  node src/bots/trade_builder.js \\\n" +
  `  '{"season":2026,"to_team_id":"3","incoming_player_ids":["4259545"],"outgoing_player_ids":["3139477"]}'`;

function isOfferKeyCommand(args) {
  return args[CLI_MODE_INDEX] === "--offer-key" && args.length === OFFER_KEY_ARGUMENT_COUNT;
}

/** The run's tracking id and handler for `--offer-key <key>` or a JSON payload; null for a bad command line. */
function cliCommand(args) {
  if (isOfferKeyCommand(args)) {
    return { trackingId: crypto.randomUUID(), run: () => executeApprovedOffer(args[CLI_OFFER_KEY_INDEX]) };
  }
  if (args.length !== PAYLOAD_ARGUMENT_COUNT || args[CLI_MODE_INDEX].startsWith("--")) return null;
  const payload = JSON.parse(args[CLI_MODE_INDEX]);
  return { trackingId: payload.tracking_id || crypto.randomUUID(), run: () => executeTradeSubmission(payload) };
}

async function main(args = process.argv.slice(NODE_CLI_ARGUMENT_OFFSET)) {
  const command = cliCommand(args);
  if (!command) throw new Error(USAGE);
  return withInstrumentation("trade_builder", { trackingId: command.trackingId }, command.run);
}

if (require.main === module) {
  main()
    .then((result) => logger.info(`[Trade Builder] Result: ${JSON.stringify(result)}`))
    .catch(async (error) => {
      logger.error(`[Trade Builder] Run failed: ${error.message}`, { err: error });
      const { shutdownTelemetry } = require("../telemetry/init");
      try {
        await shutdownTelemetry();
      } finally {
        process.exit(EXIT_FAILURE);
      }
    });
}

module.exports = {
  TRADE_SUBMIT_SELECTOR_KEYS,
  TRADE_COUNTER_SELECTOR_KEYS,
  buildTradeReviewUrl,
  isCounterDeclineRequest,
  normalizeTradeOffer,
  computeOfferKey,
  buildTradeBuilderUrl,
  installWriteGuard,
  isTradeProposalResponse,
  fillTradeBuilder,
  submitTradeOffer,
  executeTradeSubmission,
  executeApprovedOffer,
  main,
};
