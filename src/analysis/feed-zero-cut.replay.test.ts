// Replay of the free add of 2027-01-01 12:12 ET (week 17): Keenan Allen (WR69,
// 107 on the season) added, Mike Evans (WR20, 222 on the season) dropped, as
// "bench upgrade +10.8 ROS". Evans was Questionable, the feed had dropped his
// week to 0 on 12-30, and the cut went through before his final tag (Out came
// later). The rule that holds a man who has lost his week from the one value
// read the Sleeper tag only (Out, Doubtful); a zero week for a man with a real
// season projection is the same news (lost-week.ts).
//
// Sources, read on 2027-01-02: activity.jsonl (waiver-run 16:39Z, write-add
// 17:12Z, write-starters 12-31, lineup-auto, manual-move), coach.db
// value_history (12-31 and 01-01 values), the week table and season table
// (season points, teams). Marked "assumed" where no record holds it.
import { describe, expect, test } from "bun:test";
import { planOne, firstPass, planWaivers, landMove, DEFAULT_WAIVERS, type AvailablePlayer, type RosterState, type MoveKind } from "./waivers.ts";
import { lostWeek, markLostWeek, type LostWeekEvidence } from "./lost-week.ts";
import { startableThisWeek, type WeekProjection } from "./week-projections.ts";
import type { RailPlayer } from "./rails.ts";
import type { Position } from "../sleeper/types.ts";
import { swapMargins, cutWorth } from "../act/hand-cuts.ts";
import { LAST_WEEK } from "./value.ts";

const NOW = Date.parse("2027-01-01T16:39:15Z");
const SLOTS = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF"];

interface Man { id: string; name: string; position: Position; team: string; v1231: number; v0101: number; season: number; rank: number; status?: string }
const man = (id: string, name: string, position: Position, team: string, v1231: number, v0101: number, season: number, rank: number, status?: string): Man =>
  ({ id, name, position, team, v1231, v0101, season, rank, status });

// The 16 of 2027-01-01 (today's roster less Allen plus Evans). Statuses other
// than Evans (Questionable) and McCaffrey (Doubtful) are assumed blank or
// Questionable; none was IR-eligible that run ("no rostered player is
// IR-eligible right now"). Teams of the pool outside SF/CIN are assumed.
const MINE: Man[] = [
  man("13269", "Fernando Mendoza", "QB", "LV", 20.9, 20.7, 212.2, 28),
  man("4046", "Patrick Mahomes", "QB", "KC", 20.2, 20.2, 286.7, 14),
  man("8151", "Kenneth Walker III", "RB", "KC", 19.9, 19.9, 244, 11),
  man("9224", "Chase Brown", "RB", "CIN", 13.7, 13.7, 255.2, 7),
  man("4034", "Christian McCaffrey", "RB", "SF", 21.4, 0, 291, 3, "Doubtful"),
  man("7543", "Travis Etienne Jr.", "RB", "NO", 10.1, 10.1, 207.7, 18),
  man("13345", "Jonah Coleman", "RB", "DEN", 12.8, 12.8, 63.9, 59),
  man("7569", "Nico Collins", "WR", "HOU", 13.5, 13.5, 262, 6),
  man("11635", "Ladd McConkey", "WR", "LAC", 12.7, 12.7, 228.2, 14),
  man("7525", "DeVonta Smith", "WR", "PHI", 12.3, 11.9, 229.2, 13),
  man("2449", "Stefon Diggs", "WR", "WAS", 11.6, 11.4, 157.3, 52),
  man("13670", "Harrison Wallace III", "WR", "ARI", 11.7, 11.8, 0, 541),
  man("2216", "Mike Evans", "WR", "SF", 0, 0, 222.2, 20, "Questionable"),
  man("10859", "Sam LaPorta", "TE", "DET", 9.9, 9.9, 196.5, 5),
  man("7839", "Evan McPherson", "K", "CIN", 9.4, 9.4, 41.5, 10),
  man("PIT", "Pittsburgh Steelers", "DEF", "PIT", 7.8, 7.8, 88, 11),
];
const ALLEN = man("1479", "Keenan Allen", "WR", "SF", 10.5, 10.8, 106.8, 69);
const STARTERS = ["13269", "8151", "9224", "7569", "11635", "10859", "13345", "7525", "7839", "PIT"];
/** CIN played Thursday night; nobody else of ours had kicked off. */
const GAMES = [
  { away: "CIN", home: "CLE", startTime: Date.parse("2027-01-01T01:15:00Z") }, // opponent assumed
  { away: "PHI", home: "SF", startTime: Date.parse("2027-01-03T21:25:00Z") }, // time assumed
];

