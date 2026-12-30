// Replay of Wed 2026-12-30, week 17 (the last scoring week): Mike Evans
// (2216) Questionable on injured reserve, sixteen active, nobody IR-eligible,
// so the forced cut of Caleb Douglas (13296) was held to Fri 1 Jan 18:00 ET
// and every waiver run logged `waiver-held`. The same minute the planner's
// best free add was "Antonio Williams / drop Caleb Douglas": the add's cut and
// the hold's cut were the same man, so the hold protected nobody. The pass
// under test is reconcileReserve itself over incidents/held-moves-2026-12-30
// (its note says what was captured and what was reconstructed).
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import raw from "../analysis/incidents/held-moves-2026-12-30.json";
import { buildRosterView } from "../analysis/roster-view.ts";
import type { RailPlayer } from "../analysis/rails.ts";
import type { Roster } from "../sleeper/types.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";
import { reconcileReserve, currentReserveHold, resetReserveState, type ReserveIo } from "./reserve-reconcile.ts";
import { DropIntentStore } from "./drop-intent.ts";
import { NO_PENDING } from "./pending-claims.ts";
import type { HeldMoves } from "./held-moves.ts";

const M = 60_000;
const HOLD_UNTIL = 1798844400000; // Fri 2027-01-01 18:00 ET
const LOOK_1 = Date.parse("2026-12-30T14:17:01Z"); // the shadow run's minute
const LOOK_2 = LOOK_1 + 31 * M;
const THU = Date.parse("2027-01-01T01:15:00Z"); // Thu 31 Dec 20:15 ET
const EVANS = "2216";
const DOUGLAS = "13296";
const STORE = `${tmpdir()}/sleeper-coach-test/held-moves-replay-${process.pid}.json`;
const games = raw.games as ScheduleGame[];
type Id = keyof typeof raw.players;
const fx = (id: string) => raw.players[id as Id];

function roster(reserve: string[], players: string[]): Roster {
  const player_map: NonNullable<Roster["player_map"]> = {};
  for (const id of players) {
    const p = fx(id);
    if (p.position === "DEF") continue;
    const [first, ...rest] = p.name.split(" ");
    player_map[id] = { player_id: id, first_name: first ?? "", last_name: rest.join(" "), position: p.position, fantasy_positions: [p.position], team: p.team, status: "Active", injury_status: p.injuryStatus, news_updated: null };
  }
  return { roster_id: 3, owner_id: "u", players, starters: raw.roster.starters, reserve, keepers: null, settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 }, player_map };
}
const rail: RailPlayer[] = raw.roster.players.map((id) => {
  const p = fx(id);
  return { playerId: id, name: p.name, position: p.position, points: p.value, seasonPoints: p.seasonPoints, seasonRank: p.seasonRank, injuryStatus: p.injuryStatus ?? undefined, onIr: raw.roster.reserve.includes(id), bye: p.bye ?? undefined };
});

/** The record the blocked run left: the logged best free add. */
const record = (at: number, over: Partial<HeldMoves> = {}): HeldMoves => ({
  at, season: "2026", week: 17, stale: [EVANS], kinds: ["add", "claim"],
  moves: [{ kind: "add", add: raw.newcomer.name, addId: raw.newcomer.playerId, drop: "Caleb Douglas", dropId: DOUGLAS, weekGain: 0, kickoff: 1798925400000, forWeek: 17 }],
  ...over,
});

/** A kicker swap with week gain before the hold ends; its drop is not the
 *  man the hold would cut, so only his lineup role decides. */
const kickerSwap = (at: number): HeldMoves => record(at, {
  moves: [{ kind: "stream", add: "Thursday Kicker", addId: "k-new", drop: "Evan McPherson", dropId: "7839", weekGain: 2, kickoff: THU, forWeek: 17 }],
});

