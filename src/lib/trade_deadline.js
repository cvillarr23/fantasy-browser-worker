const { Pool } = require("pg");
const { logger } = require("../telemetry/logger");
const { addSummary } = require("../db/run_log");

const DEADLINE_POOL_MAX_CONNECTIONS = 1;
const DEADLINE_DB_TIMEOUT_MS = 10_000;
const PAST_TRADE_DEADLINE = "past_trade_deadline";

const TRADE_DEADLINE_SQL =
  "SELECT playoff_settings->>'trade_deadline' AS trade_deadline FROM league_settings WHERE league_id = $1 AND season = $2";

/**
 * The league's trade deadline for `season` as core stored it (ISO-8601 UTC string), or null when
 * there is no row for that season or no deadline. The row is overwritten each season, so a stale
 * season's row (before the new season's first sync) must not stand in. Uses `pool` when given,
 * else a short-lived one.
 */
async function readTradeDeadline(leagueId, season, { pool } = {}) {
  const ownedPool = pool
    ? null
    : new Pool({
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        max: DEADLINE_POOL_MAX_CONNECTIONS,
        connectionTimeoutMillis: DEADLINE_DB_TIMEOUT_MS,
        statement_timeout: DEADLINE_DB_TIMEOUT_MS,
      });
  try {
    const { rows } = await (pool || ownedPool).query(TRADE_DEADLINE_SQL, [String(leagueId), Number(season)]);
    return rows[0]?.trade_deadline || null;
  } finally {
    if (ownedPool) await ownedPool.end();
  }
}

/** True only for a parseable deadline strictly before `now`; null or garbage means unknown. */
function pastTradeDeadline(deadline, now = new Date()) {
  if (!deadline) return false;
  const deadlineMs = Date.parse(deadline);
  return Number.isFinite(deadlineMs) && deadlineMs < now.getTime();
}

/**
 * Null when trading is still open or the deadline is unknown, else the skip result a trade job
 * returns before touching ESPN. The skip is recorded on the run's summary; the run itself ends
 * as a success, which the launcher's failure alerts ignore. An unreadable deadline fails open:
 * the job behaves as it did before the deadline check existed.
 */
async function skipPastTradeDeadline({ leagueId, season, now = new Date(), readDeadline = readTradeDeadline, pool } = {}) {
  let deadline;
  try {
    deadline = await readDeadline(leagueId, season, { pool });
  } catch (error) {
    logger.warn("[Trade Deadline] Could not read the trade deadline; continuing without the check", { err: error });
    return null;
  }
  if (!pastTradeDeadline(deadline, now)) return null;
  logger.info("[Trade Deadline] The trade deadline has passed; skipping without contacting ESPN", {
    tradeDeadline: deadline,
  });
  addSummary({ skipped: PAST_TRADE_DEADLINE, trade_deadline: deadline });
  return { status: PAST_TRADE_DEADLINE, skipped: PAST_TRADE_DEADLINE, trade_deadline: deadline };
}

module.exports = { PAST_TRADE_DEADLINE, readTradeDeadline, pastTradeDeadline, skipPastTradeDeadline };
