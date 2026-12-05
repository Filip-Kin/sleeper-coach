// Replay of the 12-05 10:32 ET waiver-react run on the league as captured at
// 10:40 (incidents/league-2026-12-05.json, week 13). Our healthy quarterbacks:
// Mahomes 100.8, Daniels 95.1, Prescott 71.6 (markSurplus: third, worth zero).
// The planner free-added Bo Nix (83.9) for Prescott, "bench upgrade +83.9 ROS
// (16.8/week)", then Darnold and Ward the same way: the newcomer was valued at
// his points, though after the move he would himself be the third quarterback.
// Before the fix (run on the unchanged engine) every QB below planned
// `free-add`, drop Dak Prescott, benchGainPts 83.9 / 82.7 / 80.4, and as a
// claim `waiver-claim` with the same drop; Tyson and Charbonnet planned
// `free-add` drop Prescott with benchGainPts 51.5 / 57. Prior-day values here
// EQUAL today's (the day check passes); healthRead is absent.
import { describe, expect, test } from "bun:test";
import { planOne, planWaivers, bestClaim, weekLineupGain, depthGain, DEFAULT_WAIVERS, type AvailablePlayer, type RosterState } from "./waivers.ts";
import type { RailPlayer } from "./rails.ts";
import { openFixture } from "./incidents/fixture.ts";
import raw from "./incidents/league-2026-12-05.json";
import { weeksLeft, notPlaying, markSurplus, surplusNewcomer } from "./value.ts";

const { LEAGUE, idOf, tradePlayer, ourRoster, availableAt } = openFixture(raw);
const SLOTS = LEAGUE.rosterPositions.filter((s) => s !== "BN" && s !== "IR");
const mine = ourRoster();
const WEEK = 13;
const irEligible = (s?: string | null): boolean => ["IR", "PUP", "OUT", "SUS", "COV"].includes((s ?? "").trim().toUpperCase());
const weekPoints = new Map<string, number>();
for (const p of Object.values(LEAGUE.players)) weekPoints.set(p.name, notPlaying(p.injuryStatus) ? 0 : p.weekly[String(WEEK)] ?? 0);
const plays = (wp: Map<string, number>) => (b: RailPlayer): boolean => (wp.get(b.name) ?? 0) > 0 && !notPlaying(b.injuryStatus);
const weeks = weeksLeft(WEEK);
const todayMap = new Map<string, number>(Object.values(LEAGUE.players).map((p) => [p.playerId, p.value]));
const withPrior = <T extends RailPlayer>(p: T): T => (p.playerId ? { ...p, priorPoints: todayMap.get(p.playerId) } : p);

function stateFor(over: Partial<RosterState> = {}, roster?: RailPlayer[]): RosterState {
  const active = markSurplus(mine.players.filter((id) => !mine.reserve.includes(id)).map((id) => withPrior(tradePlayer(id, { onIr: false }))));
  return {
    roster: roster ?? active, reserve: [], openBenchSlots: 0, openIrSlots: 0, startingSlots: SLOTS, irEligible,
    currentStarters: mine.starters.map((id) => LEAGUE.players[id]!.name), weeksLeft: weeks, priorityFree: false, weekPoints, canFill: plays(weekPoints),
    prior: { day: "2026-12-05", weeksLeft: weeks }, ...over,
  };
}
const without = (st: RosterState, ...names: string[]): RailPlayer[] => st.roster.filter((p) => !names.includes(p.name));
const cand = (name: string, extra: Partial<AvailablePlayer> = {}): AvailablePlayer => ({ ...withPrior(tradePlayer(idOf(name))), onWaivers: false, ...extra });
const BOOST = { points: 99, seasonPoints: 320, priorPoints: 99 }; // above Daniels (95.1, 308.7), below Mahomes
const BIG = { points: 110, seasonPoints: 330, priorPoints: 110 };
const LOOSE = { ...DEFAULT_WAIVERS, rails: { ...DEFAULT_WAIVERS.rails, protectTopN: 0 } };
const QB_SKIP = "beyond the depth cap of 2): worth zero";

