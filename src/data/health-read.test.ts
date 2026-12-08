import { describe, expect, test } from "bun:test";
import { validateHealthReads, healthOf, lastGameDay, lastGameSchedule, claimsStillUnread, HEALTH_TTL_MS, type HealthRead } from "./health-read.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";

const NOW_ISO = "2026-12-03T15:00:00.000Z";
const NOW = Date.parse(NOW_ISO);
const wanted = new Map([["Chimere Dike", { playerId: "12540", status: "", lastGameDate: "2026-11-29" }]]);
const entry = (over: Record<string, unknown> = {}) => ({
  name: "Chimere Dike", designation: null, practice: "dnp", hurtLastGame: true, seasonOver: false, confirmedBy: "none", confidence: "medium",
  injury: "shoulder", summary: "Missed practice Thursday.", reportDate: "2026-12-03", sources: ["https://example.com/a"], ...over,
});
const ok = (over: Record<string, unknown> = {}) => validateHealthReads({ players: [entry(over)] }, wanted, NOW_ISO)["12540"];

describe("validateHealthReads", () => {
  test("practiceDate: a valid day is kept; missing or malformed becomes null and the entry stays", () => {
    expect(ok({ practiceDate: "2026-12-03" })!.practiceDate).toBe("2026-12-03");
    expect(ok({})!.practiceDate).toBeNull();
    expect(ok({ practiceDate: null })!.practiceDate).toBeNull();
    expect(ok({ practiceDate: "2026-12-3" })!.practiceDate).toBeNull();
    expect(ok({ practiceDate: "2026-13-45" })!.practiceDate).toBeNull();
    expect(ok({ practiceDate: 5 })!.practiceDate).toBeNull();
  });
  test("lastGameDate is stamped from the code-supplied value; one in the model's JSON is ignored", () => {
    expect(ok({ lastGameDate: "2026-01-01" })!.lastGameDate).toBe("2026-11-29");
    const none = new Map([["Chimere Dike", { playerId: "12540", status: "", lastGameDate: null }]]);
    expect(validateHealthReads({ players: [entry({ lastGameDate: "2026-11-29" })] }, none, NOW_ISO)["12540"]!.lastGameDate).toBeNull();
  });
  test("a complete entry is kept, with the Sleeper status and read time stamped by code", () => {
    const r = ok()!;
    expect(r.playerId).toBe("12540"); expect(r.sleeperStatus).toBe(""); expect(r.readAt).toBe(NOW_ISO); expect(r.practice).toBe("dnp");
  });
  test("no source, a non-URL source, or no summary: dropped", () => {
    expect(ok({ sources: [] })).toBeUndefined();
    expect(ok({ sources: ["dike news"] })).toBeUndefined();
    expect(ok({ summary: "  " })).toBeUndefined();
  });
  test("a name that was not asked about, and garbage input: dropped", () => {
    expect(validateHealthReads({ players: [entry({ name: "Someone Else" })] }, wanted, NOW_ISO)).toEqual({});
    expect(validateHealthReads(null, wanted, NOW_ISO)).toEqual({});
    expect(validateHealthReads({ players: "x" }, wanted, NOW_ISO)).toEqual({});
  });
  test("strict booleans: a string or missing flag drops the entry", () => {
    expect(ok({ hurtLastGame: "false" })).toBeUndefined();
    expect(ok({ seasonOver: undefined })).toBeUndefined();
  });
  test("the report date: last season, older than 8 days, future by more than a day, or unparsable: dropped", () => {
    expect(ok({ reportDate: "2025-12-03" })).toBeUndefined();
    expect(ok({ reportDate: "2026-11-24" })).toBeUndefined();
    expect(ok({ reportDate: "2026-11-25" })).toBeDefined();
    expect(ok({ reportDate: "2026-12-05" })).toBeUndefined();
    expect(ok({ reportDate: "2026-12-04" })).toBeDefined();
    expect(ok({ reportDate: "yesterday" })).toBeUndefined();
    expect(ok({ reportDate: "2026-13-45" })).toBeUndefined();
    expect(ok({ reportDate: undefined })).toBeUndefined();
  });
  test("bad enums: practice becomes unknown, confidence low, confirmedBy none; a blank designation is null", () => {
    const r = ok({ practice: "sat out", confidence: "certain", confirmedBy: "his mom", designation: " " })!;
    expect(r.practice).toBe("unknown"); expect(r.confidence).toBe("low"); expect(r.confirmedBy).toBe("none"); expect(r.designation).toBeNull();
  });
});

const read = (over: Partial<HealthRead> = {}): HealthRead => ({
  playerId: "12540", name: "Chimere Dike", sleeperStatus: "", designation: null, practice: "full", hurtLastGame: false, seasonOver: false,
  confirmedBy: "none", confidence: "high", injury: "", summary: "s", sources: ["https://x"], reportDate: "2026-12-03", readAt: NOW_ISO, ...over,
});

