// held-moves.ts: when the final-report hold yields to a move it blocks
// (2026-12-30), the record the blocked run leaves, and the re-run after.
import { describe, expect, test, afterAll } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { zonedInstant } from "../schedule.ts";
import { planReserveActivation } from "./reserve-reconcile.ts";
import { buildRosterView } from "../analysis/roster-view.ts";
import type { RailPlayer } from "../analysis/rails.ts";
import type { Roster, League } from "../sleeper/types.ts";
import { DEFAULT_FAIRNESS } from "../analysis/trade-fair.ts";
import { ADD_LEAD_MS, buildHeldMoves, clearHeldMoves, holdYield, lineupRole, loadHeldMoves, refileArgs, refileHeld, saveHeldMoves, type HeldMoves, type HeldMove } from "./held-moves.ts";

const H = 3_600_000;
const NOW = zonedInstant(2026, 12, 30, 10, 0);
const UNTIL = zonedInstant(2027, 1, 1, 18, 0);
const THU = zonedInstant(2026, 12, 31, 20, 15);
const PATH = `${tmpdir()}/sleeper-coach-test/held-moves-unit-${process.pid}.json`;
afterAll(() => rmSync(PATH, { force: true }));

const move = (over: Partial<HeldMove> = {}): HeldMove => ({ kind: "stream", add: "New Kicker", addId: "k2", drop: "Old Kicker", dropId: "k1", weekGain: 2, kickoff: THU, forWeek: 17, ...over });
const rec = (over: Partial<HeldMoves> = {}): HeldMoves => ({ at: NOW - H, season: "2026", week: 17, stale: ["ir"], kinds: ["add", "claim"], moves: [move()], ...over });
const ask = (over: Partial<Parameters<typeof holdYield>[0]> = {}) => holdYield({ record: rec(), season: "2026", week: 17, staleId: "ir", drop: { playerId: "wr", name: "Bench Receiver", cost: 77 }, now: NOW, holdUntil: UNTIL, role: "none", after: null, ...over });

describe("holdYield", () => {
  test("week 17: a week gain before the hold ends, the cut man with no role", () => {
    expect(ask()).toContain("New Kicker");
  });
  test("week 12 with a cut worth 77: held; a surplus cut (0) yields", () => {
    const r = rec({ week: 12, moves: [move({ forWeek: 12 })] });
    expect(ask({ record: r, week: 12 })).toBeNull();
    expect(ask({ record: r, week: 12, drop: { playerId: "wr", name: "x", cost: 0 } })).not.toBeNull();
  });
  test("first cover or unknown role: held", () => {
    expect(ask({ role: "role" })).toBeNull();
    expect(ask({ role: "unknown" })).toBeNull();
  });
  test("kickoff after the hold ends, already past or unknown, no gain: held", () => {
    for (const m of [move({ kickoff: UNTIL + H }), move({ kickoff: NOW - H }), move({ kickoff: null }), move({ weekGain: 0 }), move({ forWeek: 18 })]) {
      expect(ask({ record: rec({ moves: [m] }) })).toBeNull();
    }
  });
  test("the add needs 45 minutes before its kickoff", () => {
    const m = (kickoff: number) => rec({ moves: [move({ kickoff })] });
    expect(ask({ record: m(NOW + ADD_LEAD_MS) })).toBeNull();
    expect(ask({ record: m(NOW + ADD_LEAD_MS + 60_000) })).not.toBeNull();
  });
  test("the add must still fit the pass hours, 09:00-21:00 ET", () => {
    const at = (hh: number, mm: number) => ask({ now: zonedInstant(2026, 12, 30, hh, mm) });
    expect(at(8, 59)).toBeNull();
    expect(at(9, 0)).not.toBeNull();
    expect(at(20, 14)).not.toBeNull();
    expect(at(20, 15)).toBeNull();
    expect(at(22, 0)).toBeNull();
    // Rule 1 has no hour: the same man goes either way.
    const same = rec({ moves: [move({ dropId: "wr" })] });
    expect(ask({ record: same, now: zonedInstant(2026, 12, 30, 22, 0) })).not.toBeNull();
  });
  test("claims only, another week, season or stale man, no record: held", () => {
    for (const r of [rec({ kinds: ["claim"], moves: [] }), rec({ week: 16 }), rec({ season: "2025" }), rec({ stale: ["other"] }), null]) {
      expect(ask({ record: r })).toBeNull();
    }
  });
  test("the same man yields whatever his role; never when he is the returning man", () => {
    const same = rec({ moves: [move({ kind: "add", dropId: "wr", weekGain: 0, kickoff: null })] });
    expect(ask({ record: same, role: "role" })).toContain("drops Bench Receiver");
    expect(ask({ record: same, drop: { playerId: "ir", name: "x", cost: 0 } })).toBeNull();
  });
  test("a second look counts only a record written after the first", () => {
    expect(ask({ after: NOW - H })).toBeNull();
    expect(ask({ after: NOW - 2 * H })).not.toBeNull();
  });
});

