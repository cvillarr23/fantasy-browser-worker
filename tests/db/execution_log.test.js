jest.mock("../../src/db/activity", () => ({ event: jest.fn().mockResolvedValue(undefined) }));
jest.mock("pg", () => ({
  Pool: jest.fn().mockImplementation(() => ({
    query: jest.fn(),
    connect: jest.fn(),
    on: jest.fn(),
  })),
}));

const { Pool } = require("pg");
const {
  findTradeSubmission,
  claimTradeSubmission,
  finalizeTradeSubmission,
  markCounterDeclineSent,
  findCounterLinks,
  findSubmittedTransactionIds,
  recordTradeOfferFill,
  findTradeResponse,
  recordTradeResponseOutcome,
  recordTradeResponseBlocked,
} = require("../../src/db/execution_log");
const activity = require("../../src/db/activity");

// Captured at file-evaluation time: Pool is constructed once at module load, and clearMocks would
// wipe Pool.mock.results before any beforeEach could read it (same as llm_async_queue.test.js).
const pool = Pool.mock.results[0].value;

const OFFER_KEY = "a".repeat(64);
const ROW = {
  leagueId: "1234567890",
  season: 2026,
  source: "counter_offer",
  fromTeamId: "8",
  toTeamId: "3",
  incomingPlayerIds: ["4259545", "-16021"],
  outgoingPlayerIds: ["3139477"],
  approvedBy: "conor",
};

function fakeClient(responses) {
  const client = {
    query: jest.fn(async (sql) => {
      for (const [pattern, result] of responses) {
        if (pattern.test(sql)) {
          if (result instanceof Error) throw result;
          return result;
        }
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);
  return client;
}

const statements = (client) => client.query.mock.calls.map(([sql]) => sql.trim());

describe("claimTradeSubmission", () => {
  it("takes an advisory lock on the offer key and inserts a submitting row when none exists", async () => {
    const client = fakeClient([[/INSERT INTO execution_log/, { rows: [{ id: 11 }] }]]);

    await expect(claimTradeSubmission(OFFER_KEY, ROW)).resolves.toEqual({ claimed: true, id: 11 });

    const sqls = statements(client);
    expect(sqls).toHaveLength(5);
    expect(sqls[0]).toBe("BEGIN");
    expect(sqls[1]).toMatch(/pg_advisory_xact_lock\(hashtext\(\$1\)\)/);
    expect(sqls[2]).toMatch(/^SELECT id, status/);
    expect(sqls[3]).toMatch(/^INSERT INTO execution_log/);
    expect(sqls[4]).toBe("COMMIT");
    expect(client.query.mock.calls[1][1]).toEqual([OFFER_KEY]);
    const [insertSql, insertParams] = client.query.mock.calls[3];
    expect(insertSql).toMatch(/'submitting'/);
    expect(JSON.parse(insertParams.find((p) => typeof p === "string" && p.startsWith("{")))).toMatchObject({
      offer_key: OFFER_KEY,
      source: "counter_offer",
      to_team_id: "3",
      incoming_player_ids: ["4259545", "-16021"],
      approved_by: "conor",
    });
    expect(client.release).toHaveBeenCalled();
  });

  it("returns the existing status instead of inserting when the key is already claimed", async () => {
    const client = fakeClient([[/SELECT id, status/, { rows: [{ id: 3, status: "submitted" }] }]]);

    await expect(claimTradeSubmission(OFFER_KEY, ROW)).resolves.toEqual({
      claimed: false,
      existing: "submitted",
    });
    expect(client.query.mock.calls.some(([sql]) => /INSERT/.test(sql))).toBe(false);
  });

  it("rolls back, releases, and THROWS on a DB error — unlike the best-effort writers", async () => {
    const client = fakeClient([[/INSERT INTO execution_log/, new Error("disk full")]]);

    await expect(claimTradeSubmission(OFFER_KEY, ROW)).rejects.toThrow(/disk full/);
    expect(client.query.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });
});

describe("findTradeSubmission", () => {
  it("returns the submitted row ahead of a submitting one for the same key", async () => {
    pool.query.mockResolvedValue({ rows: [{ id: 5, status: "submitted" }] });

    await expect(findTradeSubmission(OFFER_KEY)).resolves.toEqual({ id: 5, status: "submitted" });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/counter_offer->>'offer_key' = \$1/);
    expect(sql).toMatch(/status IN \('submitting', 'submitted'\)/);
    expect(params).toEqual([OFFER_KEY]);
  });

  it("returns null when there is no claim", async () => {
    pool.query.mockResolvedValue({ rows: [] });
    await expect(findTradeSubmission(OFFER_KEY)).resolves.toBeNull();
  });

  it("throws on a DB error, so the caller fails closed instead of assuming no claim", async () => {
    pool.query.mockRejectedValue(new Error("connection refused"));
    await expect(findTradeSubmission(OFFER_KEY)).rejects.toThrow(/connection refused/);
  });
});

describe("finalizeTradeSubmission", () => {
  it("updates the claimed row by id", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    await finalizeTradeSubmission(11, "submitted");
    expect(pool.query).toHaveBeenCalledWith(expect.stringMatching(/UPDATE execution_log/), [11, "submitted", null, null]);
  });

  it("keeps the ESPN transaction id as a string when it is known", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    await finalizeTradeSubmission(11, "submitted", undefined, 4242);
    expect(pool.query).toHaveBeenCalledWith(expect.stringMatching(/espn_transaction_id/), [11, "submitted", null, "4242"]);
  });

  it("never throws: a stale submitting row fails closed on redelivery anyway", async () => {
    pool.query.mockRejectedValue(new Error("boom"));
    await expect(finalizeTradeSubmission(11, "submitted")).resolves.toBeUndefined();
  });
});

describe("markCounterDeclineSent", () => {
  it("stamps the claim's counter_offer without changing its status", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    await markCounterDeclineSent(11);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/jsonb_build_object\('decline_sent_at', now\(\)\)/);
    expect(sql).not.toMatch(/SET status/);
    expect(params).toEqual([11]);
  });

  it("says whether it wrote, and never throws: the claim stays submitting either way", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    await expect(markCounterDeclineSent(11)).resolves.toBe(true);
    pool.query.mockRejectedValue(new Error("boom"));
    await expect(markCounterDeclineSent(11)).resolves.toBe(false);
  });
});