describe("surplus newcomer: a third quarterback is no add (2026-12-05)", () => {
  test("0. the fixture is the case as filed", () => {
    const st = stateFor();
    const qbs = st.roster.filter((p) => p.position === "QB");
    expect(qbs.map((p) => p.name).sort()).toEqual(["Dak Prescott", "Jayden Daniels", "Patrick Mahomes"]);
    expect(qbs.find((p) => p.name === "Dak Prescott")).toMatchObject({ points: 0, surplus: true });
    expect(cand("Bo Nix").points).toBe(83.9);
    expect(st.openBenchSlots).toBe(0);
  });

  test("1. as deployed Nix planned free-add dropping Prescott (+83.9); now the same inputs are a skip that says why", () => {
    const m = planOne(cand("Bo Nix"), stateFor(), DEFAULT_WAIVERS);
    expect(m.kind).toBe("skip");
    expect(m.drop).toBeNull();
    expect(m.benchGainPts).toBe(0);
    expect(m.reason).toContain("Bo Nix would be the 3rd QB after this move");
    expect(m.reason).toContain(QB_SKIP);
    expect(m.reason).not.toContain("lifts the lineup just");
  });

  test("2. Nix, Darnold and Ward: skip, free or on waivers; no QB move on the board drops Prescott", () => {
    for (const name of ["Bo Nix", "Sam Darnold", "Cam Ward"]) {
      for (const onWaivers of [false, true]) {
        const m = planOne(cand(name, { onWaivers }), stateFor(), DEFAULT_WAIVERS);
        expect(m.kind).toBe("skip");
        expect(m.reason).toContain(`${name} would be the 3rd QB`);
        expect(m.reason).toContain(QB_SKIP);
        expect(m.drop).toBeNull();
      }
    }
    const pool = ["QB", "RB", "WR", "TE"].flatMap((pos) => availableAt(pos)).map((p) => cand(p.name));
    const moves = planWaivers(pool, stateFor(), DEFAULT_WAIVERS);
    expect(moves.filter((m) => m.position === "QB")).toEqual([]);
    expect(moves.some((m) => m.drop === "Dak Prescott")).toBe(true); // the seat goes to Charbonnet, Tyson ...
    expect(moves[0]!.add).toBe("Zach Charbonnet");
  });

  test("3. Tyson and Charbonnet for Prescott plan as before the change", () => {
    const tyson = planOne(cand("Jordyn Tyson"), stateFor(), DEFAULT_WAIVERS);
    expect([tyson.kind, tyson.drop, tyson.benchGainPts, tyson.gainPts]).toEqual(["free-add", "Dak Prescott", 51.5, 0]);
    const charb = planOne(cand("Zach Charbonnet"), stateFor(), DEFAULT_WAIVERS);
    expect([charb.kind, charb.drop, charb.benchGainPts, charb.gainPts]).toEqual(["free-add", "Dak Prescott", 57, 0]);
    const tc = planOne(cand("Jordyn Tyson", { onWaivers: true }), stateFor(), DEFAULT_WAIVERS);
    expect([tc.kind, tc.drop, tc.benchGainPts]).toEqual(["waiver-claim", "Dak Prescott", 51.5]);
  });

  test("4. a quarterback who beats our QB2 is inside the cap: valued in full, as before", () => {
    const m = planOne(cand("Bo Nix", BOOST), stateFor(), DEFAULT_WAIVERS);
    expect([m.kind, m.drop, m.benchGainPts]).toEqual(["free-add", "Dak Prescott", 99]);
    expect(planOne(cand("Bo Nix", { ...BOOST, onWaivers: true }), stateFor(), DEFAULT_WAIVERS).kind).toBe("waiver-claim");
    // A starter-grade quarterback who lifts the lineup keeps his gain.
    const big = planOne(cand("Bo Nix", BIG), stateFor(), LOOSE);
    expect([big.kind, big.drop, big.gainPts, big.startsForUs]).toEqual(["free-add", "Dak Prescott", 9.2, true]);
  });

  test("5. with two quarterbacks on the roster Nix for anybody makes three: no add; dropping a QB leaves two: valued in full", () => {
    const two = stateFor({}, without(stateFor(), "Dak Prescott"));
    const m = planOne(cand("Bo Nix"), two, DEFAULT_WAIVERS);
    expect(m.kind).toBe("skip");
    expect(m.reason).toContain(QB_SKIP);
    // Nix for Daniels (top-N rail off so the path exists): Mahomes and Nix remain, he is the second.
    const loose = planOne(cand("Bo Nix"), two, LOOSE);
    expect(loose.kind).toBe("skip");
    expect(loose.reason).toContain(QB_SKIP); // best path is a receiver drop: three quarterbacks
    const swap = planOne(cand("Bo Nix", BIG), two, LOOSE);
    expect(swap.drop).toBe("Jayden Daniels");
    expect(swap.gainPts).toBe(9.2);
    expect(swap.benchGainPts).toBe(14.9); // 110 against Daniels's 95.1, not zeroed
    expect(swap.reason).not.toContain(QB_SKIP);
  });

  test("6. an open bench slot: a third QB is worth zero depth, a QB2-grade one keeps his depth", () => {
    const open = stateFor({ openBenchSlots: 1 }, without(stateFor(), "Dak Prescott"));
    expect(depthGain(cand("Bo Nix"), open)).toBe(0); // 0 before the change too (depthGain 2026-10-01)
    const m = planOne(cand("Bo Nix"), open, DEFAULT_WAIVERS);
    expect(m.kind).toBe("skip");
    expect(m.depthPts).toBe(0);
    expect(m.reason).toContain("Bo Nix would be the 3rd QB");
    // Full roster plus an open slot: Prescott still held at zero, Nix is the third by points.
    const openFull = stateFor({ openBenchSlots: 1 });
    expect(depthGain(cand("Bo Nix"), openFull)).toBe(0);
    expect(planOne(cand("Bo Nix"), openFull, DEFAULT_WAIVERS).kind).toBe("skip");
    // Inside the cap the depth term is untouched: 0.2 before and after (below the 1.0 floor), 9.6 for a starter-grade QB.
    expect(depthGain(cand("Bo Nix", BOOST), open)).toBe(0.2);
    expect(depthGain(cand("Bo Nix", BIG), openFull)).toBe(9.6);
    expect(planOne(cand("Bo Nix", BIG), openFull, DEFAULT_WAIVERS).kind).toBe("free-add");
  });

  test("7. this week's numbers are unchanged: weekLineupGain", () => {
    const st = stateFor();
    // The same values before the change (run on the unchanged engine).
    expect(weekLineupGain(cand("Bo Nix"), "Dak Prescott", st)).toBe(0);
    expect(weekLineupGain(cand("Sam Darnold"), "Dak Prescott", st)).toBe(0.2);
    expect(weekLineupGain(cand("Zach Charbonnet"), "Dak Prescott", st)).toBe(0.4);
    // The move carries the week figure of the same measure (a skip carries none, as before).
    expect(planOne(cand("Zach Charbonnet"), st, DEFAULT_WAIVERS).weekGainPts).toBe(0.4);
  });

  test("8. an IR stash leaves the active roster: the man he parks does not count toward the cap", () => {
    // Daniels is Out and IR-eligible, Prescott is gone: Mahomes, Daniels (Out), and an open IR slot.
    // Nix into a drop seat makes three QBs (surplus); Nix into Daniels's IR seat leaves Mahomes and Nix.
    const base = stateFor();
    const roster = without(base, "Dak Prescott").map((p) => (p.name === "Jayden Daniels" ? { ...p, injuryStatus: "Out" } : p));
    const st = stateFor({ openIrSlots: 1, currentStarters: base.currentStarters }, roster);
    const m = planOne(cand("Bo Nix"), st, DEFAULT_WAIVERS);
    expect(m.kind).toBe("skip");
    expect(m.reason).toContain("ir-stash lifts the lineup just +0 ROS and the bench -11.2"); // measured in full, against Daniels
    expect(m.reason).not.toContain("3rd QB");
    // Without the open IR slot the only seat is a drop: three quarterbacks, zero.
    expect(planOne(cand("Bo Nix"), { ...st, openIrSlots: 0 }, DEFAULT_WAIVERS).reason).toContain("Bo Nix would be the 3rd QB");
    // A stash who is not the quarterback does not change the count: Prescott kept, a receiver stashed, Nix is the third.
    const wr = stateFor({ openIrSlots: 1 }, stateFor().roster.map((p) => (p.name === "Nico Collins" ? { ...p, injuryStatus: "Out" } : p)));
    expect(planOne(cand("Bo Nix"), wr, DEFAULT_WAIVERS).reason).toContain("Bo Nix would be the 3rd QB");
  });
});

