// Replay of 2026-12-05/06 (incidents/league-2026-12-05.json, week 13): our
// healthy quarterbacks are Mahomes, Daniels and Prescott; markSurplus makes
// Prescott, the third, worth zero. The planner's own move was `add Caleb
// Douglas costing Dak Prescott`. The hand tool valued the --drop man from the
// raw table (Prescott's full rest-of-season value) and refused the same swap
// as a loss ("= -4/wk ... not a swap worth a drop"). cutWorth is the one read
// of what a hand drop man is worth to a swap: zero for a surplus man.
import { describe, expect, test } from "bun:test";
import { openFixture } from "../analysis/incidents/fixture.ts";
import raw from "../analysis/incidents/league-2026-12-05.json";
import { markSurplus, weeksLeft, LAST_WEEK } from "../analysis/value.ts";
import type { RailPlayer } from "../analysis/rails.ts";
import { cutWorth, secondDay, swapMargins } from "./hand-cuts.ts";

const { fx, idOf, tradePlayer, ourRoster } = openFixture(raw);
const WEEK = 13;
const weeks = weeksLeft(WEEK);
const mine = ourRoster();
// roster-move.ts: the rail is the active roster, surplus marked.
const rail: RailPlayer[] = markSurplus(mine.players.filter((id) => !mine.reserve.includes(id)).map((id) => tradePlayer(id)));
const rowOf = (name: string): RailPlayer | undefined => rail.find((p) => p.name === name);
const PRIOR = { day: "2026-12-05", weeksLeft: weeks };

describe("the hand tool values a surplus drop man at zero", () => {
  test("0. the fixture is the case", () => {
    const qbs = rail.filter((p) => p.position === "QB");
    expect(qbs.map((p) => p.name).sort()).toEqual(["Dak Prescott", "Jayden Daniels", "Patrick Mahomes"]);
    expect(rowOf("Dak Prescott")).toMatchObject({ points: 0, surplus: true });
    expect(rowOf("Jayden Daniels")?.surplus).toBeUndefined();
    expect(fx(idOf("Dak Prescott")).value).toBeGreaterThan(50); // raw value the old tool charged
  });

  test("1. Prescott: zero everywhere, season known, zero on the earlier day", () => {
    const d = fx(idOf("Dak Prescott"));
    expect(cutWorth({ row: rowOf("Dak Prescott"), value: d.value, seasonPoints: d.seasonPoints, prior: d.value })).toEqual({ points: 0, seasonPoints: 0, seasonKnown: true, prior: 0, surplus: true });
  });

  test("2. Douglas for Prescott is a gain of Douglas's value a week and passes the second day", () => {
    const dg = fx(idOf("Caleb Douglas"));
    const p = fx(idOf("Dak Prescott"));
    const w = cutWorth({ row: rowOf("Dak Prescott"), value: p.value, seasonPoints: p.seasonPoints, prior: p.value });
    const gainWk = Math.round(((dg.value - w.points) / weeks) * 10) / 10;
    expect(gainWk).toBe(Math.round((dg.value / weeks) * 10) / 10);
    expect(gainWk).toBeGreaterThanOrEqual(1);
    const day = secondDay({ target: "Caleb Douglas", drop: "Dak Prescott", targetPrior: dg.value, dropPrior: w.prior, prior: PRIOR, exempt: false });
    expect(day.refusal).toBeNull();
    expect(day.line).toContain("Dak Prescott 0/wk");
  });

  test("3. pins the bug: the same swap on the raw numbers is a loss and refused", () => {
    const dg = fx(idOf("Caleb Douglas"));
    const p = fx(idOf("Dak Prescott"));
    expect((dg.value - p.value) / weeks).toBeLessThan(1);
    const day = secondDay({ target: "Caleb Douglas", drop: "Dak Prescott", targetPrior: dg.value, dropPrior: p.value, prior: PRIOR, exempt: false });
    expect(day.refusal).not.toBeNull();
  });

  test("4. Daniels, inside the cap: his full value, season points and raw prior", () => {
    const d = fx(idOf("Jayden Daniels"));
    expect(cutWorth({ row: rowOf("Jayden Daniels"), value: d.value, seasonPoints: d.seasonPoints, prior: 90 })).toEqual({ points: d.value, seasonPoints: d.seasonPoints, seasonKnown: true, prior: 90, surplus: false });
  });

  test("5. a non-surplus man with season points 0 is unknown; an absent prior stays absent", () => {
    const w = cutWorth({ row: rowOf("Jayden Daniels"), value: 40, seasonPoints: 0, prior: undefined });
    expect(w).toEqual({ points: 40, seasonPoints: 0, seasonKnown: false, prior: undefined, surplus: false });
  });

  test("6. no row in the rail: the raw values", () => {
    expect(cutWorth({ row: undefined, value: 12, seasonPoints: 30, prior: 11 })).toEqual({ points: 12, seasonPoints: 30, seasonKnown: true, prior: 11, surplus: false });
  });

  // #region swapMargins: the wiring's arithmetic in roster-move.ts
  const margins = (target: string, drop: string, unstable: boolean, over: { value?: number; seasonPoints?: number } = {}) => {
    const t = fx(idOf(target));
    const d = fx(idOf(drop));
    const worth = cutWorth({ row: rowOf(drop), value: over.value ?? d.value, seasonPoints: over.seasonPoints ?? d.seasonPoints, prior: d.value });
    return { t, d, worth, m: swapMargins({ targetValue: t.value, targetSeason: t.seasonPoints, weeksLeft: weeks, worth, unstable }) };
  };
  const r1 = (n: number): number => Math.round(n * 10) / 10;

  test("7. Douglas for Prescott through cutWorth + swapMargins: gain at least 1 a week", () => {
    const { t, m } = margins("Caleb Douglas", "Dak Prescott", false);
    expect(m.gainWk).toBe(r1(t.value / weeks));
    expect(m.gainWk).toBeGreaterThanOrEqual(1);
    expect(m.seasonWk).toBe(r1(t.seasonPoints / LAST_WEEK));
  });

  test("8. unstable side, surplus drop: zero is known, so the stable check holds when the newcomer's season / 17 is at least 1", () => {
    const { t, m } = margins("Caleb Douglas", "Dak Prescott", true);
    expect(t.seasonPoints / LAST_WEEK).toBeGreaterThanOrEqual(1);
    expect(m.stableFails).toBe(false);
  });

  test("9. unstable side, non-surplus drop with season 0: unknown, the stable check fails", () => {
    const { m } = margins("Caleb Douglas", "Jayden Daniels", true, { seasonPoints: 0 });
    expect(m.stableFails).toBe(true);
  });

  test("10. non-surplus drop inside the cap: full-value arithmetic", () => {
    const { t, d, m } = margins("Caleb Douglas", "Jayden Daniels", true);
    expect(m.gainWk).toBe(r1((t.value - d.value) / weeks));
    expect(m.seasonWk).toBe(r1((t.seasonPoints - d.seasonPoints) / LAST_WEEK));
    expect(m.stableFails).toBe(m.seasonWk < 1);
  });

  test("11. a stable pair never fails the stable check", () => {
    expect(margins("Caleb Douglas", "Jayden Daniels", false, { seasonPoints: 0 }).m.stableFails).toBe(false);
    expect(margins("Caleb Douglas", "Dak Prescott", false).m.stableFails).toBe(false);
  });
  // #endregion
});