const row = (m: Man, points: number, extra: Partial<WeekProjection> = {}): WeekProjection => ({
  playerId: m.id, name: m.name, position: m.position, team: m.team, opponent: null, gameId: `g-${m.team}`,
  points, ptsPpr: points, injuryStatus: m.status ?? null, onBye: false, hasGame: true, stats: {}, ...extra,
});
/** The real rows of our men and Allen, padded to a usable table (assumed filler). */
function table(over: Record<string, Partial<WeekProjection>> = {}): Map<string, WeekProjection> {
  const rows = [...MINE, ALLEN].map((m) => row(m, m.v0101, over[m.id]));
  for (let i = 0; i < 120; i++) rows.push(row(man(`f${i}`, `Filler ${i}`, "WR", "NYG", 5, 5, 50, 100), 5));
  return new Map(rows.map((r) => [r.playerId, r]));
}
const evidence = (extra: Partial<LostWeekEvidence> = {}): LostWeekEvidence =>
  ({ week: 17, table: table(), reportedOut: new Map(), ...extra });

const rail = (m: Man): RailPlayer => ({
  playerId: m.id, name: m.name, position: m.position, points: m.v0101, priorPoints: m.v1231,
  seasonPoints: m.season, seasonRank: m.rank, injuryStatus: m.status,
});
const allen = (extra: Partial<AvailablePlayer> = {}): AvailablePlayer =>
  ({ ...rail(ALLEN), onWaivers: false, health: { state: "clear", why: "full practice, no designation" }, ...extra });

/** The planner's state of 16:39Z as the live run builds it: the roster marked
 *  by the shared helper. `marked: false` is a fixture that carries no flag. */
function state(opts: { ev?: LostWeekEvidence; marked?: boolean; roster?: RailPlayer[]; weeksLeft?: number; openIrSlots?: number; week?: Record<string, number>; starters?: string[] } = {}): RosterState {
  const ev = opts.ev ?? evidence();
  const base = opts.roster ?? MINE.map(rail);
  const roster = opts.marked === false ? base : markLostWeek(base, ev);
  const weekPoints = new Map<string, number>(MINE.map((m) => [m.name, m.v0101]));
  weekPoints.set("Keenan Allen", ALLEN.v0101);
  for (const [n, v] of Object.entries(opts.week ?? {})) weekPoints.set(n, v);
  const names = new Map([...MINE, ALLEN].map((m) => [m.id, m.name]));
  const starters = (opts.starters ?? STARTERS).map((id) => names.get(id)!);
  return {
    roster, reserve: [], openBenchSlots: 0, openIrSlots: opts.openIrSlots ?? 2, startingSlots: SLOTS,
    irEligible: (s) => ["IR", "PUP", "OUT", "SUS", "COV"].includes((s ?? "").trim().toUpperCase()),
    currentStarters: starters, weeksLeft: opts.weeksLeft ?? 1, priorityFree: false,
    weekPoints, weekLock: { slots: starters, begun: new Set(["Chase Brown", "Evan McPherson"]) },
    canFill: startableThisWeek(ev.table as Map<string, WeekProjection>, GAMES, NOW),
    prior: { day: "2026-12-31", weeksLeft: 1 }, healthRead: true, stashLocked: new Set(),
  };
}
const evans = rail(MINE.find((m) => m.name === "Mike Evans")!);
const barSeason = DEFAULT_WAIVERS.benchSwapMarginPerWeek * LAST_WEEK;

