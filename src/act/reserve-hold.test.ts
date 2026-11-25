// The instant a forced cut for a stale IR man may be made: his final injury
// report (reserve-hold.ts), on the week-6 slate captured 2026-10-14
// (analysis/incidents/schedule-2026-week6.json): Thursday SEA@DEN, a Sunday
// 09:30 London game (HOU@JAX), the Sunday slate, Monday WAS@SF; CIN, DET,
// MIA, MIN on bye.
import { describe, expect, test } from "bun:test";
import { forcedCutNotBefore, fmtZoned } from "./reserve-hold.ts";
import slate from "../analysis/incidents/schedule-2026-week6.json";
import week12 from "../analysis/incidents/schedule-2026-week12.json";

const ET = "America/New_York";
const games = (slate as { games: { away: string; home: string; startTime: number }[] }).games;
const et = (y: number, m: number, d: number, hh: number, mm = 0): number => Date.UTC(y, m - 1, d, hh + 4, mm); // EDT

describe("the final injury report is 18:00 ET two days before kickoff, never before the week's Wednesday", () => {
  test("Sunday 13:00 (PHI, Smith): Friday 18:00 ET", () => {
    const h = forcedCutNotBefore("PHI", games, ET)!;
    expect(h.kickoff).toBe(et(2026, 10, 18, 13));
    expect(h.until).toBe(et(2026, 10, 16, 18));
    expect(fmtZoned(h.until, ET)).toBe("Fri Oct 16 18:00 ET");
  });
  test("Sunday 16:25 (KC) and 20:20 (GB): the same Friday 18:00 ET", () => {
    expect(forcedCutNotBefore("KC", games, ET)!.until).toBe(et(2026, 10, 16, 18));
    expect(forcedCutNotBefore("gb", games, ET)!.until).toBe(et(2026, 10, 16, 18));
  });
  test("a Sunday 09:30 London game (JAX): Friday 18:00 ET too", () => {
    expect(forcedCutNotBefore("JAX", games, ET)!.until).toBe(et(2026, 10, 16, 18));
  });
  test("Thursday 20:15 (SEA): two days before is Tuesday, so the Wednesday 18:00 ET floor", () => {
    const h = forcedCutNotBefore("SEA", games, ET)!;
    expect(h.kickoff).toBe(et(2026, 10, 15, 20, 15));
    expect(h.until).toBe(et(2026, 10, 14, 18));
  });
  test("Monday 20:15 (WAS): Saturday 18:00 ET, before Sunday's reserve lock", () => {
    expect(forcedCutNotBefore("WAS", games, ET)!.until).toBe(et(2026, 10, 17, 18));
  });
  test("a team on bye (DET) or no team: no report is coming, no hold", () => {
    expect(forcedCutNotBefore("DET", games, ET)).toBeNull();
    expect(forcedCutNotBefore(null, games, ET)).toBeNull();
    expect(forcedCutNotBefore("PHI", [], ET)).toBeNull();
  });
  test("the hold never passes the kickoff itself", () => {
    const h = forcedCutNotBefore("X", [{ away: "X", home: "Y", startTime: et(2026, 10, 14, 12) }], ET)!; // a Wednesday noon game
    expect(h.until).toBeLessThanOrEqual(h.kickoff);
  });
});

// 2026-11-25, week 12 (Thanksgiving): GB@LAR Wednesday 20:00 ET, three games
// Thursday, DEN@PIT Friday 15:00. Sleeper refuses reserve writes while a
// game is in progress, so a hold that ends at or just before the man's own
// kickoff leaves no moment to activate him.
describe("the hold ends no later than 18:00 ET the day before his kickoff (2026-11-25)", () => {
  const g12 = (week12 as { games: { away: string; home: string; startTime: number }[] }).games;
  const est = (y: number, m: number, d: number, hh: number, mm = 0): number => Date.UTC(y, m - 1, d, hh + 5, mm); // EST
  test("Thursday 20:20 (KC, Walker) and Thursday 13:00 (DET): Wednesday 18:00 ET, unchanged", () => {
    const h = forcedCutNotBefore("KC", g12, ET)!;
    expect(h.kickoff).toBe(est(2026, 11, 26, 20, 20));
    expect(h.until).toBe(est(2026, 11, 25, 18));
    expect(forcedCutNotBefore("DET", g12, ET)!.until).toBe(est(2026, 11, 25, 18));
  });
  test("Friday 15:00 (PIT): two days before is Wednesday 18:00 ET, unchanged", () => {
    expect(forcedCutNotBefore("PIT", g12, ET)!.until).toBe(est(2026, 11, 25, 18));
  });
  test("Sunday and Monday of the same week: Friday and Saturday 18:00 ET, unchanged", () => {
    expect(forcedCutNotBefore("NO", g12, ET)!.until).toBe(est(2026, 11, 27, 18));
    expect(forcedCutNotBefore("TB", g12, ET)!.until).toBe(est(2026, 11, 28, 18));
  });
  test("Wednesday 20:00 (GB, LAR): Tuesday 18:00 ET, not two hours before the kickoff", () => {
    const h = forcedCutNotBefore("GB", g12, ET)!;
    expect(h.kickoff).toBe(est(2026, 11, 25, 20));
    expect(h.until).toBe(est(2026, 11, 24, 18));
    expect(fmtZoned(h.until, ET)).toBe("Tue Nov 24 18:00 ET");
    expect(forcedCutNotBefore("LAR", g12, ET)!.until).toBe(est(2026, 11, 24, 18));
  });
  test("a Wednesday noon game: Tuesday 18:00 ET, not the kickoff itself", () => {
    const h = forcedCutNotBefore("X", [{ away: "X", home: "Y", startTime: et(2026, 10, 14, 12) }], ET)!;
    expect(h.until).toBe(et(2026, 10, 13, 18));
  });
});
