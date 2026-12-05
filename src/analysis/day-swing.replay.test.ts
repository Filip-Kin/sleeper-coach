// Replay of the free add of Wed 2026-12-02 09:16 ET (week 13) on the league as
// captured that morning (incidents/league-2026-12-02.json), for the defect
// filed 2026-12-02 (fixes: bench-swap-on-one-day-swing): Chimere Dike (TEN WR,
// healthy, ROS 56.9, 89.4 on the season, WR83) was to replace Jordyn Tyson
// (NO WR, healthy, ROS 51.6, 111 on the season, WR67) as "bench upgrade +5.3
// ROS (1.1/week)". The day before Tyson read 55.5 (11.1/week) and Dike 48.5 or
// lower (not in the top three pool receivers): the margin was -1.4/week or
// lower. One day's feed re-rate decided a cut for the season. Filip,
// 2026-09-30: "if a player is the weakest one day and the strongest the next
// day, you're checking the wrong numbers." The stable check (held, heldCut)
// binds only a newcomer not playing or a cut who is Out, and both men here
// play.
// The rule now: a move that costs a skill man his seat holds on two different
// days' values (value-history.ts). Day 1 is Tue 12-01, day 2 the fixture (the
// deployed planner's swap), day 3 the day the margin held again.
// Day 1 values: Tyson 55.5 and Dike 48.5 (the defect file's Tuesday reading,
// an upper bound for Dike). Every other man's day-1 value is his fixture value:
// the Tuesday table was not captured.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { planOne, planWaivers, DEFAULT_WAIVERS, type AvailablePlayer, type RosterState } from "./waivers.ts";
import type { RailPlayer } from "./rails.ts";
import { openFixture } from "./incidents/fixture.ts";
import raw from "./incidents/league-2026-12-02.json";
import { weeksLeft, notPlaying, markSurplus, LAST_WEEK } from "./value.ts";
import { recordValues, priorValues, type PriorValues } from "./value-history.ts";

const { LEAGUE, idOf, tradePlayer, ourRoster, availableAt } = openFixture(raw);
const SLOTS = LEAGUE.rosterPositions.filter((s) => s !== "BN" && s !== "IR");
const mine = ourRoster();
const WEEK = 13;
const irEligible = (s?: string | null): boolean => ["IR", "PUP", "OUT", "SUS", "COV"].includes((s ?? "").trim().toUpperCase());
const weekPoints = new Map<string, number>();
for (const p of Object.values(LEAGUE.players)) weekPoints.set(p.name, notPlaying(p.injuryStatus) ? 0 : p.weekly[String(WEEK)] ?? 0);
const plays = (wp: Map<string, number>) => (body: RailPlayer): boolean => (wp.get(body.name) ?? 0) > 0 && !notPlaying(body.injuryStatus);
const bar = DEFAULT_WAIVERS.benchSwapMarginPerWeek;
const claimBar = DEFAULT_WAIVERS.benchClaimMarginPerWeek;
const weeks = weeksLeft(WEEK);

/** Today's values: the fixture's. */
const todayMap = new Map<string, number>(Object.values(LEAGUE.players).map((p) => [p.playerId, p.value]));
/** Tuesday: the same table with the two men the defect file read. */
const day1Map = new Map(todayMap);
day1Map.set(idOf("Jordyn Tyson"), 55.5);
day1Map.set(idOf("Chimere Dike"), 48.5);
const asPrior = (points: Map<string, number>, day: string): PriorValues => ({ day, week: WEEK, weeksLeft: weeks, at: 0, points });
const DAY1 = asPrior(day1Map, "2026-12-01");
const DAY2 = asPrior(todayMap, "2026-12-02");

const names = (ids: string[]): string[] => ids.map((id) => LEAGUE.players[id]!.name);
const withPrior = <T extends RailPlayer>(p: T, prior: PriorValues | null | undefined): T =>
  prior && p.playerId ? { ...p, priorPoints: prior.points.get(p.playerId) } : p;