describe("2027-01-01, week 17: Allen for Evans on a feed week of zero", () => {
  test("the fixture is the case as filed: no flag, the planner drops Evans for Allen, +10.8 on the bench", () => {
    expect(evans.seasonPoints! - ALLEN.season).toBeGreaterThan(barSeason);
    const m = planOne(allen(), state({ marked: false }));
    expect({ kind: m.kind, drop: m.drop, gain: m.gainPts, bench: m.benchGainPts }).toEqual({ kind: "free-add", drop: "Mike Evans", gain: 0, bench: 10.8 });
  });

  test("with the week's facts he is held: a wait for the re-rate", () => {
    const m = planOne(allen(), state());
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("Tuesday re-rate");
    expect(m.reason).toContain("Mike Evans's feed reads 0 for week 17 under a Questionable tag");
  });

  test("the day check does not hold him (0 on both days): the hold is the lost week alone", () => {
    const s = state();
    s.roster = s.roster.map((p) => ({ ...p, priorPoints: p.points }));
    const m = planOne(allen({ priorPoints: ALLEN.v0101 }), s);
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("Tuesday re-rate");
  });

  test("the board files no add that cuts him, and on waivers no claim", () => {
    expect(planWaivers([allen()], state()).filter((m) => m.kind !== "wait")).toEqual([]);
    expect(planOne(allen({ onWaivers: true }), state()).kind).toBe("wait");
  });

  test("no one-week rental into his seat", () => {
    const m = planOne(allen({ points: 20 }), state({ week: { "Keenan Allen": 20 } }));
    expect(m.kind === "free-add" && m.drop === "Mike Evans").toBe(false);
  });

  test("a newcomer the season projection prefers by the bar is still the swap", () => {
    const m = planOne(allen({ seasonPoints: evans.seasonPoints! + barSeason }), state());
    expect({ kind: m.kind, drop: m.drop }).toEqual({ kind: "free-add", drop: "Mike Evans" });
  });

  test("the flag survives a landed move", () => {
    const next = landMove([allen({ name: "Other Body", playerId: "x" })], state(), { add: "Other Body", drop: "Stefon Diggs", irStash: null, dropPath: "drop" }, false);
    expect(next.state.roster.find((p) => p.name === "Mike Evans")!.lostWeek).toContain("reads 0");
  });
});

describe("what is and is not a lost week", () => {
  const blank = { ...evans, injuryStatus: undefined };
  test("feed zero: a game still to come, a season projection, any tag", () => {
    expect(lostWeek(evans, evidence())).toBe("Mike Evans's feed reads 0 for week 17 under a Questionable tag");
    expect(lostWeek(blank, evidence())).toBe("Mike Evans's feed reads 0 for week 17 under no injury tag");
  });
  test("still news once his team has played: a kicked-off row keeps its projection, so a 0 stays a 0", () => {
    const chase = { ...evans, playerId: "9224", name: "Chase Brown", position: "RB" }; // CIN played Thursday
    expect(lostWeek(chase, evidence({ table: table({ "9224": { points: 0 } }) }))).toContain("reads 0");
  });
  test("not on a bye, not with no row or no usable table", () => {
    expect(lostWeek(evans, evidence({ table: table({ "2216": { onBye: true, hasGame: false, gameId: null } }) }))).toBeNull();
    const t = table(); t.delete("2216");
    expect(lostWeek(evans, evidence({ table: t }))).toBeNull();
    expect(lostWeek(evans, evidence({ table: new Map([["2216", table().get("2216")!]]) }))).toBeNull();
    expect(lostWeek(evans)).toBeNull();
  });
  test("never K or DEF, a long absence, or a man with no season projection", () => {
    for (const p of [
      { ...evans, position: "K" }, { ...evans, position: "DEF" }, { ...evans, injuryStatus: "IR" }, { ...evans, injuryStatus: "PUP" }, { ...evans, seasonPoints: 0 },
    ]) expect(lostWeek(p, evidence())).toBeNull();
  });
  test("such a man is not held by the planner", () => {
    const bye = planOne(allen(), state({ ev: evidence({ table: table({ "2216": { onBye: true, hasGame: false, gameId: null } }) }) }));
    expect({ kind: bye.kind, drop: bye.drop }).toEqual({ kind: "free-add", drop: "Mike Evans" });
  });
  test("our own report ruling him out this week holds him, whatever the feed reads", () => {
    const ev = evidence({ table: table({ "2216": { points: 13.9 } }), reportedOut: new Map([["2216", null]]) });
    expect(lostWeek(evans, ev)).toBe("our report rules Mike Evans out this week");
    const m = planOne(allen(), state({ ev }));
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("our report rules Mike Evans out this week");
  });
  test("Out and Doubtful read as before, flag or none", () => {
    expect(lostWeek({ ...evans, injuryStatus: "Out" })).toBe("Mike Evans is not playing now (Out) and his feed has lost the week");
  });
  test("the hand tool refuses the same swap", () => {
    const dropRow = markLostWeek([evans], evidence())[0]!;
    const worth = cutWorth({ row: dropRow, value: 0, seasonPoints: evans.seasonPoints!, prior: 0 });
    const r = swapMargins({ targetValue: ALLEN.v0101, targetSeason: ALLEN.season, weeksLeft: 1, worth, unstable: lostWeek(dropRow) !== null });
    expect(r.stableFails).toBe(true);
  });
});