describe("lineupRole", () => {
  const active = [
    { playerId: "s", position: "WR", team: "A", injuryStatus: null },
    { playerId: "b1", position: "WR", team: "A", injuryStatus: null },
    { playerId: "b2", position: "WR", team: "A", injuryStatus: null },
    { playerId: "rb", position: "RB", team: "A", injuryStatus: null },
  ];
  const pts: Record<string, number> = { s: 15, b1: 11, b2: 9, rb: 8 };
  const role = (cutId: string, over: Partial<Parameters<typeof lineupRole>[0]> = {}) => lineupRole({ cutId, starters: ["s", "0"], active, returningId: "ir", known: true, points: (p) => pts[p.playerId] ?? 0, ...over });
  test("starter and first cover have one; the second cover none", () => {
    expect(role("s")).toBe("role");
    expect(role("b1")).toBe("role");
    expect(role("b2")).toBe("none");
    expect(role("rb")).toBe("role");
  });
  test("no points this week is no role", () => {
    expect(role("b1", { points: (p) => (p.playerId === "b1" ? 0 : 5) })).toBe("none");
  });
  test("unread starters, unread week or an empty table: unknown", () => {
    expect(role("b2", { starters: null })).toBe("unknown");
    expect(role("b2", { starters: [] })).toBe("unknown");
    expect(role("b2", { known: false })).toBe("unknown");
    expect(role("b2", { points: () => 0 })).toBe("unknown");
    expect(role("s", { known: false })).toBe("role");
  });
});

describe("planReserveActivation", () => {
  test("the returning man's own release is never asked to yield", () => {
    // Sixteen active (the top twelve are rail-protected); the returning man
    // is worth least of all.
    const spec: [string, string, number][] = [["qb1", "QB", 300], ["rb1", "RB", 250], ["rb2", "RB", 240], ["wr1", "WR", 230], ["wr2", "WR", 220], ["te1", "TE", 180], ["rb3", "RB", 200], ["wr3", "WR", 190], ["k1", "K", 120], ["DET", "DEF", 100], ["qb2", "QB", 150], ["wr4", "WR", 110], ["rb4", "RB", 60], ["wr5", "WR", 55], ["rb5", "RB", 50], ["wr6", "WR", 45], ["ir", "WR", 1]];
    const map: NonNullable<Roster["player_map"]> = {};
    for (const [id, pos] of spec) map[id] = { player_id: id, first_name: "P", last_name: id, position: pos, fantasy_positions: [pos], team: "HOU", status: "Active", injury_status: id === "ir" ? "Questionable" : null, news_updated: null };
    const view = buildRosterView({ roster_id: 3, owner_id: "u", players: spec.map((x) => x[0]), starters: [], reserve: ["ir"], keepers: null, settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 }, player_map: map });
    const rail: RailPlayer[] = spec.map(([id, pos, v]) => ({ playerId: id, name: `P ${id}`, position: pos, points: v, onIr: id === "ir" }));
    let asked = 0;
    const plan = planReserveActivation({ view, settings: { reserve_slots: 1 } as unknown as League["settings"], cap: 16, railRoster: rail, cfg: DEFAULT_FAIRNESS, cutNotBefore: UNTIL, now: NOW, holdYields: () => { asked++; return "yes"; } })[0]!;
    expect(plan.drop?.playerId).toBe("ir");
    expect(plan.action).toBe("hold");
    expect(asked).toBe(0);
  });
});

describe("buildHeldMoves", () => {
  const games = [{ away: "WAS", home: "JAX", startTime: THU }, { away: "DAL", home: "NYG", startTime: THU + H }];
  const ids: Record<string, string> = { "New Man": "n1", "Old Man": "o1", "New Kicker": "k2", "Old Kicker": "k1" };
  const base = {
    at: NOW, season: "2026", week: 17, stale: ["ir"], doAdds: true, stashOnly: false, doClaims: true,
    add: { add: "New Man", drop: "Old Man", weekGainPts: 0.7 },
    stream: { add: "New Kicker", drop: "Old Kicker", forWeek: 17, onWaivers: false, points: 8 },
    currentStarters: ["Old Kicker"], weekPoints: new Map([["Old Kicker", 6]]),
    idOf: (n: string) => ids[n], teamOf: (id: string) => (id === "n1" ? "WAS" : "NYG"), games,
  };
  test("the best add and the free stream, with ids, week gain and kickoff", () => {
    const r = buildHeldMoves(base);
    expect(r.kinds).toEqual(["add", "claim"]);
    expect(r.moves).toEqual([
      { kind: "add", add: "New Man", addId: "n1", drop: "Old Man", dropId: "o1", weekGain: 0.7, kickoff: THU, forWeek: 17 },
      { kind: "stream", add: "New Kicker", addId: "k2", drop: "Old Kicker", dropId: "k1", weekGain: 2, kickoff: THU + H, forWeek: 17 },
    ]);
  });
  test("a later week's stream gains nothing this week", () => {
    expect(buildHeldMoves({ ...base, add: undefined, stream: { ...base.stream, forWeek: 18 } }).moves[0]!.weekGain).toBe(0);
  });
  test("claims-only, on-waivers and stash-only runs record what they could write", () => {
    expect(buildHeldMoves({ ...base, doAdds: false })).toMatchObject({ kinds: ["claim"], moves: [] });
    expect(buildHeldMoves({ ...base, add: undefined, stream: { ...base.stream, onWaivers: true } }).moves).toEqual([]);
    expect(buildHeldMoves({ ...base, stashOnly: true, doClaims: false })).toMatchObject({ kinds: ["stash-add"], moves: [{ kind: "add" }] });
  });
  test("a move whose id cannot be resolved is left out", () => {
    expect(buildHeldMoves({ ...base, idOf: (n: string) => (n === "Old Man" ? undefined : ids[n]) }).moves.map((m) => m.kind)).toEqual(["stream"]);
  });
});

