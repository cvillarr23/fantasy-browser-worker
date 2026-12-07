jest.mock("../../src/bots/trade_proposal", () => ({
  generateTradeProposal: jest.fn(),
}));
jest.mock("../../src/telemetry/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../../src/db/run_log", () => ({
  addSummary: jest.fn(),
  supersedeApprovals: jest.fn(async () => 1),
  triggerFromEnv: jest.fn(() => ({ triggerType: process.env.RUN_TRIGGER || "schedule", trigger: {} })),
}));
const { logger } = require("../../src/telemetry/logger");
const { addSummary, supersedeApprovals } = require("../../src/db/run_log");
const {
  resolvePeriod,
  runTradeScan,
  claimScan,
  retireReplacedProposals,
  main,
} = require("../../src/bots/trade_scan");
const state = { season_type: "regular", season: "2026", week: 4 };
const now = new Date("2026-10-04T12:00:00Z");
let deps;
beforeEach(() => {
  process.env.RUN_TRIGGER = "schedule";
  process.env.ESPN_LEAGUE_ID = "123";
  process.env.ESPN_TEAM_ID = "7";
  deps = {
    now,
    readState: jest.fn().mockResolvedValue(state),
    claim: jest.fn().mockResolvedValue(true),
    release: jest.fn().mockResolvedValue(undefined),
    retire: jest.fn().mockResolvedValue(0),
    generate: jest.fn().mockResolvedValue({ status: "no_target" }),
    refreshInbox: jest.fn().mockResolvedValue({ status: "refreshed", openOfferTeamIds: [] }),
    readDeadline: jest.fn().mockResolvedValue(null),
    pool: {},
  };
});
test("derives regular week and prior season in January", () => {
  expect(resolvePeriod(state, now)).toEqual({ season: 2026, week: 4 });
  expect(resolvePeriod({ ...state, week: 18 }, new Date("2027-01-06"))).toEqual(
    { season: 2026, week: 18 },
  );
});
test.each(["pre", "post", "off"])("quiet in %s season", async (season_type) => {
  deps.readState.mockResolvedValue({ ...state, season_type });
  expect(await runTradeScan({ stage: true }, deps)).toEqual({
    status: "off_season",
  });
  expect(deps.claim).not.toHaveBeenCalled();
  expect(deps.generate).not.toHaveBeenCalled();
});
test("quiet on week zero and stale spring state", () => {
  expect(resolvePeriod({ ...state, week: 0 }, now)).toBeNull();
  expect(resolvePeriod(state, new Date("2027-05-01"))).toBeNull();
});
test.each([
  null,
  {},
  { ...state, week: 19 },
  { ...state, week: "4" },
  { ...state, season: "2025" },
])("rejects malformed/stale state %j", (input) => {
  expect(() => resolvePeriod(input, now)).toThrow();
});
test("default manual check has no claims or generation", async () => {
  expect(await runTradeScan({}, deps)).toMatchObject({
    status: "check_only",
    season: 2026,
    week: 4,
  });
  expect(deps.claim).not.toHaveBeenCalled();
  expect(deps.generate).not.toHaveBeenCalled();
});
test("rejects unknown CLI flags before doing work", async () => {
  await expect(main(["--approved"])).rejects.toThrow("Usage");
});
test("state errors fail closed", async () => {
  deps.readState.mockRejectedValue(new Error("timeout"));
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow("timeout");
  expect(deps.claim).not.toHaveBeenCalled();
});
test("missing ESPN config fails before claim", async () => {
  delete process.env.ESPN_TEAM_ID;
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow(
    "positive ids",
  );
  expect(deps.claim).not.toHaveBeenCalled();
});
test("duplicate run never generates", async () => {
  deps.claim.mockResolvedValue(false);
  expect(await runTradeScan({ stage: true }, deps)).toMatchObject({
    status: "duplicate",
  });
  expect(deps.generate).not.toHaveBeenCalled();
});
test("manual scan proceeds when today's scheduled claim already exists", async () => {
  process.env.RUN_TRIGGER = "manual";
  deps.claim.mockResolvedValue(false);
  expect((await runTradeScan({ stage: true }, deps)).status).toBe("no_target");
  expect(deps.claim).not.toHaveBeenCalled();
  expect(deps.release).not.toHaveBeenCalled();
  expect(deps.generate).toHaveBeenCalledTimes(1);
});
describe("trade deadline", () => {
  test("a past deadline skips before the claim, inbox refresh and generation", async () => {
    deps.readDeadline.mockResolvedValue("2026-10-02T17:00:00+00:00");
    const result = await runTradeScan({ stage: true }, deps);
    expect(result).toMatchObject({
      status: "past_trade_deadline",
      skipped: "past_trade_deadline",
      trade_deadline: "2026-10-02T17:00:00+00:00",
      season: 2026,
      week: 4,
    });
    expect(deps.readDeadline).toHaveBeenCalledWith("123", 2026, { pool: deps.pool });
    expect(addSummary).toHaveBeenCalledWith({ skipped: "past_trade_deadline", trade_deadline: "2026-10-02T17:00:00+00:00" });
    expect(deps.claim).not.toHaveBeenCalled();
    expect(deps.refreshInbox).not.toHaveBeenCalled();
    expect(deps.generate).not.toHaveBeenCalled();
  });
  test.each([
    ["a future deadline", "2026-12-02T17:00:00+00:00"],
    ["no deadline", null],
  ])("%s scans as before", async (_label, deadline) => {
    deps.readDeadline.mockResolvedValue(deadline);
    expect((await runTradeScan({ stage: true }, deps)).status).toBe("no_target");
    expect(deps.claim).toHaveBeenCalledTimes(1);
    expect(deps.generate).toHaveBeenCalledTimes(1);
  });
  test("an unreadable deadline scans as before", async () => {
    deps.readDeadline.mockRejectedValue(new Error("db down"));
    expect((await runTradeScan({ stage: true }, deps)).status).toBe("no_target");
    expect(deps.generate).toHaveBeenCalledTimes(1);
  });
  test("--check never reads the deadline", async () => {
    await runTradeScan({ stage: false }, deps);
    expect(deps.readDeadline).not.toHaveBeenCalled();
  });
});
test("scheduled scan is refused when today's claim already exists", async () => {
  deps.claim.mockResolvedValue(false);
  expect((await runTradeScan({ stage: true }, deps)).status).toBe("duplicate");
  expect(deps.claim).toHaveBeenCalledTimes(1);
  expect(deps.generate).not.toHaveBeenCalled();
});
test("claims once and forwards only period/tracking, never approval", async () => {
  await runTradeScan({ stage: true, trackingId: "scan", approved: true }, deps);
  expect(deps.claim).toHaveBeenCalledWith(
    deps.pool,
    "trade-scan:123:7:2026-10-04",
    "scan",
  );
  expect(deps.generate).toHaveBeenCalledWith({
    season: 2026,
    week: 4,
    tracking_id: "scan",
  });
});
test("passes its own run id on, so each staged offer records the scan that made it", async () => {
  const { runWithContext } = require("../../src/telemetry/context");
  await runWithContext({ runId: "scan-run-1" }, () => runTradeScan({ stage: true, trackingId: "scan" }, deps));
  expect(deps.generate).toHaveBeenCalledWith({ season: 2026, week: 4, tracking_id: "scan", scan_run_id: "scan-run-1" });
});
test("claim failure prevents generation", async () => {
  deps.claim.mockRejectedValue(new Error("database unavailable"));
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow(
    "database unavailable",
  );
  expect(deps.generate).not.toHaveBeenCalled();
});
test.each(["no_target", "no_offer"])("reports %s", async (status) => {
  deps.generate.mockResolvedValue({ status });
  expect(await runTradeScan({ stage: true }, deps)).toMatchObject({ status });
});
test("a no_offer reason is reported with the scan result", async () => {
  deps.generate.mockResolvedValue({ status: "no_offer", reason: "no_useful_offer", rejections: [] });
  expect(await runTradeScan({ stage: true }, deps)).toMatchObject({
    status: "no_offer",
    reason: "no_useful_offer",
  });
});
test("every offer failing to stage fails the job without retrying generation", async () => {
  deps.generate.mockResolvedValue({
    target: { team_id: "3" },
    submission: { status: "fill_failed", error: "DOM", classification: "fill_error" },
  });
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow("DOM");
  expect(deps.generate).toHaveBeenCalledTimes(1);
  expect(deps.claim).toHaveBeenCalledTimes(1);
});
test("a scan that fails without staging anything releases its claim", async () => {
  deps.generate.mockRejectedValue(new Error("ESPN down"));
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow("ESPN down");
  expect(deps.release).toHaveBeenCalledWith(deps.pool, "trade-scan:123:7:2026-10-04");
});
test("every offer failing to stage releases the claim", async () => {
  deps.generate.mockResolvedValue({
    target: { team_id: "3" },
    submission: { status: "fill_failed", error: "DOM", classification: "fill_error" },
  });
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow("DOM");
  expect(deps.release).toHaveBeenCalledTimes(1);
});
test("a release failure does not mask the scan error", async () => {
  deps.generate.mockRejectedValue(new Error("ESPN down"));
  deps.release.mockRejectedValue(new Error("db gone"));
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow("ESPN down");
});
test("a duplicate scan never releases the existing claim", async () => {
  deps.claim.mockResolvedValue(false);
  await runTradeScan({ stage: true }, deps);
  expect(deps.release).not.toHaveBeenCalled();
});
test("a scan that staged an offer keeps its claim even if later work throws", async () => {
  deps.generate.mockResolvedValue({
    offers: [stagedOffer("6"), failedOffer("3")],
    submission: { status: "awaiting_approval" },
  });
  await runTradeScan({ stage: true }, deps);
  expect(deps.release).not.toHaveBeenCalled();
});
const stagedOffer = (teamId) => ({ target: { team_id: teamId }, submission: { status: "awaiting_approval" } });
const failedOffer = (teamId, extra = {}) => ({
  target: { team_id: teamId },
  submission: { status: "fill_failed", error: `team ${teamId} DOM`, classification: "fill_error", ...extra },
});
test("a failure on one offer is a partial success with counts, a warning and a run summary", async () => {
  const offers = [failedOffer("3", { classification: "espn_selection_rejected", reason: "Player is locked" }), failedOffer("10"), stagedOffer("6")];
  deps.generate.mockResolvedValue({ ...offers[2], offers });
  const result = await runTradeScan({ stage: true }, deps);
  expect(result).toMatchObject({
    status: "proposal",
    offersStaged: 1,
    offersFailed: 2,
    failures: [
      { team_id: "3", classification: "espn_selection_rejected", reason: "Player is locked" },
      { team_id: "10", classification: "fill_error", reason: "team 10 DOM" },
    ],
  });
  expect(logger.warn).toHaveBeenCalledWith(
    "[Trade Scan] An offer could not be staged; continuing with the rest",
    expect.objectContaining({ team_id: "3", classification: "espn_selection_rejected" }),
  );
  expect(addSummary).toHaveBeenCalledWith(expect.objectContaining({ offersStaged: 1, offersFailed: 2 }));
});
test("all offers failing names every team in the error", async () => {
  const offers = [failedOffer("3"), failedOffer("10")];
  deps.generate.mockResolvedValue({ ...offers[0], offers });
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow(/team 3: team 3 DOM; team 10: team 10 DOM/);
});
test("staged offers report zero failures", async () => {
  deps.generate.mockResolvedValue({ ...stagedOffer("3"), offers: [stagedOffer("3"), stagedOffer("6")] });
  const result = await runTradeScan({ stage: true }, deps);
  expect(result).toMatchObject({ offersStaged: 2, offersFailed: 0 });
  expect(result).not.toHaveProperty("failures");
});
test("generation failure is not retried", async () => {
  deps.generate.mockRejectedValue(new Error("LLM"));
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow("LLM");
  expect(deps.generate).toHaveBeenCalledTimes(1);
});
test.each([
  ["a staged batch", { offers: [stagedOffer("3")], submission: { status: "awaiting_approval" } }],
  ["no offer", { status: "no_offer", reason: "no_useful_offer" }],
])("a scan that finishes with %s retires the earlier unapproved proposals", async (_, generated) => {
  deps.generate.mockResolvedValue(generated);
  deps.retire.mockResolvedValue(2);
  const result = await runTradeScan({ stage: true, trackingId: "scan-1" }, deps);
  expect(deps.retire).toHaveBeenCalledWith(deps.pool, {
    leagueId: "123", season: 2026, fromTeamId: "7", before: now, trackingId: "scan-1",
  });
  expect(result.proposalsRetired).toBe(2);
  expect(addSummary).toHaveBeenCalledWith({ proposalsRetired: 2 });
});
test.each([
  ["generation throws", (d) => d.generate.mockRejectedValue(new Error("ESPN down"))],
  ["every offer fails to stage", (d) => d.generate.mockResolvedValue(failedOffer("3"))],
])("a scan where %s keeps the earlier proposals", async (_, arrange) => {
  arrange(deps);
  await expect(runTradeScan({ stage: true }, deps)).rejects.toThrow();
  expect(deps.retire).not.toHaveBeenCalled();
});
test("a duplicate scan retires nothing", async () => {
  deps.claim.mockResolvedValue(false);
  await runTradeScan({ stage: true }, deps);
  expect(deps.retire).not.toHaveBeenCalled();
});
test("a retire failure is a warning, not a failed scan", async () => {
  deps.generate.mockResolvedValue({ offers: [stagedOffer("3")], submission: { status: "awaiting_approval" } });
  deps.retire.mockRejectedValue(new Error("db gone"));
  const result = await runTradeScan({ stage: true }, deps);
  expect(result).toMatchObject({ offersStaged: 1, proposalsRetired: 0 });
  expect(logger.warn).toHaveBeenCalledWith(
    "[Trade Scan] Could not retire the previous scan's proposals", expect.anything());
});
describe("retireReplacedProposals", () => {
  const before = new Date("2026-10-04T12:00:00Z");
  const scope = { leagueId: "123", season: 2026, fromTeamId: 7, before, trackingId: "scan-1" };
  const fakePool = (updatedCounts) => {
    const clients = updatedCounts.map((rowCount) => ({
      query: jest.fn(async (sql) => (sql.startsWith("UPDATE") ? { rowCount } : {})),
      release: jest.fn(),
    }));
    const keys = updatedCounts.map((_, i) => ({ offer_key: `key-${i}` }));
    return {
      clients,
      query: jest.fn().mockResolvedValue({ rows: keys }),
      connect: jest.fn().mockImplementation(async () => clients.shift()),
    };
  };

  test("dismisses each earlier proposal under its offer lock and counts only real updates", async () => {
    const pool = fakePool([1, 0]);
    const [first, second] = pool.clients;
    expect(await retireReplacedProposals(pool, scope)).toBe(1);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("'proposal'"), ["123", 2026, "7", before]);
    const sql = first.query.mock.calls.map(([q]) => q);
    expect(sql[0]).toBe("BEGIN");
    expect(first.query.mock.calls[1]).toEqual(["SELECT pg_advisory_xact_lock(hashtext($1))", ["key-0"]]);
    expect(sql[2]).toContain("status = 'dismissed'");
    expect(sql[2]).toContain("NOT EXISTS");
    expect(sql.at(-1)).toBe("COMMIT");
    const [, , audit] = first.query.mock.calls[2][1];
    expect(JSON.parse(audit)).toMatchObject({ reason: "replaced_by_scan", tracking_id: "scan-1" });
    expect(second.release).toHaveBeenCalled();
    // Only the dismissed key's earlier approvals are superseded, inside its transaction.
    expect(supersedeApprovals.mock.calls).toEqual([[first, "key-0", before]]);
    expect(supersedeApprovals.mock.invocationCallOrder[0]).toBeLessThan(
      first.query.mock.invocationCallOrder.at(-1),
    );
  });

  test("rolls back and releases the client when an update fails", async () => {
    const client = { query: jest.fn(async (sql) => { if (sql.startsWith("UPDATE")) throw new Error("boom"); return {}; }), release: jest.fn() };
    const pool = { query: jest.fn().mockResolvedValue({ rows: [{ offer_key: "k" }] }), connect: jest.fn().mockResolvedValue(client) };
    await expect(retireReplacedProposals(pool, scope)).rejects.toThrow("boom");
    expect(client.query).toHaveBeenCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalled();
  });
});
test.each([0, 1])(
  "transaction serializes durable claim; existing rows=%i",
  async (rowCount) => {
    const client = {
      query: jest.fn().mockResolvedValue({ rowCount }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn().mockResolvedValue(client) };
    expect(await claimScan(pool, "key", "trace")).toBe(rowCount === 0);
    const sql = client.query.mock.calls.map(([q]) => q);
    expect(sql[0]).toBe("BEGIN");
    expect(sql[1]).toContain("pg_advisory_xact_lock");
    expect(sql[2]).toContain("SELECT 1 FROM execution_log");
    expect(sql.some((q) => q.startsWith("INSERT"))).toBe(rowCount === 0);
    expect(sql.at(-1)).toBe("COMMIT");
    expect(client.release).toHaveBeenCalled();
  },
);
test("claim rolls back and releases on DB errors", async () => {
  const client = {
    query: jest
      .fn()
      .mockResolvedValue({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("DB")),
    release: jest.fn(),
  };
  await expect(
    claimScan({ connect: async () => client }, "key", "trace"),
  ).rejects.toThrow("DB");
  expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(client.release).toHaveBeenCalled();
});

test("CLI check emits structured status through the repository logger", async () => {
  const savedFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ season_type: "pre" }),
  });
  try {
    await main(["--check"]);
    expect(
      require("../../src/telemetry/logger").logger.info,
    ).toHaveBeenLastCalledWith(
      "[Trade Scan] Completed",
      expect.objectContaining({
        status: "off_season",
        trackingId: expect.any(String),
      }),
    );
  } finally {
    global.fetch = savedFetch;
  }
});

