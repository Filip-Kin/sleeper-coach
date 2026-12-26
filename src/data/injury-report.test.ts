import { describe, expect, test } from "bun:test";
import { validateReports, factsFor, needsResearch, carriedReports, planRefresh, reportedOutThisWeek, LINEUP_REPORT_MAX_AGE_MS, missesWeek, mergeFresh, type InjuryReport } from "./injury-report.ts";
import { canDrop } from "../analysis/rails.ts";
import { planSeasonOverRelease } from "../act/reserve-reconcile.ts";
import { buildRosterView } from "../analysis/roster-view.ts";
import type { Roster } from "../sleeper/types.ts";

const W = 10;
const rep = (over: Partial<InjuryReport>): InjuryReport => ({
  playerId: "6904", name: "Jalen Hurts", sleeperStatus: "IR", injury: "blood clots", returnWeek: null, seasonOver: true,
  confirmedBy: "doctor", confidence: "high", summary: "out for 2026", sources: ["https://x"], researchedAt: new Date().toISOString(), ...over,
});

describe("only a certain report ends a season (Filip, 2026-11-16)", () => {
  test("team or doctor, high confidence, still listed out: season over", () => {
    expect(factsFor(rep({}), "IR", W).seasonOver).toBe(true);
    expect(factsFor(rep({ confirmedBy: "team" }), "Out", W).seasonOver).toBe(true);
  });
  test("a reporter's 'might miss the season' is not season over", () => {
    expect(factsFor(rep({ confirmedBy: "report" }), "IR", W).seasonOver).toBe(false);
    expect(factsFor(rep({ confidence: "medium" }), "IR", W).seasonOver).toBe(false);
  });
  test("a player listed as playing is never season over, whatever an article says", () => {
    expect(factsFor(rep({}), null, W).seasonOver).toBe(false);
    expect(factsFor(rep({}), "Questionable", W).seasonOver).toBe(false);
  });
  test("a return week that has come while he is still out reads as unknown", () => {
    expect(factsFor(rep({ seasonOver: false, returnWeek: 10, confidence: "medium" }), "Out", W).returnWeek).toBeNull();
    expect(factsFor(rep({ seasonOver: false, returnWeek: 13, confidence: "medium" }), "IR", W).returnWeek).toBe(13);
    expect(factsFor(rep({ seasonOver: false, returnWeek: 13, confidence: "low" }), "IR", W).returnWeek).toBeNull();
  });
});