describe("healthOf", () => {
  test("no read: unknown", () => expect(healthOf(undefined, null, NOW)).toBeUndefined());
  test("TTL: six hours old is read, past six hours is unknown", () => {
    expect(healthOf(read(), null, NOW + HEALTH_TTL_MS)?.state).toBe("clear");
    expect(healthOf(read(), null, NOW + HEALTH_TTL_MS + 1)).toBeUndefined();
    expect(healthOf(read({ readAt: "garbage" }), null, NOW)).toBeUndefined();
  });
  test("a changed Sleeper status makes the read unknown (trim, case, null = empty)", () => {
    expect(healthOf(read(), "Questionable", NOW)).toBeUndefined();
    expect(healthOf(read({ sleeperStatus: "Questionable" }), " questionable ", NOW)?.state).toBe("clear");
    expect(healthOf(read(), undefined, NOW)?.state).toBe("clear");
    expect(healthOf(read(), "", NOW)?.state).toBe("clear");
  });
  test("each doubt cause", () => {
    expect(healthOf(read({ designation: "Questionable" }), null, NOW)?.state).toBe("doubt");
    expect(healthOf(read({ practice: "dnp" }), null, NOW)?.state).toBe("doubt");
    expect(healthOf(read({ practice: "limited" }), null, NOW)?.state).toBe("doubt");
    expect(healthOf(read({ hurtLastGame: true }), null, NOW)?.state).toBe("doubt");
    expect(healthOf(read({ practice: "unknown", injury: "ankle" }), null, NOW)?.state).toBe("doubt");
  });
  test("the case: did not practise, hurt in his last game, shoulder", () => {
    const h = healthOf(read({ practice: "dnp", hurtLastGame: true, injury: "shoulder", confidence: "medium" }), null, NOW)!;
    expect(h).toEqual({ state: "doubt", why: "did not practise, hurt in his last game: shoulder (2026-12-03)" });
  });
  test("any seasonOver is over, whatever confirmedBy and confidence; the why says how sure", () => {
    expect(healthOf(read({ seasonOver: true, confirmedBy: "team" }), null, NOW)).toEqual({ state: "over", why: "team says his season is over (2026-12-03)" });
    expect(healthOf(read({ seasonOver: true, confirmedBy: "doctor", injury: "shoulder" }), null, NOW)?.why).toBe("doctor says his season is over: shoulder (2026-12-03)");
    expect(healthOf(read({ seasonOver: true, confirmedBy: "report", confidence: "medium" }), null, NOW)).toEqual({ state: "over", why: "reported out for the season (2026-12-03)" });
    expect(healthOf(read({ seasonOver: true, confirmedBy: "team", confidence: "medium" }), null, NOW)?.why).toContain("team says");
    expect(healthOf(read({ seasonOver: true, confirmedBy: "none", confidence: "low" }), null, NOW)?.state).toBe("over");
  });
  test("a clear read rests on a report no more than 3 UTC days before readAt; doubt and over are not bound", () => {
    expect(healthOf(read({ reportDate: "2026-11-30" }), null, NOW)?.state).toBe("clear");
    expect(healthOf(read({ reportDate: "2026-11-29" }), null, NOW)).toBeUndefined();
    expect(healthOf(read({ reportDate: "2026-11-29", hurtLastGame: true }), null, NOW)?.state).toBe("doubt");
    expect(healthOf(read({ reportDate: "2026-11-29", seasonOver: true, confirmedBy: "team" }), null, NOW)?.state).toBe("over");
  });
  test("clear by practice: full at medium or high; none or unknown only at high", () => {
    expect(healthOf(read({ practice: "full", confidence: "medium" }), null, NOW)?.state).toBe("clear");
    expect(healthOf(read({ practice: "none", confidence: "medium" }), null, NOW)).toBeUndefined();
    expect(healthOf(read({ practice: "unknown", confidence: "medium" }), null, NOW)).toBeUndefined();
    expect(healthOf(read({ practice: "none", confidence: "high" }), null, NOW)?.state).toBe("clear");
    expect(healthOf(read({ practice: "unknown", confidence: "high" }), null, NOW)?.state).toBe("clear");
  });
  test("clear: full or no practice yet and nothing else; unknown practice without an injury is clear", () => {
    expect(healthOf(read(), null, NOW)).toEqual({ state: "clear", why: "full practice, no injury reported (2026-12-03)" });
    expect(healthOf(read({ practice: "none" }), null, NOW)?.state).toBe("clear");
    expect(healthOf(read({ practice: "unknown" }), null, NOW)?.state).toBe("clear");
  });
  test("a low-confidence clear is unknown; a low-confidence doubt is still doubt", () => {
    expect(healthOf(read({ confidence: "low" }), null, NOW)).toBeUndefined();
    expect(healthOf(read({ confidence: "low", hurtLastGame: true }), null, NOW)?.state).toBe("doubt");
  });
  test("a designation wins over a clean practice week", () => {
    expect(healthOf(read({ designation: "Questionable", practice: "full" }), null, NOW)?.state).toBe("doubt");
  });
});

