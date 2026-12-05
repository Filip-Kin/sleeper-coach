import { describe, expect, test } from "bun:test";
import { validateHealthReads, healthOf, HEALTH_TTL_MS, type HealthRead } from "./health-read.ts";

const NOW_ISO = "2026-12-03T15:00:00.000Z";
const NOW = Date.parse(NOW_ISO);
const wanted = new Map([["Chimere Dike", { playerId: "12540", status: "" }]]);
const entry = (over: Record<string, unknown> = {}) => ({
  name: "Chimere Dike", designation: null, practice: "dnp", hurtLastGame: true, seasonOver: false, confirmedBy: "none", confidence: "medium",
  injury: "shoulder", summary: "Missed practice Thursday.", reportDate: "2026-12-03", sources: ["https://example.com/a"], ...over,
});
const ok = (over: Record<string, unknown> = {}) => validateHealthReads({ players: [entry(over)] }, wanted, NOW_ISO)["12540"];

describe("validateHealthReads", () => {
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