describe("validation", () => {
  const wanted = new Map([["Jalen Hurts", { playerId: "6904", status: "IR" }]]);
  test("an unsourced entry is dropped; a sourced one kept with its confirmation", () => {
    const now = new Date().toISOString();
    expect(validateReports({ players: [{ name: "Jalen Hurts", summary: "x", seasonOver: true, confirmedBy: "doctor", confidence: "high", sources: [] }] }, wanted, W, now)).toEqual({});
    const r = validateReports({ players: [{ name: "Jalen Hurts", injury: "clots", summary: "out", seasonOver: true, confirmedBy: "doctor", confidence: "high", sources: ["https://a"] }] }, wanted, W, now);
    expect(r["6904"]?.confirmedBy).toBe("doctor");
  });
  test("a stale or changed report is researched again", () => {
    const old = rep({ researchedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
    expect(needsResearch([{ playerId: "6904", status: "IR" }], { "6904": old }, Date.now())).toEqual(["6904"]);
    expect(needsResearch([{ playerId: "6904", status: "IR" }], { "6904": rep({}) }, Date.now())).toEqual([]);
    expect(needsResearch([{ playerId: "6904", status: "Out" }], { "6904": rep({}) }, Date.now())).toEqual(["6904"]);
  });
});

describe("release", () => {
  const mini = (id: string, pos: string, inj: string | null) => ({ player_id: id, first_name: "P", last_name: id, position: pos, fantasy_positions: [pos], team: "PHI", status: "Active", injury_status: inj, news_updated: null });
  const roster: Roster = { roster_id: 3, owner_id: "u", players: ["6904", "7525", "a"], starters: ["a"], reserve: ["6904", "7525"], keepers: null,
    settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 },
    player_map: { "6904": mini("6904", "QB", "IR"), "7525": mini("7525", "WR", "Out"), a: mini("a", "QB", null) } };
  const view = buildRosterView(roster);
  test("only the season-over IR player is released; an unknown one is held", () => {
    const rail = [
      { playerId: "6904", name: "Jalen Hurts", position: "QB", points: 0, onIr: true, seasonOver: true },
      { playerId: "7525", name: "DeVonta Smith", position: "WR", points: 96, onIr: true },
    ];
    expect(planSeasonOverRelease(view, rail).map((p) => p.name)).toEqual(["Jalen Hurts"]);
    expect(canDrop("Jalen Hurts", rail).allowed).toBe(true);
    expect(canDrop("DeVonta Smith", rail).allowed).toBe(false);
  });
});

// #region a designation cleared at the week roll (Evans, week 16)
const NOW = Date.parse("2026-12-25T00:45:00Z");
const evans = (over: Partial<InjuryReport> = {}): InjuryReport => ({
  playerId: "2216", name: "Mike Evans", sleeperStatus: "Out", injury: "left Achilles", returnWeek: 17, seasonOver: false,
  confirmedBy: "report", confidence: "medium", summary: "back week 17", sources: ["https://x"], researchedAt: "2026-12-23T06:54:00Z", ...over,
});

describe("reportedOutThisWeek", () => {
  const read = (over: Partial<InjuryReport>) => reportedOutThisWeek({ "2216": evans({ researchedAt: "2026-12-24T12:06:00Z", ...over }) }, 16, NOW);
  test("medium, a later week, read today: in", () => {
    expect([...read({})]).toEqual([["2216", 17]]);
  });
  test("low confidence, this week, no timeline or season over: out", () => {
    expect(read({ confidence: "low" }).size).toBe(0);
    expect(read({ returnWeek: 16 }).size).toBe(0);
    expect(read({ returnWeek: null }).size).toBe(0);
    expect(read({ seasonOver: true }).size).toBe(0);
  });
  test("a report the daily read did not renew, or with no date, decides nothing", () => {
    expect(LINEUP_REPORT_MAX_AGE_MS).toBe(50 * 3_600_000);
    expect(read({ researchedAt: "2026-12-23T12:06:00Z" }).size).toBe(1); // 37 h
    expect(read({ researchedAt: new Date(NOW - 51 * 3_600_000).toISOString() }).size).toBe(0);
    expect(read({ researchedAt: "" }).size).toBe(0);
  });
});

describe("out this week with no return week (the Evans report of 12-26)", () => {
  const ruledOut = evans({ returnWeek: null, outWeek: 16, researchedAt: "2026-12-24T12:06:00Z" });
  test("reported out and carried", () => {
    expect([...reportedOutThisWeek({ "2216": ruledOut }, 16, NOW)]).toEqual([["2216", null]]);
    expect(carriedReports([{ playerId: "2216", status: "" }], { "2216": ruledOut }, 16).length).toBe(1);
  });
  test("last week's, low confidence, season over, or an old-shape report: not", () => {
    expect(missesWeek({ ...ruledOut, outWeek: 15 }, 16)).toBe(false);
    expect(missesWeek({ ...ruledOut, confidence: "low" }, 16)).toBe(false);
    expect(missesWeek({ ...ruledOut, seasonOver: true }, 16)).toBe(false);
    expect(missesWeek(evans({ returnWeek: null }), 16)).toBe(false);
    expect(missesWeek(evans(), 16)).toBe(true);
  });
  test("validation keeps outThisWeek as the week, unless he returns this week", () => {
    const wanted = new Map([["Mike Evans", { playerId: "2216", status: "Out" }]]);
    const read = (over: Record<string, unknown>) => validateReports({ players: [{ name: "Mike Evans", summary: "ruled out", confidence: "medium", sources: ["https://a"], ...over }] }, wanted, 16, "2026-12-24T12:06:00Z")["2216"];
    expect(read({ outThisWeek: true, returnWeek: null })?.outWeek).toBe(16);
    expect(read({ outThisWeek: true, returnWeek: 18 })?.outWeek).toBe(16);
    expect(read({ outThisWeek: true, returnWeek: 16 })?.outWeek).toBeNull();
    expect(read({ outThisWeek: true, seasonOver: true })?.outWeek).toBeNull();
    expect(read({ outThisWeek: false })?.outWeek).toBeNull();
    expect(read({})?.outWeek).toBeNull();
  });
});

describe("carried reports", () => {
  const blank = { playerId: "2216", status: "" };
  const file = { "2216": evans() };
  test("our blank-status man with a later return week is carried", () => {
    expect(carriedReports([blank], file, 16)).toEqual([blank]);
    expect(carriedReports([{ playerId: "2216", status: "Questionable" }], file, 16).length).toBe(1);
  });
  test("another roster's man, a man still listed out, or a return week that has come: not carried", () => {
    expect(carriedReports([{ playerId: "7525", status: "" }], file, 16)).toEqual([]);
    expect(carriedReports([{ playerId: "2216", status: "Out" }], file, 16)).toEqual([]);
    expect(carriedReports([blank], { "2216": evans({ sleeperStatus: "", returnWeek: 16 }) }, 16)).toEqual([]);
    expect(carriedReports([blank], { "2216": evans({ sleeperStatus: "", confidence: "low" }) }, 16)).toEqual([]);
    expect(carriedReports([blank], { "2216": evans({ sleeperStatus: "", seasonOver: true }) }, 16)).toEqual([]);
  });
  test("the daily run asks about Evans again and keeps his report", () => {
    const other = { playerId: "7525", status: "Out" };
    const r = planRefresh([other], carriedReports([blank], file, 16), file, Date.parse("2026-12-24T12:05:00Z"));
    expect(r.ask.map((p) => p.playerId)).toEqual(["7525", "2216"]);
    expect([...r.keep]).toContain("2216");
    // A read for one other man leaves him on file too.
    const one = planRefresh([other], [blank], file, NOW, ["7525"]);
    expect(one.ask.map((p) => p.playerId)).toEqual(["7525"]);
    expect([...one.keep]).toContain("2216");
  });
});
// #endregion

// #region the watch is sticky for the week (Evans's real reads, week 16)
describe("an empty read does not erase the evidence", () => {
  const blank = { playerId: "2216", status: "" };
  const wanted = new Map([["Mike Evans", blank]]);
  const read = (file: Record<string, InjuryReport>, at: string, over: Record<string, unknown>, week = 16, status = "") => {
    const fresh = validateReports({ players: [{ name: "Mike Evans", summary: "x", confidence: "medium", sources: ["https://a"], returnWeek: null, outThisWeek: false, ...over }] }, wanted, week, at);
    return mergeFresh(file, fresh, new Map([["2216", status]]), week);
  };
  const wed = { "2216": evans() };
  const asked = (file: Record<string, InjuryReport>, at: string, week = 16) => planRefresh([], carriedReports([blank], file, week), file, Date.parse(at)).ask.map((p) => p.playerId);

  test("Wed: no timeline keeps week 17; Thu still asks, and the lineup sees him", () => {
    expect(asked(wed, "2026-12-23T12:06:00Z")).toEqual(["2216"]);
    const afterWed = read(wed, "2026-12-23T12:06:00Z", { confidence: "low" });
    expect(afterWed["2216"]).toMatchObject({ returnWeek: 17, confidence: "medium", watchWeek: 16, researchedAt: "2026-12-23T12:06:00Z" });
    expect(asked(afterWed, "2026-12-24T12:06:00Z")).toEqual(["2216"]);
    const afterThu = read(afterWed, "2026-12-24T12:06:00Z", {});
    expect([...reportedOutThisWeek(afterThu, 16, NOW).keys()]).toEqual(["2216"]);
  });
  test("expected to play this week clears it, and he is still read again", () => {
    const r = read(wed, "2026-12-24T12:06:00Z", { returnWeek: 16 });
    expect(r["2216"]).toMatchObject({ returnWeek: 16, watchWeek: 16 });
    expect(reportedOutThisWeek(r, 16, NOW).size).toBe(0);
    expect(asked(r, "2026-12-25T12:06:00Z")).toEqual(["2216"]);
  });
  test("the week roll ends last week's watch", () => {
    const old = { "2216": evans({ sleeperStatus: "", watchWeek: 16 }) };
    expect(carriedReports([blank], old, 17)).toEqual([]);
    expect(reportedOutThisWeek(old, 17, Date.parse("2026-12-23T07:00:00Z")).size).toBe(0);
  });
  test("week 17: a Tuesday read while Out with no timeline is watched after Wednesday's clear", () => {
    const tue = read({}, "2026-12-29T12:06:00Z", {}, 17, "Out");
    expect(tue["2216"]).toMatchObject({ returnWeek: null, outWeek: null, watchWeek: 17 });
    expect(asked(tue, "2026-12-30T12:06:00Z", 17)).toEqual(["2216"]);
    const thu = read(tue, "2026-12-31T12:06:00Z", { outThisWeek: true }, 17);
    expect([...reportedOutThisWeek(thu, 17, Date.parse("2027-01-01T00:45:00Z"))]).toEqual([["2216", null]]);
  });
  test("a man never listed out and never reported out is not watched", () => {
    expect(read({}, "2026-12-24T12:06:00Z", {})["2216"]?.watchWeek).toBeNull();
  });
  test("the daily run asks about a carried man whatever the TTL says; a targeted read asks only its ids", () => {
    const file = { "2216": evans({ sleeperStatus: "", researchedAt: "2026-12-24T02:00:00Z" }) };
    const at = Date.parse("2026-12-24T12:00:00Z");
    expect(planRefresh([], [blank], file, at).ask).toEqual([blank]);
    expect(planRefresh([], [blank], file, at, ["7525"]).ask).toEqual([]);
  });
});
// #endregion

// #region the carry and the evidence do not depend on the model answering
describe("a report made while he was listed out carries him once it clears", () => {
  const blank = { playerId: "2216", status: "" };
  const asked = (file: Record<string, InjuryReport>, at: string) => planRefresh([], carriedReports([blank], file, 16), file, Date.parse(at)).ask.map((p) => p.playerId);
  test("Tuesday's read had no timeline and Wednesday's answer left him out: asked again Thursday", () => {
    const file = { "2216": evans({ returnWeek: null, researchedAt: "2026-12-22T12:06:00Z" }) };
    expect(asked(file, "2026-12-23T12:06:00Z")).toEqual(["2216"]);
    expect(mergeFresh(file, {}, new Map([["2216", ""]]), 16)).toEqual({});
    expect(asked(file, "2026-12-24T12:06:00Z")).toEqual(["2216"]);
  });
  test("a Monday evening read while Out, never re-asked while Out, is asked on the first run after it clears", () => {
    const file = { "2216": evans({ returnWeek: null, researchedAt: "2026-12-21T23:00:00Z" }) };
    expect(planRefresh([{ playerId: "2216", status: "Out" }], [], file, Date.parse("2026-12-22T12:06:00Z")).ask).toEqual([]);
    expect(asked(file, "2026-12-23T12:06:00Z")).toEqual(["2216"]);
  });
  test("the read after the clear is watched for the week even with no timeline", () => {
    const old = { "2216": evans({ returnWeek: null }) };
    const fresh = { "2216": evans({ sleeperStatus: "", returnWeek: null }) };
    expect(mergeFresh(old, fresh, new Map([["2216", ""]]), 16)["2216"]?.watchWeek).toBe(16);
  });
});

describe("when the old evidence is kept", () => {
  const old = evans({ returnWeek: 18, watchWeek: 16 });
  const merge = (over: Partial<InjuryReport>, status = "", was: InjuryReport = old) =>
    mergeFresh({ "2216": was }, { "2216": evans({ sleeperStatus: status, returnWeek: null, outWeek: null, ...over }) }, new Map([["2216", status]]), 16)["2216"]!;
  const kept = { returnWeek: 18, confidence: "medium" as const };
  test("status cleared and the fresh read has nothing: kept", () => {
    expect(merge({})).toMatchObject(kept);
    expect(merge({}, "Questionable")).toMatchObject(kept);
  });
  test("a low-confidence 'back 17' or 'out this week' does not replace a medium one", () => {
    expect(merge({ returnWeek: 17, confidence: "low" })).toMatchObject(kept);
    expect(merge({ outWeek: 16, confidence: "low" })).toMatchObject({ ...kept, outWeek: undefined });
  });
  test("a man Sleeper lists out: the fresh read wins, as before", () => {
    expect(merge({}, "Out")).toMatchObject({ returnWeek: null, confidence: "medium", outWeek: null });
    expect(merge({ confidence: "low" }, "IR")).toMatchObject({ returnWeek: null, confidence: "low" });
  });
  test("an old report that does not miss this week has nothing to keep", () => {
    expect(merge({}, "", evans({ returnWeek: 16 }))).toMatchObject({ returnWeek: null });
    expect(merge({}, "", evans({ returnWeek: 18, confidence: "low" }))).toMatchObject({ returnWeek: null, confidence: "medium" });
  });
  test("season over, a return this week, or its own medium miss: the fresh read wins", () => {
    expect(merge({ seasonOver: true })).toMatchObject({ seasonOver: true, returnWeek: null });
    expect(merge({ returnWeek: 16 })).toMatchObject({ returnWeek: 16 });
    expect(merge({ returnWeek: 17 })).toMatchObject({ returnWeek: 17 });
    expect(merge({ outWeek: 16, confidence: "high" })).toMatchObject({ returnWeek: null, outWeek: 16, confidence: "high" });
  });
});

describe("a return week in the past means he is back", () => {
  const wanted = new Map([["Mike Evans", { playerId: "2216", status: "" }]]);
  const read = (returnWeek: number) => validateReports({ players: [{ name: "Mike Evans", summary: "x", confidence: "medium", sources: ["https://a"], returnWeek }] }, wanted, 16, "2026-12-24T12:06:00Z");
  test("an earlier week reads as this week; past 22 as none", () => {
    expect(read(15)["2216"]?.returnWeek).toBe(16);
    expect(read(23)["2216"]?.returnWeek).toBeNull();
  });
  test("it clears a carried 'back 17'", () => {
    const merged = mergeFresh({ "2216": evans({ watchWeek: 16 }) }, read(15), new Map([["2216", ""]]), 16);
    expect(reportedOutThisWeek(merged, 16, NOW).size).toBe(0);
  });
});
// #endregion