describe("healthOf: a sized knock from his last game", () => {
  // The live stored read of Zach Charbonnet, 2026-12-06, plus what code and the model now supply.
  const CH_NOW_ISO = "2026-12-06T14:17:00.000Z";
  const CH_NOW = Date.parse(CH_NOW_ISO);
  const stored: HealthRead = {
    playerId: "9753", name: "Zach Charbonnet", sleeperStatus: "", designation: null, practice: "full", hurtLastGame: true, seasonOver: false,
    confirmedBy: "report", confidence: "high", injury: "shoulder (minor, Week 12)",
    summary: "Charbonnet briefly left the Nov 30, 2026 loss to the 49ers with a shoulder injury but returned and finished with 70 total yards. He was a full participant in Thursday's (Dec 3, 2026) practice ahead of Seattle's Week 13 Monday night game vs. Dallas, carrying no injury designation.",
    sources: ["https://www.rotoballer.com/?p=2011792", "https://www.thefantasyfootballers.com/news/650610/zach-charbonnet-garners-70-total-yards-in-loss/"],
    reportDate: "2026-12-03", readAt: "2026-12-06T14:10:20.209Z",
  };
  const sized = (over: Partial<HealthRead> = {}): HealthRead => ({ ...stored, lastGameDate: "2026-11-29", practiceDate: "2026-12-03", ...over });
  const OLD_WHY = "hurt in his last game: shoulder (minor, Week 12) (2026-12-03)";

  test("full practice dated after the game, no designation: clear, and the why says so", () => {
    expect(healthOf(sized(), null, CH_NOW)).toEqual({
      state: "clear", why: "hurt in his last game (2026-11-29), full practice 2026-12-03, no designation: shoulder (minor, Week 12) (2026-12-03)",
    });
  });
  test("the read exactly as stored live (no lastGameDate, no practiceDate): doubt, old why", () => {
    expect(healthOf(stored, null, CH_NOW)).toEqual({ state: "doubt", why: OLD_WHY });
    expect(healthOf(sized({ lastGameDate: null }), null, CH_NOW)).toEqual({ state: "doubt", why: OLD_WHY });
    expect(healthOf(sized({ lastGameDate: "last Monday" }), null, CH_NOW)?.state).toBe("doubt");
  });
  test("practice limited, dnp, unknown, none, or any designation: doubt", () => {
    for (const practice of ["limited", "dnp", "unknown", "none"] as const) expect(healthOf(sized({ practice }), null, CH_NOW)?.state).toBe("doubt");
    expect(healthOf(sized({ designation: "Questionable" }), null, CH_NOW)?.state).toBe("doubt");
  });
  test("practiceDate missing, null, malformed, on the game day, before it, or after the read's ET day: doubt", () => {
    for (const practiceDate of [undefined, null, "2026-12-3", "soon", "2026-11-29", "2026-11-28", "2026-12-07"]) {
      expect(healthOf(sized({ practiceDate }), null, CH_NOW)).toEqual({ state: "doubt", why: OLD_WHY });
    }
    expect(healthOf(sized({ practiceDate: "2026-12-06" }), null, CH_NOW)?.state).toBe("clear");
  });
  test("a post-game article with a practice taken from the week before the game: doubt", () => {
    const r = sized({ reportDate: "2026-12-07", lastGameDate: "2026-12-06", practiceDate: "2026-12-04", confidence: "medium", readAt: "2026-12-07T15:00:00.000Z" });
    expect(healthOf(r, null, Date.parse("2026-12-07T15:00:00Z"))?.state).toBe("doubt");
  });
  test("a read made during the game (Mon 22:30 ET, UTC 12-01): doubt", () => {
    const base = sized({ reportDate: "2026-12-01", lastGameDate: "2026-11-30", readAt: "2026-12-01T03:30:00.000Z" });
    const at = Date.parse("2026-12-01T03:30:00Z");
    expect(healthOf({ ...base, practiceDate: "2026-12-01" }, null, at)?.state).toBe("doubt");
    expect(healthOf({ ...base, practiceDate: "2026-11-30" }, null, at)?.state).toBe("doubt");
  });
  test("low confidence or confirmedBy none: doubt", () => {
    expect(healthOf(sized({ confidence: "low" }), null, CH_NOW)?.state).toBe("doubt");
    expect(healthOf(sized({ confirmedBy: "none" }), null, CH_NOW)?.state).toBe("doubt");
  });
  test("a sized knock on a report 4+ UTC days old is unknown, not clear", () => {
    expect(healthOf(sized({ reportDate: "2026-12-02" }), null, CH_NOW)).toBeUndefined();
  });
  test("Dike: dnp, hurt, shoulder, game 2026-11-29: doubt, same why as before", () => {
    const dike = read({ practice: "dnp", hurtLastGame: true, injury: "shoulder", confidence: "medium", lastGameDate: "2026-11-29", practiceDate: "2026-12-03" });
    expect(healthOf(dike, null, NOW)).toEqual({ state: "doubt", why: "did not practise, hurt in his last game: shoulder (2026-12-03)" });
  });
});