describe("mid-season: the zero must be news", () => {
  // Week 10, 8 weeks left. Everybody's rest-of-season value is 8 of his week's
  // (assumed); Evans's place is taken by the man under test, week row 0.
  const midEvidence = evidence({ week: 10 });
  const midRoster = (man: Partial<RailPlayer>): RailPlayer[] => MINE.map((m) => {
    const p = rail({ ...m, v0101: m.v0101 * 8, v1231: m.v0101 * 8 });
    return m.name === "Mike Evans" ? { ...p, ...man } : p;
  });
  const midState = (man: Partial<RailPlayer>): RosterState => {
    const s = state({ ev: midEvidence, roster: midRoster(man), weeksLeft: 8 });
    s.prior = { day: "2026-12-31", weeksLeft: 8 };
    return s;
  };

  test("a man the feed has at zero for the whole season is not held, and may be cut", () => {
    const scrub = { points: 0, priorPoints: 0, seasonPoints: 12, injuryStatus: undefined };
    expect(lostWeek({ ...evans, ...scrub }, midEvidence)).toBeNull();
    // The newcomer's season projection is stale, under the scrub's.
    const m = planOne(allen({ points: 40, priorPoints: 40, seasonPoints: 5 }), midState(scrub));
    expect({ kind: m.kind, drop: m.drop }).toEqual({ kind: "free-add", drop: "Mike Evans" });
  });

  test("a man with later weeks in the feed and a zero this week is held: WR20 is not cut for WR69, the next man is judged", () => {
    const hurt = { points: 80, priorPoints: 80, seasonPoints: 180, injuryStatus: "Questionable" };
    const newcomer = allen({ points: 100, priorPoints: 100, seasonPoints: 107 });
    expect(lostWeek({ ...evans, ...hurt }, midEvidence)).toBe("Mike Evans's feed reads 0 for week 10 under a Questionable tag");
    const m = planOne(newcomer, midState(hurt));
    expect({ kind: m.kind, drop: m.drop }).toEqual({ kind: "free-add", drop: "Stefon Diggs" });
    const alone = midState(hurt);
    alone.roster = alone.roster.filter((p) => p.name !== "Stefon Diggs");
    const a = planOne(newcomer, alone);
    expect(a.kind === "free-add" && a.drop === "Mike Evans").toBe(false);
    const unmarked = midState(hurt);
    unmarked.roster = midRoster(hurt);
    const before = planOne(newcomer, unmarked);
    expect({ kind: before.kind, drop: before.drop }).toEqual({ kind: "free-add", drop: "Mike Evans" });
  });

  test("a surplus quarterback (zero value, zero season) is not held", () => {
    expect(lostWeek({ ...evans, points: 0, seasonPoints: 0, surplus: true }, midEvidence)).toBeNull();
  });
});