describe("the record on disk", () => {
  test("kinds accumulate in a week; a claims-only run keeps the add run's moves and time", () => {
    clearHeldMoves(PATH);
    saveHeldMoves(rec({ at: 1, kinds: ["add"] }), PATH);
    saveHeldMoves(rec({ at: 2, kinds: ["claim"], moves: [] }), PATH);
    expect(loadHeldMoves(PATH)).toMatchObject({ at: 1, kinds: ["add", "claim"], moves: [move()] });
    saveHeldMoves(rec({ at: 3, kinds: ["add"], moves: [] }), PATH);
    expect(loadHeldMoves(PATH)).toMatchObject({ at: 3, kinds: ["add", "claim"], moves: [] });
    saveHeldMoves(rec({ at: 4, week: 18, kinds: ["claim"], moves: [] }), PATH);
    expect(loadHeldMoves(PATH)).toMatchObject({ at: 4, kinds: ["claim"] });
  });
  test("missing or malformed is null", () => {
    clearHeldMoves(PATH);
    expect(loadHeldMoves(PATH)).toBeNull();
    for (const bad of ["{", "null", JSON.stringify({ at: 1 }), JSON.stringify({ ...rec(), moves: [{ add: "x" }] })]) {
      writeFileSync(PATH, bad);
      expect(loadHeldMoves(PATH)).toBeNull();
    }
  });
});

describe("the run after the block lifts", () => {
  const at = (hh: number) => zonedInstant(2026, 12, 30, hh, 0);
  test("free adds only inside 09:00-21:00 ET; claims at any hour", () => {
    expect(refileArgs(rec(), at(12))).toEqual([]);
    expect(refileArgs(rec(), at(8))).toEqual(["--claims-only"]);
    expect(refileArgs(rec(), at(21))).toEqual(["--claims-only"]);
    expect(refileArgs(rec({ kinds: ["add"] }), at(9))).toEqual(["--adds-only"]);
    expect(refileArgs(rec({ kinds: ["add", "stash-add"] }), at(22))).toBeNull();
    expect(refileArgs(rec({ kinds: [] }), at(12))).toBeNull();
  });
  test("free adds only from the same ET day's run", () => {
    const next = zonedInstant(2026, 12, 31, 12, 0);
    expect(refileArgs(rec(), next)).toEqual(["--claims-only"]);
    expect(refileArgs(rec({ kinds: ["add", "stash-add"] }), next)).toBeNull();
    expect(refileArgs(rec({ at: zonedInstant(2026, 12, 29, 23, 30) }), at(9))).toEqual(["--claims-only"]);
    expect(refileArgs(rec({ at: at(0) }), at(12))).toEqual([]);
  });
  const step = async (over: { stale?: boolean; live?: boolean; frozen?: boolean; draft?: boolean; week?: number } = {}) => {
    clearHeldMoves(PATH);
    saveHeldMoves(rec(), PATH);
    const runs: string[][] = [];
    await refileHeld({ season: "2026", week: over.week ?? 17, now: at(12), live: over.live ?? true, frozen: over.frozen ?? false, draft: over.draft ?? false, staleIr: async () => over.stale ?? false, run: async (a) => { runs.push(a); return 0; }, path: PATH });
    return { runs, left: loadHeldMoves(PATH) };
  };
  test("legal roster: the record is cleared, one run", async () => {
    expect(await step()).toEqual({ runs: [[]], left: null });
  });
  test("still stale, frozen, draft or writes off: kept", async () => {
    for (const o of [{ stale: true }, { frozen: true }, { draft: true }, { live: false }]) {
      const r = await step(o);
      expect(r.runs).toEqual([]);
      expect(r.left).not.toBeNull();
    }
  });
  test("another week's record is cleared and not run", async () => {
    expect(await step({ week: 18 })).toEqual({ runs: [], left: null });
  });
});