function setup(over: Partial<ReserveIo> = {}) {
  resetReserveState();
  rmSync(STORE, { force: true });
  const world = { reserve: [...raw.roster.reserve], players: [...raw.roster.players], held: null as HeldMoves | null };
  const log = { drops: [] as string[][], writes: [] as string[][], events: [] as { type: string; summary: string; meta: Record<string, unknown> }[], replans: 0 };
  /** What the confirming waiver run does to the record. */
  const replan = { run: async (_at: number): Promise<number> => 0 };
  let clock = LOOK_1;
  const io: ReserveIo = {
    league: async () => ({ settings: raw.settings, roster_positions: raw.rosterPositions, scoring_settings: {} }) as unknown as Awaited<ReturnType<ReserveIo["league"]>>,
    rosterView: async () => buildRosterView(roster(world.reserve, world.players)),
    nflState: async () => ({ week: 17, season: "2026" }),
    weekSchedule: async () => games,
    snapshot: async () => ({ ourRosterId: 3, rosterOf: new Map([[3, rail]]), playerById: new Map() }),
    scheduleContext: async () => ({ upcomingWeeks: [17], remainingWeeks: 1, headToHeadRemaining: 0 }),
    currentStarters: async () => raw.roster.starters,
    pendingClaimPlayers: async () => NO_PENDING,
    loadStartableThisWeek: async () => (body) => fx(body.playerId ?? "").points > 0,
    loadWeekFacts: async () => ({ known: true, startable: () => true, points: (p) => fx(p.playerId ?? "")?.points ?? 0, teamOf: () => null, begun: () => false }),
    dropPlayers: async (_gql, ids) => { log.drops.push(ids); world.players = world.players.filter((id) => !ids.includes(id)); },
    updateReserve: async (_gql, reserve) => { log.writes.push(reserve); world.reserve = reserve; return reserve; },
    cancelWaiverClaim: async () => { throw new Error("no claim"); },
    stashRefusals: () => [],
    freezeState: () => ({ frozen: false, reason: "" }),
    logEvent: (_a, type, summary, meta) => { log.events.push({ type, summary, meta: (meta ?? {}) as Record<string, unknown> }); },
    sendAlert: async () => {},
    heldMoves: () => world.held,
    replanHeld: async () => { log.replans++; return replan.run(clock); },
    ...over,
  };
  const intents = new DropIntentStore(STORE);
  const look = (now: number) => { clock = now; return reconcileReserve({ gql: async () => ({}), tokenReady: async () => true, now, intents, io }); };
  return { world, log, replan, intents, look };
}
afterAll(() => rmSync(STORE, { force: true }));