describe("a held man is not the end of the search: the next way in is tried", () => {
  // The reviewer's case: McCaffrey healthy, and a receiver worth 20 this week
  // and 200 on the season (both assumed).
  const healthy = (m: Man): Man => (m.name === "Christian McCaffrey" ? { ...m, status: undefined, v0101: 20.7, v1231: 21.4 } : m);
  const roster = MINE.map((m) => rail(healthy(m)));
  const ev = evidence({ table: table({ "4034": { points: 20.7, injuryStatus: null } }) });
  const st = (o: Parameters<typeof state>[0] = {}): RosterState => state({ ev, roster, week: { "Christian McCaffrey": 20.7 }, ...o });
  const hot = (extra: Partial<AvailablePlayer> = {}): AvailablePlayer =>
    allen({ name: "Hot Receiver", playerId: "hot", points: 20, priorPoints: 20, seasonPoints: 200, ...extra });
  const without = (s: RosterState): RosterState => ({ ...s, roster: s.roster.filter((p) => p.name !== "Mike Evans") });
  const shape = (m: ReturnType<typeof planOne>) => ({ kind: m.kind, drop: m.drop, gain: m.gainPts });

  test("with Evans held the add takes the next man", () => {
    expect(shape(planOne(hot(), without(st())))).toEqual({ kind: "free-add", drop: "Stefon Diggs", gain: 7.3 });
    expect(shape(planOne(hot(), st()))).toEqual({ kind: "free-add", drop: "Stefon Diggs", gain: 7.3 });
  });
  test("an Out tag with no flag falls through the same way", () => {
    const out = roster.map((p) => (p.name === "Mike Evans" ? { ...p, injuryStatus: "Out" } : p));
    expect(shape(planOne(hot(), st({ roster: out, marked: false, openIrSlots: 0 })))).toEqual({ kind: "free-add", drop: "Stefon Diggs", gain: 7.3 });
  });
  // The second review's replays (2027-01-02). The answer is the one the
  // planner gives when the held man is no cut candidate: one path, judged once.
  const both = (kindDrop: { kind: MoveKind; drop: string | null; needsHealth?: boolean }, man: AvailablePlayer, s: RosterState): void => {
    const pick = (m: ReturnType<typeof planOne>) => ({ kind: m.kind, drop: m.drop, needsHealth: m.needsHealth ?? false });
    const want = { needsHealth: false, ...kindDrop };
    expect(pick(planOne(man, s))).toEqual(want);
    expect(pick(planOne(man, without(s)))).toEqual(want);
  };
  const yesterday = (s: RosterState, points: Record<string, number>): RosterState =>
    ({ ...s, roster: s.roster.map((p) => (p.name in points ? { ...p, priorPoints: points[p.name]! } : p)) });

  test("no walk past a refusal: the next man fails the day check, so nobody further up is cut", () => {
    const man = hot({ points: 13.5, priorPoints: 13.5 });
    both({ kind: "wait", drop: "Stefon Diggs" }, man, yesterday(st(), { "Stefon Diggs": 13.5, "Harrison Wallace III": 13.5 }));
  });
  test("the next way in keeps its own day check: its wait is the answer", () => {
    both({ kind: "wait", drop: "Stefon Diggs" }, hot({ priorPoints: 1 }), st());
  });
  test("the next way in keeps its week wait, and no third man is tried", () => {
    both({ kind: "wait", drop: "Stefon Diggs" }, hot(), st({ week: { "Christian McCaffrey": 20.7, "Stefon Diggs": 30 } }));
  });
  test("the next way in asks for the health read, so the runner reads him", () => {
    for (const points of [14, 20]) for (const seasonPoints of [140, 200]) {
      both({ kind: "wait", drop: "Stefon Diggs", needsHealth: true }, hot({ points, priorPoints: points, seasonPoints, health: undefined }), st());
    }
  });
  test("over newcomers: the same kind and drop as with the held man on the never-drop list", () => {
    // Removing him from the roster is not the same question (a seat and the
    // protected-top ranks move); never-drop keeps both.
    const noCut = { ...DEFAULT_WAIVERS, rails: { ...DEFAULT_WAIVERS.rails, neverDrop: ["Mike Evans"] } };
    for (const points of [11, 13, 13.5, 14, 15, 20, 30]) for (const seasonPoints of [100, 200]) for (const health of [undefined, { state: "clear" as const, why: "full practice" }]) {
      const weeks: Record<string, number>[] = [{ "Christian McCaffrey": 20.7 }, { "Christian McCaffrey": 20.7, "Stefon Diggs": 30 }];
      for (const week of weeks) {
        const man = hot({ points, priorPoints: points, seasonPoints, health });
        const got = planOne(man, st({ week }));
        const want = planOne(man, st({ week }), noCut);
        // Nothing to say about the next man: the wait that names the held one stands.
        if (want.kind === "skip") expect({ kind: got.kind, drop: got.drop }).toEqual({ kind: "wait", drop: "Mike Evans" });
        else expect({ kind: got.kind, drop: got.drop, needsHealth: got.needsHealth }).toEqual({ kind: want.kind, drop: want.drop, needsHealth: want.needsHealth });
      }
    }
  });
  test("planning twice over frozen state gives the same answer: the second look changes nothing", () => {
    const s = st();
    for (const p of s.roster) Object.freeze(p);
    Object.freeze(s.roster); Object.freeze(s);
    const man = Object.freeze(hot());
    expect(planOne(man, s)).toEqual(planOne(man, s));
  });
});