const priorField = (prior: PriorValues | null | undefined): RosterState["prior"] => (prior === undefined ? undefined : prior ? { day: prior.day, weeksLeft: prior.weeksLeft } : null);

function stateFor(prior: PriorValues | null | undefined, over: Partial<RosterState> = {}, roster?: RailPlayer[]): RosterState {
  const active = mine.players.filter((id) => !mine.reserve.includes(id)).map((id) => withPrior(tradePlayer(id, { onIr: false }), prior));
  const reserve = mine.reserve.map((id) => withPrior(tradePlayer(id, { onIr: true }), prior));
  return {
    roster: roster ?? active, reserve, openBenchSlots: 0, openIrSlots: 0, startingSlots: SLOTS, irEligible,
    currentStarters: names(mine.starters), weeksLeft: weeks, priorityFree: false, weekPoints, canFill: plays(weekPoints),
    prior: priorField(prior), ...over,
  };
}
const cand = (name: string, prior: PriorValues | null | undefined, extra: Partial<AvailablePlayer> = {}): AvailablePlayer =>
  ({ ...withPrior(tradePlayer(idOf(name)), prior), onWaivers: false, ...extra });
/** A made-up man derived from Dike, with the fields a test changes. */
const made = (name: string, extra: Partial<AvailablePlayer>): AvailablePlayer =>
  ({ ...tradePlayer(idOf("Chimere Dike")), name, playerId: `9990${name.length}`, onWaivers: false, ...extra });
const wpWith = (...more: [string, number][]): Map<string, number> => new Map([...weekPoints, ...more]);

