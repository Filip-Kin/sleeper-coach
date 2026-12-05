// Replay of the 12-05 11:02 ET waiver-confirm (claims-only) on the league as
// captured at 10:40 (incidents/league-2026-12-05.json, week 13). Our third
// quarterback Dak Prescott is surplus (markSurplus: worth zero). Josh Downs is
// on waivers; every other candidate is a free agent. The plain plan's one
// claim is Downs for Prescott (+44.3 ROS); the free adds for the same seat
// (Charbonnet +57, Douglas +52.5, Tyson +51.5) rank first. Prior-day values
// EQUAL today's; healthRead is absent.
import { describe, expect, test } from "bun:test";
import { planWaivers, bestClaim, claimAfterFreeAdds, landMove, DEFAULT_WAIVERS, type AvailablePlayer, type RosterState } from "./waivers.ts";
import type { RailPlayer } from "./rails.ts";
import { openFixture } from "./incidents/fixture.ts";
import raw from "./incidents/league-2026-12-05.json";
import { weeksLeft, notPlaying, markSurplus } from "./value.ts";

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
function stateFor(over: Partial<RosterState> = {}): RosterState {
  const active = markSurplus(mine.players.filter((id) => !mine.reserve.includes(id)).map((id) => withPrior(tradePlayer(id, { onIr: false }))));
  return { roster: active, reserve: [], openBenchSlots: 0, openIrSlots: 0, startingSlots: SLOTS, irEligible,
    currentStarters: mine.starters.map((id) => LEAGUE.players[id]!.name), weeksLeft: weeks, priorityFree: false, weekPoints, canFill: plays(weekPoints),
    prior: { day: "2026-12-05", weeksLeft: weeks }, ...over };
}
const cand = (name: string, extra: Partial<AvailablePlayer> = {}): AvailablePlayer => ({ ...withPrior(tradePlayer(idOf(name))), onWaivers: false, ...extra });
const pool = (downs: Partial<AvailablePlayer> = {}, over: Record<string, Partial<AvailablePlayer>> = {}): AvailablePlayer[] =>
  ["QB", "RB", "WR", "TE"].flatMap((pos) => availableAt(pos)).map((p) => cand(p.name, p.name === "Josh Downs" ? { onWaivers: true, ...downs } : over[p.name] ?? {}));
const val = (v: number): Partial<AvailablePlayer> => ({ points: v, priorPoints: v });

const names = (ms: { add: string }[]): string[] => ms.map((m) => m.add);
const who = (ps: { name: string }[]): string[] => ps.map((p) => p.name);