describe("health doubt ranks behind a clear newcomer for the surplus seat", () => {
  const DOUBT = { state: "doubt" as const, why: "hurt in his last game: shoulder (2026-12-03)" };
  const CLEAR = { state: "clear" as const, why: "full practice, no injury reported (2026-12-05)" };
  const READ = { healthRead: true } as const;
  const trio = (charb: boolean | null, onWaivers = false): AvailablePlayer[] => [
    cand("Zach Charbonnet", { onWaivers, ...(charb === null ? {} : { health: charb ? DOUBT : CLEAR }) }),
    cand("Caleb Douglas", { onWaivers, health: CLEAR }),
    cand("Jordyn Tyson", { onWaivers, health: CLEAR }),
  ];
  test("all three free-add dropping Prescott; Douglas and Tyson rank before the doubted Charbonnet, who carries the doubt", () => {
    const moves = planWaivers(trio(true), stateFor(READ), DEFAULT_WAIVERS);
    expect(moves.map((m) => [m.add, m.kind, m.drop])).toEqual([
      ["Caleb Douglas", "free-add", "Dak Prescott"], ["Jordyn Tyson", "free-add", "Dak Prescott"], ["Zach Charbonnet", "free-add", "Dak Prescott"]]);
    const c = moves[2]!;
    expect(c.healthDoubt).toBe(DOUBT.why);
    expect(c.reason).toEndWith(` [health in doubt: ${DOUBT.why}; the season bar holds]`);
    expect(moves[0]!.healthDoubt).toBeUndefined();
    expect(moves[0]!.reason).not.toContain("health in doubt");
  });
  test("no doubt on anyone: the old order, Charbonnet first", () => {
    const moves = planWaivers(trio(false), stateFor(READ), DEFAULT_WAIVERS);
    expect(moves.map((m) => m.add)).toEqual(["Zach Charbonnet", "Caleb Douglas", "Jordyn Tyson"]);
    expect(moves.every((m) => m.healthDoubt === undefined)).toBe(true);
  });
  test("a doubted claim ranks behind a clear claim: bestClaim returns the clear one", () => {
    const base = DEFAULT_WAIVERS.benchClaimMarginPerWeek * weeks + 1;
    const rich = (n: string, health: typeof CLEAR | typeof DOUBT) => cand(n, { onWaivers: true, health, points: 51.5 + base, priorPoints: 51.5 + base, seasonPoints: 111 });
    const moves = planWaivers([rich("Zach Charbonnet", DOUBT), rich("Jordyn Tyson", CLEAR)], stateFor(READ), DEFAULT_WAIVERS);
    const claims = moves.filter((m) => m.kind === "waiver-claim");
    expect(claims.map((m) => m.add)).toEqual(["Jordyn Tyson", "Zach Charbonnet"]);
    expect(bestClaim(moves)!.add).toBe("Jordyn Tyson");
  });
});