describe("findCounterLinks", () => {
  it("maps each countered offer to our counter, newest last so it wins", async () => {
    pool.query.mockResolvedValue({
      rows: [
        { id: 1, status: "submitted", executed_at: "t1", related_transaction_id: "903", espn_transaction_id: "905" },
        { id: 2, status: "submitted", executed_at: "t2", related_transaction_id: "903", espn_transaction_id: "910" },
        // Listed without its decline stamp too: the stamp is best-effort.
        { id: 3, status: "submitting", executed_at: "t3", related_transaction_id: "904", espn_transaction_id: null },
      ],
    });

    await expect(findCounterLinks({ leagueId: "1234567890" })).resolves.toEqual(
      new Map([
        ["903", { counterTransactionId: "910", sent: true, ledgerId: 2, claimedAt: "t2", declineSentAt: null }],
        ["904", { counterTransactionId: null, sent: false, ledgerId: 3, claimedAt: "t3", declineSentAt: null }],
      ]),
    );
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/status IN \('submitting', 'submitted'\)/);
    expect(sql).toMatch(/ORDER BY executed_at/);
    expect(params).toEqual(["1234567890"]);
  });

  it("throws on a DB error, so the inbox never reads it as no counters", async () => {
    pool.query.mockRejectedValue(new Error("connection refused"));
    await expect(findCounterLinks({ leagueId: "1" })).rejects.toThrow(/connection refused/);
  });
});