describe("a claim is planned on the roster the free adds leave (2026-12-05)", () => {
  test("1. as deployed: the plain plan's claim is Josh Downs dropping Dak Prescott, behind free adds for the same seat", () => {
    const moves = planWaivers(pool(), stateFor(), DEFAULT_WAIVERS);
    const claim = bestClaim(moves)!;
    expect([claim.add, claim.drop, claim.benchGainPts]).toEqual(["Josh Downs", "Dak Prescott", 44.3]);
    const frees = moves.filter((m) => m.kind === "free-add");
    expect(names(frees).slice(0, 3)).toEqual(["Zach Charbonnet", "Caleb Douglas", "Jordyn Tyson"]);
    expect(frees.slice(0, 3).map((m) => m.drop)).toEqual(["Dak Prescott", "Dak Prescott", "Dak Prescott"]);
  });

  test("2. after the free adds the seat is gone: the first free add lands dropping Prescott and no claim remains", () => {
    const r = claimAfterFreeAdds(pool(), stateFor(), DEFAULT_WAIVERS);
    expect(r.landed.map((m) => [m.add, m.drop, m.kind])).toEqual([["Zach Charbonnet", "Dak Prescott", "free-add"]]);
    expect(r.claim).toBeNull(); // no other cut clears the claim bar
  });

  test("3. no free add for the seat: the claim is the plain plan's, nothing landed", () => {
    const allWaivers = pool().map((p) => ({ ...p, onWaivers: true }));
    expect(planWaivers(allWaivers, stateFor(), DEFAULT_WAIVERS).some((m) => m.kind === "free-add")).toBe(false);
    const r = claimAfterFreeAdds(allWaivers, stateFor(), DEFAULT_WAIVERS);
    expect(r.landed).toEqual([]);
    expect(r.claim).toEqual(bestClaim(planWaivers(allWaivers, stateFor(), DEFAULT_WAIVERS)));
    expect([r.claim!.add, r.claim!.drop]).toEqual(["Zach Charbonnet", "Dak Prescott"]);
    // Only Downs left in the pool: Downs for Prescott, as before.
    const only = [cand("Josh Downs", { onWaivers: true })];
    const o = claimAfterFreeAdds(only, stateFor(), DEFAULT_WAIVERS);
    expect(o.landed).toEqual([]);
    expect([o.claim!.add, o.claim!.drop]).toEqual(["Josh Downs", "Dak Prescott"]);
  });

  test("4. landMove is pure and lands each branch as applyLanded did", () => {
    const wr = (name: string, extra: Partial<RailPlayer> = {}): RailPlayer => ({ name, position: "WR", points: 50, ...extra });
    const inc: AvailablePlayer = { ...wr("New", { health: { state: "clear", why: "full practice" }, priorPoints: 49 }), onWaivers: false };
    const other: AvailablePlayer = { ...wr("Other"), onWaivers: false };
    const st: RosterState = { roster: [wr("A"), wr("B", { injuryStatus: "Out" })], reserve: [wr("R", { onIr: true })], openBenchSlots: 1, openIrSlots: 1, startingSlots: ["WR"], healthRead: true, weekPoints: new Map([["A", 5]]), prior: { day: "d", weeksLeft: 3 } };
    const pool0 = [inc, other];
    const snap = JSON.stringify([pool0, st.roster, st.reserve, st.openBenchSlots, st.openIrSlots]);
    const base = { add: "New", drop: null, irStash: null, dropPath: "bench-slot" as const };
    // a drop: he leaves the roster, the newcomer joins, slots stay
    const d = landMove(pool0, st, { ...base, drop: "A", dropPath: "drop" }, false);
    expect(who(d.state.roster)).toEqual(["B", "New"]);
    expect(who(d.available)).toEqual(["Other"]);
    expect([d.state.openBenchSlots, d.state.openIrSlots]).toEqual([1, 1]);
    expect(d.state.roster.find((p) => p.name === "New")).toEqual(inc); // health and priorPoints carry over, no claimAdd
    expect(d.state.healthRead).toBe(true);
    expect(d.state.weekPoints).toBe(st.weekPoints);
    expect(d.state.prior).toEqual(st.prior);
    // a claim: the newcomer is marked claimAdd
    const c = landMove(pool0, st, { ...base, drop: "A", dropPath: "drop" }, true);
    expect(c.state.roster.find((p) => p.name === "New")).toMatchObject({ claimAdd: true, health: inc.health, priorPoints: 49 });
    // an ir-stash: B leaves the active roster for reserve (onIr), an IR slot is used, the bench slot is not
    const i = landMove(pool0, st, { ...base, irStash: "B", dropPath: "ir-stash" }, false);
    expect(who(i.state.roster)).toEqual(["A", "New"]);
    expect(i.state.reserve!.map((p) => [p.name, p.onIr])).toEqual([["R", true], ["B", true]]);
    expect([i.state.openBenchSlots, i.state.openIrSlots]).toEqual([1, 0]);
    // a no-drop add uses an open bench slot, never below zero
    const n = landMove(pool0, st, base, false);
    expect(who(n.state.roster)).toEqual(["A", "B", "New"]);
    expect([n.state.openBenchSlots, n.state.openIrSlots]).toEqual([0, 1]);
    expect(landMove(pool0, n.state, { ...base, add: "Other" }, false).state.openBenchSlots).toBe(0);
    // a newcomer not in the pool changes nothing but the slots (as applyLanded)
    expect(who(landMove(pool0, st, { ...base, add: "Ghost" }, false).state.roster)).toEqual(["A", "B"]);
    // inputs untouched
    expect(JSON.stringify([pool0, st.roster, st.reserve, st.openBenchSlots, st.openIrSlots])).toBe(snap);
  });

  test("5. at most maxAdds free adds are simulated", () => {
    // Downs 90 ties Charbonnet 90 for the open slot, so the claim waits behind the adds.
    const ex = { "Zach Charbonnet": val(90), "Chig Okonkwo": val(20) };
    const st = (): RosterState => stateFor({ openBenchSlots: 1 });
    const p = (): AvailablePlayer[] => pool(val(90), ex);
    expect(bestClaim(planWaivers(p(), st(), DEFAULT_WAIVERS))!.drop).toBeNull();
    const two = claimAfterFreeAdds(p(), st(), DEFAULT_WAIVERS);
    expect(two.landed.map((m) => [m.add, m.drop])).toEqual([["Zach Charbonnet", null], ["Caleb Douglas", "Dak Prescott"]]);
    const one = claimAfterFreeAdds(p(), st(), DEFAULT_WAIVERS, new Set(), 1);
    expect(one.landed.map((m) => m.add)).toEqual(["Zach Charbonnet"]);
    expect([one.claim!.add, one.claim!.drop]).toEqual(["Josh Downs", "Dak Prescott"]); // the slot is taken, Prescott's seat is still open
    expect(two.landed.length).toBe(2); // three seats would land three; here only two exist
    const none = claimAfterFreeAdds(p(), st(), DEFAULT_WAIVERS, new Set(), 0);
    expect(none.landed).toEqual([]);
    expect(none.claim!.add).toBe("Josh Downs"); // nothing simulated: the plain plan's claim
  });
  test("7. a better waiver man than every free add keeps his claim; the free adds find other seats", () => {
    // Downs at 64 (Charbonnet is 57): the plain claim stands, nothing simulated.
    const r = claimAfterFreeAdds(pool(val(64)), stateFor(), DEFAULT_WAIVERS);
    expect(r.landed).toEqual([]);
    expect([r.claim!.add, r.claim!.drop, r.claim!.benchGainPts]).toEqual(["Josh Downs", "Dak Prescott", 64]);
    expect(r.claim).toEqual(bestClaim(planWaivers(pool(val(64)), stateFor(), DEFAULT_WAIVERS)));
  });

  test("8. a tie on both measures goes to the free man", () => {
    const r = claimAfterFreeAdds(pool(val(57)), stateFor(), DEFAULT_WAIVERS);
    const plain = bestClaim(planWaivers(pool(val(57)), stateFor(), DEFAULT_WAIVERS))!;
    expect([plain.add, plain.drop, plain.gainPts, plain.benchGainPts]).toEqual(["Josh Downs", "Dak Prescott", 0, 57]);
    expect(r.landed.map((m) => [m.add, m.drop])).toEqual([["Zach Charbonnet", "Dak Prescott"]]);
    expect(r.claim).toBeNull();
    // A hair below the free man still defers; a hair above does not.
    expect(claimAfterFreeAdds(pool(val(56.9)), stateFor(), DEFAULT_WAIVERS).landed.length).toBe(1);
    expect(claimAfterFreeAdds(pool(val(57.1)), stateFor(), DEFAULT_WAIVERS).landed).toEqual([]);
  });

  test("9. a claim that remains after the adds: Downs 70 against Charbonnet 90 claims against Ladd McConkey", () => {
    const ex = { "Zach Charbonnet": { ...val(90), seasonPoints: 330 } };
    const plain = bestClaim(planWaivers(pool(val(70), ex), stateFor(), DEFAULT_WAIVERS))!;
    expect([plain.add, plain.drop]).toEqual(["Josh Downs", "Dak Prescott"]);
    const r = claimAfterFreeAdds(pool(val(70), ex), stateFor(), DEFAULT_WAIVERS);
    expect(r.landed.map((m) => [m.add, m.drop])).toEqual([["Zach Charbonnet", "Dak Prescott"]]);
    expect([r.claim!.add, r.claim!.drop, r.claim!.benchGainPts]).toEqual(["Josh Downs", "Ladd McConkey", 12]);
  });

  test("10. Downs 100 against Okonkwo 47.6 as first free add: Downs is better, so he claims for Prescott with nothing simulated", () => {
    const trim = pool(val(100), { "Zach Charbonnet": val(40) }).filter((p) => ["Josh Downs", "Chig Okonkwo", "Zach Charbonnet"].includes(p.name));
    const moves = planWaivers(trim, stateFor(), DEFAULT_WAIVERS);
    expect(moves[0]).toMatchObject({ kind: "free-add", add: "Chig Okonkwo", drop: "Dak Prescott" });
    const r = claimAfterFreeAdds(trim, stateFor(), DEFAULT_WAIVERS);
    expect(r.landed).toEqual([]);
    expect([r.claim!.add, r.claim!.drop]).toEqual(["Josh Downs", "Dak Prescott"]);
  });

  test("11. the fresh-newcomer guard: a claim that would cut a man the simulation just added is no claim", () => {
    // Downs 90 ties Charbonnet 90 for the one open slot, so the adds go first:
    // Charbonnet into the slot, Douglas for Prescott. Downs then plans a cut of one of them.
    const ex = { "Zach Charbonnet": val(90), "Chig Okonkwo": val(20) };
    const p = (): AvailablePlayer[] => pool(val(90), ex);
    const st = (): RosterState => stateFor({ openBenchSlots: 1 });
    const r = claimAfterFreeAdds(p(), st(), DEFAULT_WAIVERS);
    expect(r.landed.map((m) => m.add)).toEqual(["Zach Charbonnet", "Caleb Douglas"]);
    expect(r.claim).toBeNull();
    // Without the guard the claim would be this one.
    let pl = p(); let s2 = st();
    for (const m of r.landed) ({ available: pl, state: s2 } = landMove(pl, s2, m, false));
    const raw2 = bestClaim(planWaivers(pl, s2, DEFAULT_WAIVERS))!;
    expect(r.landed.map((m) => m.add)).toContain(raw2.drop!);
  });

  test("12. no plain claim: no claim, nothing simulated", () => {
    const freeOnly = pool().map((p) => (p.name === "Josh Downs" ? { ...p, onWaivers: false } : p));
    expect(bestClaim(planWaivers(freeOnly, stateFor(), DEFAULT_WAIVERS))).toBeNull();
    expect(claimAfterFreeAdds(freeOnly, stateFor(), DEFAULT_WAIVERS)).toEqual({ claim: null, landed: [] });
    // An open slot absorbs Downs at 44.3: no plain claim there either (a claim that appears only after adds land is the next run's).
    expect(claimAfterFreeAdds(pool(), stateFor({ openBenchSlots: 1 }), DEFAULT_WAIVERS)).toEqual({ claim: null, landed: [] });
  });

  test("6. priority free (last in the queue): claims cost nothing, the claim after the adds is still not Downs for Prescott", () => {
    const st = (): RosterState => stateFor({ priorityFree: true });
    expect(bestClaim(planWaivers(pool(), st(), DEFAULT_WAIVERS))!.add).toBe("Josh Downs");
    const r = claimAfterFreeAdds(pool(), st(), DEFAULT_WAIVERS);
    expect(r.landed.map((m) => [m.add, m.drop])).toEqual([["Zach Charbonnet", "Dak Prescott"]]);
    expect(r.claim).toBeNull();
    // The state we passed is untouched: Prescott is still ours.
    expect(who(st().roster)).toContain("Dak Prescott");
  });
});