describe("surplusNewcomer", () => {
  const qb = (name: string, points: number, extra: Partial<RailPlayer> = {}): RailPlayer => ({ name, position: "QB", points, seasonPoints: points * 3, ...extra });
  const A = qb("A", 100); const B = qb("B", 90);
  test("beyond the cap by points: surplus; at or above the second: not", () => {
    expect(surplusNewcomer([A, B, qb("N", 80)], qb("N", 80))).toBe(true);
    expect(surplusNewcomer([A, B, qb("N", 95)], qb("N", 95))).toBe(false);
    expect(surplusNewcomer([A, qb("N", 80)], qb("N", 80))).toBe(false);
  });
  test("a tie breaks on season points, then name", () => {
    expect(surplusNewcomer([A, B, qb("N", 90, { seasonPoints: 100 })], qb("N", 90, { seasonPoints: 100 }))).toBe(true);
    expect(surplusNewcomer([A, B, qb("N", 90, { seasonPoints: 400 })], qb("N", 90, { seasonPoints: 400 }))).toBe(false);
    expect(surplusNewcomer([A, B, qb("Z", 90)], qb("Z", 90))).toBe(true);
    expect(surplusNewcomer([A, B, qb("0", 90)], qb("0", 90))).toBe(false);
  });
  test("IR men, protected stashes and claim adds do not count; a stash newcomer is exempt", () => {
    expect(surplusNewcomer([A, qb("H", 95, { onIr: true }), qb("N", 80)], qb("N", 80))).toBe(false);
    expect(surplusNewcomer([A, qb("H", 95, { returnsBeforePlayoffs: true }), qb("N", 80)], qb("N", 80))).toBe(false);
    expect(surplusNewcomer([A, qb("H", 95, { claimAdd: true }), qb("N", 80)], qb("N", 80))).toBe(false);
    expect(surplusNewcomer([A, B, qb("N", 80, { returnsBeforePlayoffs: true })], qb("N", 80, { returnsBeforePlayoffs: true }))).toBe(false);
  });
  test("other positions have no cap; the newcomer is appended when absent", () => {
    const wr = (n: string, p: number): RailPlayer => ({ name: n, position: "WR", points: p });
    expect(surplusNewcomer([wr("a", 90), wr("b", 80), wr("c", 70)], wr("n", 1))).toBe(false);
    expect(surplusNewcomer([A, B], qb("N", 80))).toBe(true);
  });
});