describe("2026-12-02, week 13: Dike for Tyson on a margin one day old", () => {
  test("the fixture is the case as filed", () => {
    const dike = tradePlayer(idOf("Chimere Dike")); const tyson = tradePlayer(idOf("Jordyn Tyson"));
    expect(dike.injuryStatus).toBeUndefined(); expect(tyson.injuryStatus).toBeUndefined();
    expect(weekPoints.get("Chimere Dike")).toBeGreaterThan(0); expect(weekPoints.get("Jordyn Tyson")).toBeGreaterThan(0);
    expect(dike.points - tyson.points).toBeGreaterThanOrEqual(bar * 5 - 0.001); // 5.3 against 5.0
    expect((dike.points - tyson.points) / weeks).toBeGreaterThanOrEqual(bar);
    expect(dike.seasonPoints).toBe(89.4); expect(tyson.seasonPoints).toBe(111);
    // Tuesday: the margin was negative.
    expect(day1Map.get(dike.playerId!)! - day1Map.get(tyson.playerId!)!).toBeLessThan(0);
  });

  test("no history kept (prior undefined): the deployed planner's swap, free-add Dike for Tyson", () => {
    const m = planOne(cand("Chimere Dike", undefined), stateFor(undefined), DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
  });

  test("day 2 (prior = Tuesday): wait, the reason names the day and says one day old", () => {
    const m = planOne(cand("Chimere Dike", DAY1), stateFor(DAY1), DEFAULT_WAIVERS);
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("2026-12-01");
    expect(m.reason).toContain("one day old");
    expect(m.reason).toContain("wait for a second day's value");
  });

  test("day 2: the board files no free add the earlier day does not also justify", () => {
    const wire = ["QB", "RB", "WR", "TE"].flatMap((pos) => availableAt(pos)).map((p) => cand(p.name, DAY1));
    expect(wire.some((p) => p.name === "Chimere Dike")).toBe(true);
    const moves = planWaivers(wire, stateFor(DAY1), DEFAULT_WAIVERS);
    expect(moves.some((m) => m.add === "Chimere Dike" && m.kind === "wait")).toBe(true);
    const unjustified = moves.filter((m) => m.kind === "free-add" && m.drop !== null
      && !((day1Map.get(idOf(m.add)) ?? 0) - (day1Map.get(idOf(m.drop)) ?? 0) >= bar * weeks));
    expect(unjustified).toEqual([]);
  });

  test("day 3 (prior = day 2's values, i.e. today's): the margin holds on two days, free-add Dike for Tyson", () => {
    const m = planOne(cand("Chimere Dike", DAY2), stateFor(DAY2), DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
  });

  test("no earlier day stored (null): wait; Dike missing from the earlier day: wait", () => {
    const none = planOne(cand("Chimere Dike", null), stateFor(null), DEFAULT_WAIVERS);
    expect(none.kind).toBe("wait");
    expect(none.reason).toContain("no earlier day's value is stored");
    const gone = new Map(todayMap); gone.delete(idOf("Chimere Dike"));
    const missing = asPrior(gone, "2026-12-01");
    const m = planOne(cand("Chimere Dike", missing), stateFor(missing), DEFAULT_WAIVERS);
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("Chimere Dike has no value on 2026-12-01");
  });

  test("end to end through the store with an injected clock: day 1, day 2 waits, day 3 adds", () => {
    const db = new Database(":memory:");
    const rows = (m: Map<string, number>) => [...m].map(([playerId, value]) => ({ playerId, value }));
    const t1 = Date.UTC(2026, 11, 1, 14), t2 = Date.UTC(2026, 11, 2, 14), t3 = Date.UTC(2026, 11, 3, 14);
    expect(priorValues(t1, db)).toBeNull();
    recordValues(rows(day1Map), WEEK, t1, db);
    recordValues(rows(todayMap), WEEK, t2, db);
    const p2 = priorValues(t2 + 60_000, db)!;
    expect(p2.day).toBe("2026-12-01");
    expect(planOne(cand("Chimere Dike", p2), stateFor(p2), DEFAULT_WAIVERS).kind).toBe("wait");
    recordValues(rows(todayMap), WEEK, t3, db);
    const p3 = priorValues(t3 + 60_000, db)!;
    expect(p3.day).toBe("2026-12-02");
    const m = planOne(cand("Chimere Dike", p3), stateFor(p3), DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
  });

  test("claim path: a margin one day old is a wait, never a claim; on both days it is a claim", () => {
    const boost = Tyson().points + claimBar * weeks + 1;
    const oneDay = planOne(cand("Chimere Dike", DAY1, { onWaivers: true, points: boost }), stateFor(DAY1), DEFAULT_WAIVERS);
    expect(oneDay.kind).toBe("wait");
    expect(oneDay.reason).toContain("do NOT claim");
    expect(oneDay.reason).toContain("one day old");
    expect(oneDay.reason).toContain("wait for a second day's value, then free-add if he clears");
    const both = new Map(todayMap); both.set(idOf("Chimere Dike"), boost);
    const P = asPrior(both, "2026-12-01");
    const m = planOne(cand("Chimere Dike", P, { onWaivers: true, points: boost }), stateFor(P), DEFAULT_WAIVERS);
    expect(m.kind).toBe("waiver-claim");
    expect(m.drop).toBe("Jordyn Tyson");
    function Tyson() { return tradePlayer(idOf("Jordyn Tyson")); }
  });

  test("lineup route: a newcomer who starts today (+5 or more) but not on the earlier day waits; on both days he is added", () => {
    // 15 this week (Diggs, the weakest starter, is 14): the week lifts under the rental bar, so only the season gates decide.
    const wp = wpWith(["Starter WR", 15]);
    const st = (prior: PriorValues): RosterState => stateFor(prior, { weekPoints: wp, canFill: plays(wp) });
    const today = { points: 80, seasonPoints: 150 }; // Diggs, the weakest starter, is 64.6
    const earlyOut = new Map(todayMap);
    const newcomer = made("Starter WR", today);
    // Earlier day: 55, under Diggs, and +3.4 over Tyson on the bench: neither route clears.
    const P1 = asPrior(new Map(earlyOut), "2026-12-01");
    const wait = planOne({ ...newcomer, priorPoints: 55 }, st(P1), DEFAULT_WAIVERS);
    expect(wait.gainPts).toBeGreaterThanOrEqual(DEFAULT_WAIVERS.freeAddMarginPts);
    expect(wait.kind).toBe("wait");
    expect(wait.reason).toContain("2026-12-01");
    expect(wait.reason).toContain("one day old");
    const both = planOne({ ...newcomer, priorPoints: 80 }, st(P1), DEFAULT_WAIVERS);
    expect(both.kind).toBe("free-add");
    expect(both.startsForUs).toBe(true);
  });

  test("lineup route fails closed: a starter of ours with no value on the earlier day makes the lineup gain unknown", () => {
    // Stefon Diggs (starter, WR) and Tyson (the cut, so the bench route is unknown too) are missing from the earlier table.
    // Read as 0, Diggs would drop out of the earlier lineup and inflate the newcomer's earlier gain.
    const wp = wpWith(["Starter WR", 15]);
    const P = asPrior(new Map(todayMap), "2026-12-01");
    const base = stateFor(P, { weekPoints: wp, canFill: plays(wp) });
    const roster = base.roster.map((p) => (p.name === "Stefon Diggs" || p.name === "Jordyn Tyson" ? { ...p, priorPoints: undefined } : p));
    const newcomer = { ...made("Starter WR", { points: 80, seasonPoints: 150 }), priorPoints: 80 };
    const m = planOne(newcomer, { ...base, roster }, DEFAULT_WAIVERS);
    expect(m.gainPts).toBeGreaterThanOrEqual(DEFAULT_WAIVERS.freeAddMarginPts);
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("Stefon Diggs has no value on 2026-12-01");
    // A body worth 0 today with no row (a defense the table does not list) does not null it.
    const zero = base.roster.map((p) => (p.name === "Pittsburgh Steelers" ? { ...p, points: 0, priorPoints: undefined } : p));
    expect(planOne({ ...newcomer }, { ...base, roster: zero }, DEFAULT_WAIVERS).kind).toBe("free-add");
  });

  test("lineup route across a week rollover: the earlier gain is scaled to today's horizon", () => {
    // The earlier day (week 12, 6 weeks left) read the newcomer 5.5 over the weakest starter (Diggs, 64.6), Tyson just under him
    // so the bench route is 5.6 (under its 6.0 bar). 5.5 passes the 5-point bar unscaled and fails it over today's 5 weeks (4.6).
    const wp = wpWith(["Starter WR", 15]);
    const run = (priorWeeksLeft: number) => {
      const points = new Map(todayMap); points.set(idOf("Jordyn Tyson"), 64.5);
      const P: PriorValues = { day: "2026-12-01", week: LAST_WEEK - priorWeeksLeft + 1, weeksLeft: priorWeeksLeft, at: 0, points };
      return planOne({ ...made("Starter WR", { points: 80, seasonPoints: 150 }), priorPoints: 70.1 }, stateFor(P, { weekPoints: wp, canFill: plays(wp) }), DEFAULT_WAIVERS);
    };
    const rolled = run(6);
    expect(rolled.gainPts).toBeGreaterThanOrEqual(DEFAULT_WAIVERS.freeAddMarginPts);
    expect(rolled.kind).toBe("wait");
    expect(rolled.reason).toContain("+4.6 on 2026-12-01's value");
    expect(run(5).kind).toBe("free-add");
  });

  test("not bound: an open bench slot with prior null is unchanged", () => {
    // No man on IR, so no forecast return cuts anybody later: the seat costs nobody.
    const run = (prior: PriorValues | null | undefined) =>
      planOne(made("Depth WR", { points: 150, seasonPoints: 150, priorPoints: undefined }), stateFor(prior, { openBenchSlots: 1, reserve: [] }, stateFor(prior).roster.filter((p) => p.name !== "Chig Okonkwo")), DEFAULT_WAIVERS);
    const withNull = run(null);
    const noHistory = run(undefined);
    expect(withNull).toEqual(noHistory);
    expect(withNull.kind).toBe("free-add");
    expect(withNull.reason).not.toContain("second day");
  });

  test("not bound: a spare kicker's seat with prior null is unchanged", () => {
    const wp = wpWith(["New Kicker", 0], ["Spare Kicker", 0]);
    const spare = (prior: PriorValues | null | undefined): RailPlayer => withPrior({ name: "Spare Kicker", position: "K", points: 20, seasonPoints: 20, playerId: "99901" }, prior);
    const kicker = made("New Kicker", { position: "K", points: 40, seasonPoints: 40, playerId: "99902" });
    const run = (prior: PriorValues | null | undefined) => {
      const base = stateFor(prior).roster.filter((p) => p.name !== "Chig Okonkwo");
      return planOne(kicker, stateFor(prior, { weekPoints: wp, canFill: plays(wp) }, [...base, spare(prior)]), DEFAULT_WAIVERS);
    };
    expect(run(null)).toEqual(run(undefined));
  });

  test("a rental into a skill body's seat who was worth more than the newcomer on the earlier day is not a rental", () => {
    const wp = wpWith(["Rental WR", 22]);
    const rental = made("Rental WR", { points: 52.6, seasonPoints: 60 });
    const run = (rentalPrior: number) => planOne({ ...rental, priorPoints: rentalPrior }, stateFor(DAY1, { weekPoints: wp, canFill: plays(wp) }), DEFAULT_WAIVERS);
    const worse = run(50); // Tyson read 55.5 on the earlier day
    expect(worse.rental).toBe(false);
    expect(worse.kind === "free-add" && worse.drop === "Jordyn Tyson").toBe(false);
    const level = run(56);
    expect(level.kind).toBe("free-add");
    expect(level.rental).toBe(true);
    expect(level.drop).toBe("Jordyn Tyson");
  });

  test("surplus: a swap against a surplus QB needs only the newcomer's own earlier value (a surplus man is worth zero)", () => {
    const base = stateFor(DAY1).roster.map((p) => (p.name === "Chig Okonkwo" ? { ...p, name: "Third QB", position: "QB", points: 40, seasonPoints: 40, priorPoints: 40, playerId: "99903" } : p));
    const roster = markSurplus(base);
    expect(roster.find((p) => p.name === "Third QB")!.priorPoints).toBe(0);
    const wp = wpWith(["New QB", 0]);
    const st = stateFor(DAY1, { weekPoints: wp, canFill: plays(wp) }, roster);
    // 80 beats Prescott (71.6), our QB2: he is inside the depth cap after the move (surplus-newcomer.replay.test.ts).
    const qb = made("New QB", { position: "QB", points: 80, seasonPoints: 50 });
    const m = planOne({ ...qb, priorPoints: 75 }, st, DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Third QB");
    const unknown = planOne(qb, st, DEFAULT_WAIVERS);
    expect(unknown.kind).toBe("wait");
  });

  test("Golden for Downs: a healthy newcomer with level season numbers whose margin holds on both days is added", () => {
    const tyson = tradePlayer(idOf("Jordyn Tyson"));
    const golden = made("Golden WR", { points: tyson.points + 6, seasonPoints: tyson.seasonPoints });
    const wp = wpWith(["Golden WR", 9]);
    const P = asPrior(new Map(day1Map), "2026-12-01");
    const st = stateFor(P, { weekPoints: wp, canFill: plays(wp) });
    const m = planOne({ ...golden, priorPoints: 55.5 + 6 }, st, DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
    expect(planOne({ ...golden, priorPoints: 55.5 + 2 }, st, DEFAULT_WAIVERS).kind).toBe("wait");
  });
});
