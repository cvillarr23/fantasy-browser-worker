jest.mock("../../src/telemetry/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../../src/db/run_log", () => ({ addSummary: jest.fn() }));
const { addSummary } = require("../../src/db/run_log");
const { readTradeDeadline, pastTradeDeadline, skipPastTradeDeadline } = require("../../src/lib/trade_deadline");

const DEADLINE = "2026-12-02T17:00:00+00:00";
const AFTER = new Date("2026-12-02T17:00:01Z");
const BEFORE = new Date("2026-12-02T16:59:59Z");

describe("pastTradeDeadline", () => {
  test("is true only after the deadline", () => {
    expect(pastTradeDeadline(DEADLINE, AFTER)).toBe(true);
    expect(pastTradeDeadline(DEADLINE, BEFORE)).toBe(false);
    expect(pastTradeDeadline(DEADLINE, new Date(DEADLINE))).toBe(false);
  });
  test.each([[null], [undefined], [""], ["not a date"]])("treats %p as unknown", (deadline) => {
    expect(pastTradeDeadline(deadline, AFTER)).toBe(false);
  });
});

describe("readTradeDeadline", () => {
  test("reads the league's deadline", async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [{ trade_deadline: DEADLINE }] }) };
    expect(await readTradeDeadline(123, 2026, { pool })).toBe(DEADLINE);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("playoff_settings->>'trade_deadline'"), ["123", 2026]);
  });
  test("filters by season, so a stale season's row is no row (unknown)", async () => {
    const rows = [{ season: 2025, trade_deadline: DEADLINE }];
    const pool = {
      // Behaves like the database: the season in the WHERE clause must match the row's.
      query: jest.fn(async (sql, [, season]) => ({ rows: /season = \$2/.test(sql) ? rows.filter((row) => row.season === season) : rows })),
    };
    expect(await readTradeDeadline("123", 2026, { pool })).toBeNull();
    expect(await readTradeDeadline("123", 2025, { pool })).toBe(DEADLINE);
  });
  test.each([[[]], [[{ trade_deadline: null }]]])("is null without a row or a deadline", async (rows) => {
    const pool = { query: jest.fn().mockResolvedValue({ rows }) };
    expect(await readTradeDeadline("123", 2026, { pool })).toBeNull();
  });
});

describe("skipPastTradeDeadline", () => {
  beforeEach(() => addSummary.mockClear());

  test("returns the skip and records it once the deadline passed", async () => {
    const readDeadline = jest.fn().mockResolvedValue(DEADLINE);
    expect(await skipPastTradeDeadline({ leagueId: "123", now: AFTER, readDeadline })).toEqual({
      status: "past_trade_deadline",
      skipped: "past_trade_deadline",
      trade_deadline: DEADLINE,
    });
    expect(addSummary).toHaveBeenCalledWith({ skipped: "past_trade_deadline", trade_deadline: DEADLINE });
  });
  test.each([["a future deadline", DEADLINE, BEFORE], ["no deadline", null, AFTER], ["a bad deadline", "soon", AFTER]])(
    "does nothing for %s",
    async (_label, deadline, now) => {
      const readDeadline = jest.fn().mockResolvedValue(deadline);
      expect(await skipPastTradeDeadline({ leagueId: "123", now, readDeadline })).toBeNull();
      expect(addSummary).not.toHaveBeenCalled();
    },
  );
  test("fails open when the deadline can't be read", async () => {
    const readDeadline = jest.fn().mockRejectedValue(new Error("db down"));
    expect(await skipPastTradeDeadline({ leagueId: "123", now: AFTER, readDeadline })).toBeNull();
    expect(addSummary).not.toHaveBeenCalled();
  });
});