describe("2026-12-30: the final-report hold against the move it blocks", () => {
  test("the fixture is the incident roster", () => {
    expect(raw.roster.players.length - raw.roster.reserve.length).toBe(16);
    expect(raw.roster.reserve).toEqual([EVANS]);
    expect(raw.roster.players).toContain(DOUGLAS);
  });

  test("no record: held to Fri 18:00 ET, nothing written", async () => {
    const { log, look } = setup();
    const plan = await look(LOOK_1);
    expect(plan?.action).toBe("hold");
    expect(plan?.holdUntil).toBe(HOLD_UNTIL);
    expect(plan?.drop?.playerId).toBe(DOUGLAS);
    expect(log.drops).toEqual([]);
    expect(log.writes).toEqual([]);
  });

  test("the blocked add drops the same man: look 1 records the cut, writes nothing", async () => {
    const { world, log, look, intents } = setup();
    world.held = record(LOOK_1 - M);
    expect(await look(LOOK_1)).toBeNull();
    expect(intents.all().map((i) => i.key)).toEqual([`ir-activate:${EVANS}:activate:${DOUGLAS}`]);
    const e = log.events.find((x) => x.type === "ir-activate-intent")!;
    expect(e.meta.yield).toBe(true);
    expect(e.summary).toContain("Antonio Williams");
    expect(currentReserveHold(LOOK_1 + 1)).toBeNull();
    // Between the looks: the decision stands, nobody runs anything.
    expect(await look(LOOK_1 + 10 * M)).toBeNull();
    expect(intents.all()).toHaveLength(1);
    expect(log.replans).toBe(0);
    expect(log.drops).toEqual([]);
  });

  test("31 minutes on, a fresh run plans it again: Douglas is cut and Evans activated", async () => {
    const { world, log, replan, look } = setup();
    world.held = record(LOOK_1 - M);
    replan.run = async (at) => { world.held = record(at); return 0; };
    await look(LOOK_1);
    const plan = await look(LOOK_2);
    expect(log.replans).toBe(1);
    expect(plan?.action).toBe("activate");
    expect(log.drops).toEqual([[DOUGLAS]]);
    expect(log.writes).toEqual([[]]);
    expect(log.events.find((x) => x.type === "ir-activated")!.meta.yield).toBe(true);
  });

  test("the fresh run no longer plans it: held again, intent forgotten, said once", async () => {
    const { world, log, replan, look, intents } = setup();
    world.held = record(LOOK_1 - M);
    replan.run = async (at) => { world.held = record(at, { moves: [] }); return 0; };
    await look(LOOK_1);
    const plan = await look(LOOK_2);
    expect(plan?.action).toBe("hold");
    expect(log.drops).toEqual([]);
    expect(log.writes).toEqual([]);
    expect(intents.all()).toEqual([]);
    expect(log.events.filter((x) => x.summary.includes("no longer ends the hold"))).toHaveLength(1);
    // Held: not run again at the next poll.
    expect(await look(LOOK_2 + 2 * M)).toBeNull();
    expect(log.replans).toBe(1);
  });

  test("the fresh run fails: the old record does not confirm, held", async () => {
    const { world, log, replan, look, intents } = setup();
    world.held = record(LOOK_1 - M);
    replan.run = async () => 1;
    await look(LOOK_1);
    const plan = await look(LOOK_2);
    expect(log.replans).toBe(1);
    expect(plan?.action).toBe("hold");
    expect(log.drops).toEqual([]);
    expect(intents.all()).toEqual([]);
  });

  test("a record written after a hold look is read at the next poll, not in an hour", async () => {
    const { world, log, look, intents } = setup();
    expect((await look(LOOK_1))?.action).toBe("hold");
    expect(await look(LOOK_1 + 2 * M)).toBeNull();
    world.held = record(LOOK_1 + 3 * M);
    await look(LOOK_1 + 4 * M);
    expect(intents.all()).toHaveLength(1);
    expect(log.drops).toEqual([]);
  });

  test("a record written just after look 1 is stale at the write: planned again", async () => {
    const { world, log, replan, look } = setup();
    world.held = record(LOOK_1 - M);
    replan.run = async (at) => { world.held = record(at); return 0; };
    await look(LOOK_1);
    world.held = record(LOOK_1 + M);
    await look(LOOK_2);
    expect(log.replans).toBe(1);
    expect(log.drops).toEqual([[DOUGLAS]]);
  });

  /** Look 1, then look 2 and two more looks with a game on, then `after`
   *  three hours later with none. */
  async function locked(after: (at: number) => HeldMoves) {
    const s = setup();
    const { world, log, replan, look } = s;
    world.held = record(LOOK_1 - M);
    replan.run = async (at) => { world.held = record(at); return 0; };
    await look(LOOK_1);
    const g = games[0]!;
    const was = { ...g };
    Object.assign(g, { startTime: LOOK_2 - M, status: "in_game" });
    try {
      for (const t of [LOOK_2, LOOK_2 + 11 * M, LOOK_2 + 22 * M]) expect(await look(t)).toBeNull();
      expect(log.replans).toBe(1);
      expect(log.drops).toEqual([]);
      expect(s.intents.all()).toHaveLength(1);
    } finally { Object.assign(g, was); }
    replan.run = async (at) => { world.held = after(at); return 0; };
    return { ...s, plan: await look(LOOK_2 + 180 * M) };
  }

  test("a game in progress keeps the confirmed cut; the first open look plans again, then writes", async () => {
    const { log } = await locked((at) => record(at));
    expect(log.replans).toBe(2);
    expect(log.drops).toEqual([[DOUGLAS]]);
  });

  test("after the lock the fresh run no longer has the move: held, nobody cut", async () => {
    const { log, plan } = await locked((at) => record(at, { moves: [] }));
    expect(log.replans).toBe(2);
    expect(plan?.action).toBe("hold");
    expect(log.drops).toEqual([]);
    expect(log.writes).toEqual([]);
  });

  test("the hold after a second run says whether the run failed or planned differently", async () => {
    const cases: [(w: { held: HeldMoves | null }, at: number) => number, string][] = [
      [() => 1, "failed (exit 1)"],
      [() => 0, "failed (no new record)"],
      [(w, at) => { w.held = record(at, { moves: [] }); return 0; }, "no longer ends the hold"],
    ];
    for (const [run, said] of cases) {
      const { world, log, replan, look } = setup();
      world.held = record(LOOK_1 - M);
      replan.run = async (at) => run(world, at);
      await look(LOOK_1);
      expect((await look(LOOK_2))?.action).toBe("hold");
      expect(log.events.filter((x) => x.type === "ir-activate-held").at(-1)!.summary).toContain(said);
    }
  });

  // What the pass feeds the rule-2 decision (lineupRole, holdYield).
  const facts = (points: (id: string) => number, known = true): ReserveIo["loadWeekFacts"] => async () => ({ known, startable: () => true, points: (p) => points(p.playerId ?? ""), teamOf: () => null, begun: () => false });
  async function rule2(over: Partial<ReserveIo>) {
    const s = setup(over);
    s.world.held = kickerSwap(LOOK_1 - M);
    return { ...s, plan: await s.look(LOOK_1) };
  }

  test("week gain, the cut man with no role this week: the cut is recorded", async () => {
    const { plan, intents, log } = await rule2({});
    expect(plan).toBeNull();
    expect(intents.all().map((i) => i.key)).toEqual([`ir-activate:${EVANS}:activate:${DOUGLAS}`]);
    expect(log.events.find((x) => x.type === "ir-activate-intent")!.summary).toContain("Thursday Kicker");
  });

  test("week gain, but the cut man is the first cover at his position: held", async () => {
    const { plan, intents } = await rule2({ loadWeekFacts: facts((id) => (id === DOUGLAS ? 12 : fx(id).points)) });
    expect(plan?.action).toBe("hold");
    expect(plan?.drop?.playerId).toBe(DOUGLAS);
    expect(intents.all()).toEqual([]);
  });

  test("week gain, but the starters read fails: held", async () => {
    const { plan, intents } = await rule2({ currentStarters: async () => { throw new Error("leg read failed"); } });
    expect(plan?.action).toBe("hold");
    expect(intents.all()).toEqual([]);
  });

  test("week gain, but this week's facts are unknown: held", async () => {
    const { plan, intents } = await rule2({ loadWeekFacts: facts((id) => fx(id).points, false) });
    expect(plan?.action).toBe("hold");
    expect(intents.all()).toEqual([]);
  });

  test("a claims-only record, another week, or another man: held as before", async () => {
    for (const rec of [record(LOOK_1 - M, { kinds: ["claim"], moves: [] }), record(LOOK_1 - M, { week: 16 }), record(LOOK_1 - M, { stale: ["1"] })]) {
      const { world, log, look, intents } = setup();
      world.held = rec;
      expect((await look(LOOK_1))?.action).toBe("hold");
      expect(intents.all()).toEqual([]);
      expect(log.drops).toEqual([]);
    }
  });
});