describe("lastGameSchedule", () => {
  test("outside the regular season: null, no fetch", async () => {
    expect(await lastGameSchedule("2026", 13, "post")).toBeNull();
    expect(await lastGameSchedule("2026", 1, "pre")).toBeNull();
    expect(await lastGameSchedule("2026", 1, "")).toBeNull();
  });
});

describe("lastGameDay", () => {
  const g = (away: string, home: string, startTime: number): ScheduleGame => ({ gameId: `${away}${home}${startTime}`, away, home, startTime, status: "" });
  const ET = (iso: string): number => Date.parse(iso);
  const w12 = [g("SEA", "SF", ET("2026-11-30T20:15:00-05:00")), g("DAL", "NYG", ET("2026-11-29T13:00:00-05:00"))];
  const w13 = [g("DAL", "SEA", ET("2026-12-07T20:15:00-05:00")), g("NYG", "PHI", ET("2026-12-06T13:00:00-05:00"))];
  const w11 = [g("SEA", "LAR", ET("2026-11-22T16:05:00-05:00"))];
  const now = Date.parse("2026-12-06T14:17:00Z");
  test("a Monday-night kickoff (UTC 12-01) is the ET day 2026-11-30; the game not yet kicked off is ignored", () => {
    expect(lastGameDay("SEA", [w13, w12, w11], now)).toBe("2026-11-30");
  });
  test("the newest kicked-off game wins, home or away", () => {
    expect(lastGameDay("DAL", [w13, w12, w11], now)).toBe("2026-11-29");
    expect(lastGameDay("SF", [w13, w12, w11], now)).toBe("2026-11-30");
  });
  test("a bye week is skipped: the older week's game is found", () => {
    expect(lastGameDay("LAR", [w13, w12, w11], now)).toBe("2026-11-22");
  });
  test("unknown or free-agent team, or no games: null", () => {
    expect(lastGameDay("FA", [w13, w12, w11], now)).toBeNull();
    expect(lastGameDay("XXX", [w13, w12, w11], now)).toBeNull();
    expect(lastGameDay("SEA", [], now)).toBeNull();
  });
});

describe("claimsStillUnread: who a claim-filing run asks a second time (2026-12-08)", () => {
  const man = (name: string, over: Partial<{ playerId: string; onWaivers: boolean; health: { state: "clear" | "doubt" | "over"; why: string } }> = {}) => ({ name, playerId: `id-${name}`, onWaivers: true, ...over });
  const waits = (add: string) => ({ add, needsHealth: true });
  test("a man on waivers whose move still waits for a read is asked again", () => {
    expect(claimsStillUnread([waits("A")], [man("A")])).toEqual(["id-A"]);
  });
  test("a usable read is never asked again", () => {
    expect(claimsStillUnread([waits("A")], [man("A", { health: { state: "clear", why: "full practice" } })])).toEqual([]);
  });
  test("a free agent (not a claim) is not asked again", () => {
    expect(claimsStillUnread([waits("A")], [man("A", { onWaivers: false })])).toEqual([]);
  });
  test("a move that no longer waits for a read is not asked", () => {
    expect(claimsStillUnread([{ add: "A" }, { add: "B", needsHealth: false }], [man("A"), man("B")])).toEqual([]);
  });
  test("plan order, no repeats, at most three", () => {
    const names = ["A", "B", "C", "D"];
    expect(claimsStillUnread([...names, "A"].map(waits), names.map((n) => man(n)))).toEqual(["id-A", "id-B", "id-C"]);
    expect(claimsStillUnread(names.map(waits), names.map((n) => man(n)), 2)).toEqual(["id-A", "id-B"]);
  });
  test("a man with no id, or not in the pool, is skipped", () => {
    expect(claimsStillUnread([waits("A"), waits("Z")], [{ name: "A", onWaivers: true }])).toEqual([]);
  });
});
