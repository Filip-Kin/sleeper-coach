import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { recordValues, priorValues, etDay, configure, BUSY_TIMEOUT_MS } from "./value-history.ts";
import { weeksLeft } from "./value.ts";

const H = 3600 * 1000;
const D = 24 * H;
// 2026-12-02 14:00 UTC = 09:00 ET (EST, UTC-5)
const WED = Date.UTC(2026, 11, 2, 14, 0, 0);
const fresh = (): Database => new Database(":memory:");

describe("value history", () => {
  test("a day's table is one reading: a later reading the same ET day, with a new player and a new week, adds nothing", () => {
    const db = fresh();
    expect(recordValues([{ playerId: "1", value: 55.5 }], 13, WED - D, db)).toBe(1);
    expect(recordValues([{ playerId: "1", value: 40 }, { playerId: "2", value: 9 }], 14, WED - D + 5 * H, db)).toBe(0);
    const p = priorValues(WED, db)!;
    expect(p.points.get("1")).toBe(55.5);
    expect(p.points.has("2")).toBe(false);
    expect(p.week).toBe(13);
    expect(p.at).toBe(WED - D);
  });

  test("a reading at 03:30 UTC belongs to the previous ET day", () => {
    expect(etDay(Date.UTC(2026, 11, 2, 3, 30))).toBe("2026-12-01");
    expect(etDay(Date.UTC(2026, 11, 2, 5, 30))).toBe("2026-12-02");
    const db = fresh();
    recordValues([{ playerId: "1", value: 1 }], 13, Date.UTC(2026, 11, 2, 3, 30), db);
    expect(priorValues(WED + 3 * H, db)!.day).toBe("2026-12-01");
  });

  test("a day read less than 12 hours ago is not a prior day", () => {
    const db = fresh();
    // 23:30 ET the day before: 9.5 h before 09:00 ET
    recordValues([{ playerId: "1", value: 1 }], 13, Date.UTC(2026, 11, 2, 4, 30), db);
    expect(priorValues(WED, db)).toBeNull();
    // the same day read at 20:30 ET (13 h before the next 09:30 ET) counts
    expect(priorValues(Date.UTC(2026, 11, 2, 14, 30), db)).toBeNull(); // still 10 h
    expect(priorValues(Date.UTC(2026, 11, 2, 17, 30), db)!.day).toBe("2026-12-01");
  });

  test("picks the most recent earlier day and skips today", () => {
    const db = fresh();
    recordValues([{ playerId: "1", value: 10 }], 12, WED - 3 * D, db);
    recordValues([{ playerId: "1", value: 20 }], 13, WED - D, db);
    recordValues([{ playerId: "1", value: 30 }], 13, WED, db);
    const p = priorValues(WED + H, db)!;
    expect(p.day).toBe("2026-12-01");
    expect(p.points.get("1")).toBe(20);
    expect(p.week).toBe(13);
    expect(p.weeksLeft).toBe(weeksLeft(13));
    expect(p.at).toBe(WED - D);
  });

  test("null when nothing is stored", () => {
    expect(priorValues(WED, fresh())).toBeNull();
  });

  test("days older than 21 are pruned", () => {
    const db = fresh();
    recordValues([{ playerId: "1", value: 1 }], 5, WED - 30 * D, db);
    recordValues([{ playerId: "1", value: 2 }], 13, WED - D, db);
    const n = (db.query("SELECT COUNT(*) AS n FROM value_history").get() as { n: number }).n;
    expect(n).toBe(1);
  });

  test("an earlier day older than 4 days is not a second day, and nothing older is used instead", () => {
    const db = fresh();
    recordValues([{ playerId: "1", value: 1 }], 9, WED - 6 * D, db);
    recordValues([{ playerId: "1", value: 2 }], 10, WED - 5 * D, db);
    expect(priorValues(WED, db)).toBeNull();
    recordValues([{ playerId: "1", value: 3 }], 12, WED - 3 * D, db);
    expect(priorValues(WED, db)!.day).toBe("2026-11-29");
  });

  test("the handle waits on a busy database", () => {
    const db = fresh();
    configure(db);
    expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(BUSY_TIMEOUT_MS);
    expect(BUSY_TIMEOUT_MS).toBe(5000);
  });
});