describe("third review: only the held drop is set aside, and only on the season refusal", () => {
  const withHot = (over: Record<string, Partial<Man>>, rows: Record<string, Partial<WeekProjection>>, week: number, weeksLeft: number): RosterState => {
    const mine = MINE.map((m) => ({ ...m, ...(m.name === "Christian McCaffrey" ? { status: undefined, v0101: 20.7 } : {}), ...(over[m.name] ?? {}) }));
    const t = table({ "4034": { points: 20.7, injuryStatus: null }, ...rows });
    const s = state({ ev: evidence({ table: t, week }), roster: mine.map(rail), week: { "Christian McCaffrey": 20.7 }, openIrSlots: 0, weeksLeft });
    return { ...s, prior: { day: "2026-12-31", weeksLeft } };
  };
  const hot = (onWaivers: boolean): AvailablePlayer => allen({ name: "Hot Receiver", playerId: "hot", points: 20, priorPoints: 20, seasonPoints: 200, onWaivers });
  const shape = (m: ReturnType<typeof planOne>) => ({ kind: m.kind, drop: m.drop, needsHealth: m.needsHealth ?? false });

  test("two lost men: the one the season does back cutting is still a cut candidate", () => {
    // Week 10. Evans reads zero (value 2, season 222): held. Wallace is Out
    // (value 3, season 64): the season backs cutting him. Values assumed.
    const s = withHot({ "Harrison Wallace III": { status: "Out", v0101: 3, v1231: 3, season: 64 }, "Mike Evans": { v0101: 2, v1231: 2 } }, { "13670": { points: 0 } }, 10, 8);
    expect(shape(planOne(hot(false), s))).toEqual({ kind: "free-add", drop: "Harrison Wallace III", needsHealth: false });
    expect(shape(planOne(hot(true), s))).toEqual({ kind: "waiver-claim", drop: "Harrison Wallace III", needsHealth: false });
  });

  test("between the two bars the season lets him go as a free add, so a missed claim bar is the answer", () => {
    // Evans season 180, the newcomer 200: over the free-add bar (17), under the
    // claim bar (34). Diggs healthy at 230. Season points assumed.
    for (const status of ["Questionable", "Out"]) {
      const s = withHot({ "Mike Evans": { season: 180, status }, "Stefon Diggs": { season: 230 } }, {}, 17, 1);
      expect(shape(planOne(hot(true), s))).toEqual({ kind: "wait", drop: "Mike Evans", needsHealth: false });
      expect(shape(planOne(hot(false), s))).toEqual({ kind: "free-add", drop: "Mike Evans", needsHealth: false });
    }
  });

  test("a day-check refusal on a man the season backs cutting is the answer: nobody else is cut", () => {
    const s = withHot({ "Mike Evans": { season: 60, v1231: 19.5 } }, {}, 17, 1);
    for (const onWaivers of [false, true]) {
      expect(shape(planOne(hot(onWaivers), s))).toEqual({ kind: "wait", drop: "Mike Evans", needsHealth: false });
    }
  });
});