describe("findSubmittedTransactionIds", () => {
  it("maps each offer key to its recorded ESPN transaction id", async () => {
    pool.query.mockResolvedValue({ rows: [{ offer_key: OFFER_KEY, espn_transaction_id: "4242" }] });
    const ids = await findSubmittedTransactionIds([OFFER_KEY, "b".repeat(64)]);
    expect(ids).toEqual(new Map([[OFFER_KEY, "4242"]]));
    expect(pool.query).toHaveBeenCalledWith(expect.stringMatching(/status = 'submitted'/), [[OFFER_KEY, "b".repeat(64)]]);
  });

  it("does not query for no keys", async () => {
    pool.query.mockClear();
    expect(await findSubmittedTransactionIds([])).toEqual(new Map());
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("throws when the database can't answer", async () => {
    pool.query.mockRejectedValue(new Error("boom"));
    await expect(findSubmittedTransactionIds([OFFER_KEY])).rejects.toThrow("boom");
  });
});

describe("recordTradeOfferFill", () => {
  it("writes a best-effort trade_offer_submit row and never throws", async () => {
    pool.query.mockRejectedValue(new Error("boom"));
    await expect(
      recordTradeOfferFill({ ...ROW, offerKey: OFFER_KEY, status: "awaiting_approval", dryRun: true }),
    ).resolves.toBe(false);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO execution_log/);
    expect(params).toEqual(expect.arrayContaining(["trade_offer_submit", "trade_builder", "awaiting_approval", true]));
  });

  it("says whether the row was written", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    await expect(
      recordTradeOfferFill({ ...ROW, offerKey: OFFER_KEY, status: "awaiting_approval", dryRun: true }),
    ).resolves.toBe(true);
  });

  it("stores a proposal's evaluation alongside the offer fields core reads", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    const evaluation = { version: "proposal-evaluation-v1", score: { scoring_version: "trade-score-v1" } };
    await recordTradeOfferFill({
      ...ROW,
      source: "proposal",
      message: "pitch",
      evaluation,
      offerKey: OFFER_KEY,
      status: "awaiting_approval",
      dryRun: true,
    });
    const counterOffer = JSON.parse(pool.query.mock.calls[0][1][7]);
    expect(counterOffer).toMatchObject({ offer_key: OFFER_KEY, source: "proposal", message: "pitch", evaluation });
  });

  it("records the scan run that staged the offer as scan_run_id", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    const fill = { offerKey: OFFER_KEY, status: "awaiting_approval", dryRun: true };
    await recordTradeOfferFill({ ...ROW, ...fill, scanRunId: "scan-run-1" });
    await recordTradeOfferFill({ ...ROW, ...fill });
    expect(JSON.parse(pool.query.mock.calls[0][1][7])).toMatchObject({ scan_run_id: "scan-run-1" });
    expect(JSON.parse(pool.query.mock.calls[1][1][7])).not.toHaveProperty("scan_run_id");
  });

  it("omits evaluation for offers that have none", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    await recordTradeOfferFill({ ...ROW, offerKey: OFFER_KEY, status: "awaiting_approval", dryRun: true });
    expect(JSON.parse(pool.query.mock.calls[0][1][7])).not.toHaveProperty("evaluation");
  });

  it("keeps a counter's link to the incoming offer and thread, and omits it otherwise", async () => {
    pool.query.mockResolvedValue({ rowCount: 1 });
    const fill = { offerKey: OFFER_KEY, status: "awaiting_approval", dryRun: true };
    await recordTradeOfferFill({ ...ROW, ...fill, relatedTransactionId: "tx-3", threadRootId: "tx-1" });
    await recordTradeOfferFill({ ...ROW, ...fill, relatedTransactionId: null, threadRootId: null });
    expect(JSON.parse(pool.query.mock.calls[0][1][7])).toMatchObject({
      related_transaction_id: "tx-3",
      thread_root_id: "tx-1",
    });
    const unlinked = JSON.parse(pool.query.mock.calls[1][1][7]);
    expect(unlinked).not.toHaveProperty("related_transaction_id");
    expect(unlinked).not.toHaveProperty("thread_root_id");
  });
});

describe("trade responses", () => {
  const DECISION_KEY = "d".repeat(64);
  const RESPONSE = {
    leagueId: "1234567890",
    season: 2026,
    transactionId: "tx-1",
    proposingTeamId: "3",
    action: "decline",
    comment: null,
    approvedBy: "conor",
  };

  it("finds a key's claim in any blocking state, a settled response first", async () => {
    pool.query.mockResolvedValue({ rows: [{ id: 4, status: "response_unknown", espn_transaction_id: "tx-1", action: "decline" }] });

    await expect(findTradeResponse(DECISION_KEY)).resolves.toEqual({
      id: 4,
      status: "response_unknown",
      espn_transaction_id: "tx-1",
      action: "decline",
    });

    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/transaction_type = 'trade_response'/);
    expect(sql).toMatch(/ORDER BY array_position\(\$2::text\[\], status\)/);
    expect(params).toEqual([DECISION_KEY, ["responded", "responding", "response_unknown", "rejected"]]);
  });

  it("finds nothing for an unclaimed key", async () => {
    pool.query.mockResolvedValue({ rows: [] });
    await expect(findTradeResponse(DECISION_KEY)).resolves.toBeNull();
  });

  it("throws on a DB error, since a missed claim could mean a second live response", async () => {
    pool.query.mockRejectedValue(new Error("down"));
    await expect(findTradeResponse(DECISION_KEY)).rejects.toThrow(/down/);
  });

  it("records a settled response on the activity", async () => {
    await recordTradeResponseOutcome(21, "responded", null);
    expect(activity.event).toHaveBeenCalledWith("trade_response_responded", { ledgerId: 21, errorMessage: null }, "submitted", "responded");
    await recordTradeResponseOutcome(21, "rejected", "HTTP 409");
    expect(activity.event).toHaveBeenCalledWith("trade_response_rejected", { ledgerId: 21, errorMessage: "HTTP 409" }, "failed", "unknown");
  });

  it("records a blocked dry run with the locks that stayed closed", async () => {
    pool.query.mockResolvedValue({ rows: [] });
    await recordTradeResponseBlocked({ decisionKey: DECISION_KEY, ...RESPONSE, closedLocks: ["dry_run", "not_armed"], body: { type: "TRADE_DECLINE" } });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO execution_log/);
    expect(params).toContain("response_blocked");
    expect(JSON.parse(params.find((p) => typeof p === "string" && p.startsWith("{")))).toMatchObject({
      closed_locks: ["dry_run", "not_armed"],
      would_send: { type: "TRADE_DECLINE" },
    });
  });
});