test("Wednesday and Friday run independently; same-day repeats are suppressed", async () => {
  const claims = new Set();
  deps.claim.mockImplementation(async (_pool, key) => {
    if (claims.has(key)) return false;
    claims.add(key);
    return true;
  });
  deps.now = new Date("2026-10-07T18:00:00Z");
  expect((await runTradeScan({ stage: true }, deps)).status).toBe("no_target");
  deps.now = new Date("2026-10-08T01:00:00Z"); // still Wednesday in Chicago
  expect((await runTradeScan({ stage: true }, deps)).status).toBe("duplicate");
  deps.now = new Date("2026-10-09T18:00:00Z");
  expect((await runTradeScan({ stage: true }, deps)).status).toBe("no_target");
  expect(deps.generate).toHaveBeenCalledTimes(2);
});
test.each([
  ["2026-10-08T04:59:59Z", "2026-10-07"],
  ["2026-10-08T05:00:00Z", "2026-10-08"],
  ["2026-11-05T05:59:59Z", "2026-11-04"],
  ["2026-11-05T06:00:00Z", "2026-11-05"],
])("claim date respects Chicago midnight and DST at %s", async (time, date) => {
  deps.now = new Date(time);
  expect((await runTradeScan({}, deps)).scanKey).toBe(
    `trade-scan:123:7:${date}`,
  );
});
test("NFL week metadata changes do not bypass the daily claim key", async () => {
  const first = await runTradeScan({}, deps);
  deps.readState.mockResolvedValue({ ...state, week: 5 });
  const second = await runTradeScan({}, deps);
  expect(second.scanKey).toBe(first.scanKey);
});
test("refreshes the inbox before generating and skips teams with an offer to us", async () => {
  deps.refreshInbox.mockResolvedValue({ status: "refreshed", openOfferTeamIds: ["3", "5"] });
  await runTradeScan({ stage: true, trackingId: "scan" }, deps);
  expect(deps.refreshInbox).toHaveBeenCalledWith({ persist: true });
  expect(deps.generate).toHaveBeenCalledWith({
    season: 2026,
    week: 4,
    tracking_id: "scan",
    exclude_team_ids: ["3", "5"],
  });
});
test("an inbox refresh failure does not stop the scan", async () => {
  deps.refreshInbox.mockRejectedValue(new Error("ESPN down"));
  await runTradeScan({ stage: true, trackingId: "scan" }, deps);
  expect(deps.generate).toHaveBeenCalledWith({ season: 2026, week: 4, tracking_id: "scan" });
});
test("a duplicate or check-only scan does not refresh the inbox", async () => {
  await runTradeScan({}, deps);
  deps.claim.mockResolvedValue(false);
  await runTradeScan({ stage: true }, deps);
  expect(deps.refreshInbox).not.toHaveBeenCalled();
});

test("packages skipped as already staged are reported and are not failures", async () => {
  const skipped = [{ team_id: "3", reason: "already_staged", incoming_player_ids: ["300"], outgoing_player_ids: ["101"] }];
  deps.generate.mockResolvedValue({ status: "no_offer", reason: "already_staged", skipped });
  const result = await runTradeScan({ stage: true }, deps);
  expect(result).toMatchObject({ status: "no_offer", reason: "already_staged", offersStaged: 0, offersFailed: 0 });
  expect(addSummary).toHaveBeenCalledWith(expect.objectContaining({ skippedPackages: skipped }));
});