describe("the last scoring week: a stash costs nothing later", () => {
  // 2027-01-02: McCaffrey Out, both IR seats free, every ir-stash add measured
  // against him read "wait for the Tuesday re-rate". The earlier day is 01-01
  // (McCaffrey already 0). Love's value is real; his season points are assumed.
  const love = (): AvailablePlayer => ({
    playerId: "love", name: "Jeremiyah Love", position: "RB", points: 11.4, priorPoints: 11.4, seasonPoints: 150, seasonRank: 30,
    onWaivers: false, health: { state: "clear", why: "full practice" },
  });
  const roster = MINE.map((m) => rail({ ...m, v1231: m.v0101, status: m.name === "Christian McCaffrey" ? "Out" : m.status }));
  test("week 17: the stash add goes", () => {
    const m = planOne(love(), state({ roster }));
    expect({ kind: m.kind, path: m.dropPath, stash: m.irStash, drop: m.drop }).toEqual({ kind: "free-add", path: "ir-stash", stash: "Christian McCaffrey", drop: null });
  });
  test("a week earlier it still waits", () => {
    const s = state({ roster, weeksLeft: 2 });
    s.prior = { day: "2027-01-01", weeksLeft: 2 };
    const m = planOne(love(), s);
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("re-rate");
  });
  test("week 17: two Out men, the newcomer measured against the one not stashed: the stash add goes", () => {
    // 2027-01-02: McCaffrey and Smith both Out, Allen in Evans's place, Wallace
    // in Smith's slot (lineup-auto 01-01 18:27Z). The newcomer's season points
    // are assumed.
    const two = [...MINE.filter((m) => m.name !== "Mike Evans"), ALLEN].map((m) => rail({ ...m,
      v0101: m.name === "DeVonta Smith" ? 0 : m.v0101, v1231: m.name === "DeVonta Smith" ? 0 : m.v0101,
      status: m.name === "Christian McCaffrey" || m.name === "DeVonta Smith" ? "Out" : m.status }));
    const starters = STARTERS.map((id) => (id === "7525" ? "13670" : id));
    const williams = allen({ name: "Antonio Williams", playerId: "aw", points: 11.3, priorPoints: 11.3, seasonPoints: 90 });
    const m = planOne(williams, state({ roster: two, starters }));
    expect({ kind: m.kind, path: m.dropPath, stash: m.irStash, drop: m.drop, bench: m.benchGainPts })
      .toEqual({ kind: "free-add", path: "ir-stash", stash: "Christian McCaffrey", drop: null, bench: 11.3 });
    const early = state({ roster: two, starters, weeksLeft: 2 });
    early.prior = { day: "2027-01-01", weeksLeft: 2 };
    const w = planOne(williams, early);
    expect(w.kind).toBe("wait");
    expect(w.reason).toContain("DeVonta Smith is not playing now (Out)");
    const dropping = planOne(williams, state({ roster: two, starters, openIrSlots: 0 }));
    expect(dropping.kind === "free-add" && (dropping.drop === "DeVonta Smith" || dropping.drop === "Christian McCaffrey")).toBe(false);
  });
  test("week 17: a swap that drops him is still held", () => {
    const m = planOne(love(), state({ roster, openIrSlots: 0 }));
    expect(m.kind === "free-add" && m.drop === "Christian McCaffrey").toBe(false);
  });
});

describe("seeded random rosters: looking past a held man equals having him on the never-drop list", () => {
  // Rosters varied from the fixture; every number here is made up by the seed.
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const CASES = 600;

  test(`${CASES} cases: exact kind, drop and health request`, () => {
    const next = random(20270102);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    let hit = 0, looked = 0, moves = 0;
    for (let n = 0; n < CASES; n++) {
      const weeksLeft = pick([1, 8]);
      const scale = (v: number): number => Math.round(v * weeksLeft * (0.7 + next() * 0.6) * 10) / 10;
      const held = new Set([pick(MINE).name, ...(next() < 0.6 ? [pick(MINE).name] : []), ...(next() < 0.5 ? ["Mike Evans"] : [])]);
      const roster: RailPlayer[] = MINE.map((m) => {
        const points = held.has(m.name) ? pick([0, 1, 3]) : scale(m.v0101 || 9);
        return {
          ...rail(m), points, priorPoints: next() < 0.8 ? points : scale(m.v0101 || 9),
          seasonPoints: next() < 0.6 ? m.season : Math.round(next() * 280),
          injuryStatus: pick([undefined, undefined, undefined, "Questionable", "Out", "Doubtful", "IR"]),
          ...(held.has(m.name) && next() < 0.8 ? { lostWeek: `${m.name}'s feed reads 0` } : {}),
        };
      });
      const points = scale(pick([9, 11, 13.5, 16, 20, 30]));
      const man = allen({
        name: "Hot Receiver", playerId: "hot", position: pick(["WR", "WR", "RB", "TE"]), points,
        priorPoints: next() < 0.8 ? points : scale(12), seasonPoints: Math.round(next() * 300), onWaivers: next() < 0.4,
        health: next() < 0.8 ? { state: "clear", why: "full practice" } : undefined,
      });
      const week: Record<string, number> = {};
      for (const m of MINE) week[m.name] = held.has(m.name) ? 0 : next() < 0.15 ? 30 : m.v0101;
      week["Hot Receiver"] = pick([0, 10, 20]);
      const s = state({ roster, marked: false, weeksLeft, openIrSlots: pick([0, 2]), week });
      s.prior = { day: "2026-12-31", weeksLeft };
      s.priorityFree = next() < 0.15;

      const got = planOne(man, s);
      const { move, refusedDrop } = firstPass(man, s);
      const shape = (m: ReturnType<typeof planOne>) => ({ kind: m.kind, drop: m.drop, needsHealth: m.needsHealth ?? false });
      // Whatever the route: a man who lost his week is not dropped by a move
      // unless the season backs it, a one-week rental aside.
      if ((got.kind === "free-add" || got.kind === "waiver-claim") && got.drop && !got.rental) {
        moves++;
        const out = s.roster.find((p) => p.name === got.drop)!;
        if (lostWeek(out) !== null) expect(man.seasonPoints! - out.seasonPoints!).toBeGreaterThanOrEqual(barSeason);
      }
      if (refusedDrop === null) {
        expect(got).toEqual(move);
        continue;
      }
      hit++;
      const out = s.roster.find((p) => p.name === refusedDrop)!;
      if (move.kind !== "skip") expect(move.drop).toBe(refusedDrop); // a skip names nobody
      expect(lostWeek(out)).not.toBeNull();
      // The trigger is the free-add bar, never the claim bar alone.
      if (out.position === man.position && out.seasonPoints! > 0) expect(man.seasonPoints! - out.seasonPoints!).toBeLessThan(barSeason);
      const noCut = { ...DEFAULT_WAIVERS, rails: { ...DEFAULT_WAIVERS.rails, neverDrop: [refusedDrop] } };
      const oracle = planOne(man, s, noCut);
      if (oracle.kind === "skip") expect(got).toEqual(move);
      else { looked++; expect(shape(got)).toEqual(shape(oracle)); expect(got.drop).not.toBe(refusedDrop); }
    }
    console.log(`random: ${CASES} cases, ${hit} hit the trigger, ${looked} answered from the never-drop pass, ${moves} non-rental drops by a move`);
    expect(hit).toBeGreaterThan(50);
    expect(looked).toBeGreaterThan(20);
  });
});
