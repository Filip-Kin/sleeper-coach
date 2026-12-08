import { describe, expect, test } from "bun:test";
import { buildRosterView } from "../analysis/roster-view.ts";
import { DEFAULT_FAIRNESS } from "../analysis/trade-fair.ts";
import { DEFAULT_RAILS } from "../analysis/rails.ts";
import { planReserveActivation, claimsToCancel, ReserveDeferrals, LOCK_RETRY_MS, reconcileReserve, resetReserveState, type HeldClaim, type ReserveIo } from "./reserve-reconcile.ts";
import { DropIntentStore } from "./drop-intent.ts";
import { NO_PENDING } from "./pending-claims.ts";
import { RESERVE_LOCKED_RE } from "../sleeper/rules.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import type { Roster, League } from "../sleeper/types.ts";
import type { RailPlayer } from "../analysis/rails.ts";

// R1. A player parked on IR whose designation no longer qualifies (Questionable
// after Out) makes the whole roster invalid and Sleeper refuses every lineup
// write. The daemon has to take him off reserve, and when the active roster is
// full that means one forced drop first.

const S = { reserve_slots: 2, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_cov: 1, reserve_allow_doubtful: 0, reserve_allow_na: 0, reserve_allow_dnr: 0, trade_deadline: 11, waiver_type: 0 } as unknown as League["settings"];
const mini = (id: string, pos: string, injury: string | null) => ({ player_id: id, first_name: "P", last_name: id, position: pos, fantasy_positions: [pos], team: "HOU", status: "Active", injury_status: injury, news_updated: null });
const SPEC: [string, string, number][] = [
  ["qb1", "QB", 300], ["rb1", "RB", 250], ["rb2", "RB", 240], ["wr1", "WR", 230], ["wr2", "WR", 220],
  ["te1", "TE", 180], ["rb3", "RB", 200], ["wr3", "WR", 190], ["k1", "K", 120], ["DET", "DEF", 100],
  ["qb2", "QB", 150], ["wr4", "WR", 110], ["rb4", "RB", 60], ["wr5", "WR", 55], ["rb5", "RB", 50], ["wr6", "WR", 45],
];
function fixture(activeCount: number, irStatus: string): { view: ReturnType<typeof buildRosterView>; rail: RailPlayer[] } {
  const active = SPEC.slice(0, activeCount);
  const ids = [...active.map((s) => s[0]), "collins"];
  const roster: Roster = {
    roster_id: 3, owner_id: "u", players: ids, starters: ids.slice(0, 10), reserve: ["collins"], keepers: null,
    settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 },
    player_map: { ...Object.fromEntries(active.map(([id, pos]) => [id, mini(id, pos, null)])), collins: mini("collins", "WR", irStatus) },
  };
  const rail: RailPlayer[] = [
    ...active.map(([id, pos, pts]) => ({ playerId: id, name: `P ${id}`, position: pos, points: pts, onIr: false })),
    { playerId: "collins", name: "P collins", position: "WR", points: 260, onIr: true, injuryStatus: irStatus },
  ];
  return { view: buildRosterView(roster), rail };
}
const cfg = { ...DEFAULT_FAIRNESS, upcomingWeeks: [3, 4, 5, 6], remainingWeeks: 13, headToHeadRemaining: 1 };

describe("R1: activating a stale reserve player", () => {
  test("a still-Out player on IR needs nothing", () => {
    const { view, rail } = fixture(15, "Out");
    expect(planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg })).toEqual([]);
  });
  test("with a free slot he is activated and nobody is dropped", () => {
    const { view, rail } = fixture(15, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg });
    expect(plan.length).toBe(1);
    expect(plan[0]?.action).toBe("activate");
    expect(plan[0]?.playerId).toBe("collins");
    expect(plan[0]?.drop).toBeNull();
    expect(plan[0]?.reserveAfter).toEqual([]);
  });
  test("with a full roster exactly one forced drop is chosen from the full active roster", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg });
    expect(plan.length).toBe(1);
    expect(plan[0]?.action).toBe("activate");
    expect(plan[0]?.drop).not.toBeNull();
    expect(plan[0]?.drop?.playerId).not.toBe("collins");
    expect(view.activeIds.has(plan[0]?.drop?.playerId ?? "")).toBe(true);
  });
  test("a second stale player waits for the next poll", () => {
    const { view, rail } = fixture(15, "Questionable");
    const two = { ...view, reserve: [...view.reserve, { ...view.reserve[0]!, playerId: "x2", name: "P x2" }] };
    const plan = planReserveActivation({ view: two, settings: S, cap: 16, railRoster: rail, cfg });
    expect(plan.length).toBe(1);
  });
});

describe("R1: deferral and alert throttling", () => {
  // 2026-11-25: the lock is the game in progress, not the week. A locked
  // look used to defer to four hours after the week's last kickoff.
  test("a locked look is repeated in ten minutes, whatever the week's kickoffs; one log line per locked stretch", () => {
    const d = new ReserveDeferrals();
    const now = 1_000_000;
    expect(d.deferLocked("collins", now)).toBe(true);
    expect(d.deferred("collins", now + LOCK_RETRY_MS - 1)).toBe(true);
    expect(d.deferred("collins", now + LOCK_RETRY_MS)).toBe(false);
    expect(d.deferLocked("collins", now + LOCK_RETRY_MS)).toBe(false);
    expect(d.deferLocked("other", now)).toBe(true);
    // A look that finds no game in progress ends the stretch: the next
    // lock (the next game) is said again.
    d.unlocked("collins");
    expect(d.deferLocked("collins", now + 20 * LOCK_RETRY_MS)).toBe(true);
  });
  test("a write Sleeper refuses as locked while the slate shows no game: ten minutes, doubling to an hour, reset by a lock the slate shows", () => {
    const d = new ReserveDeferrals();
    const M = 60_000;
    expect(d.deferRefused("collins", 0)).toEqual({ retryAt: 10 * M, count: 1 });
    expect(d.deferred("collins", 10 * M - 1)).toBe(true);
    expect(d.deferRefused("collins", 10 * M)).toEqual({ retryAt: 30 * M, count: 2 });
    expect(d.deferRefused("collins", 30 * M)).toEqual({ retryAt: 70 * M, count: 3 });
    expect(d.deferRefused("collins", 70 * M)).toEqual({ retryAt: 130 * M, count: 4 });
    expect(d.deferRefused("collins", 130 * M)).toEqual({ retryAt: 190 * M, count: 5 });
    d.deferLocked("collins", 190 * M);
    expect(d.deferRefused("collins", 200 * M)).toEqual({ retryAt: 210 * M, count: 1 });
    d.clear("collins");
    expect(d.deferred("collins", 200 * M)).toBe(false);
    expect(d.deferRefused("collins", 200 * M).count).toBe(1);
  });
  test("one alert per player per day", () => {
    const d = new ReserveDeferrals();
    expect(d.mayAlert("collins", 0)).toBe(true);
    expect(d.mayAlert("collins", 3_600_000)).toBe(false);
    expect(d.mayAlert("other", 3_600_000)).toBe(true);
    expect(d.mayAlert("collins", 25 * 3_600_000)).toBe(true);
  });
});

describe("the IR player is himself a cut candidate (Filip, 2026-09-30)", () => {
  test("a stale IR player worth less than every bench body is released, nobody else is cut", () => {
    const { view, rail } = fixture(16, "Questionable");
    const cheap = rail.map((p) => (p.playerId === "collins" ? { ...p, points: 20 } : p));
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: cheap, cfg })[0]!;
    expect(plan.action).toBe("release");
    expect(plan.drop?.playerId).toBe("collins");
  });
  test("this week's starters and a pending claim's drop are never the cut", () => {
    const { view, rail } = fixture(16, "Questionable");
    // wr6 (45) is the cheapest; pinned as a starter it must be skipped, then rb5 (50)
    // is pinned as a pending claim's drop, so wr5 (55) goes.
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg, keep: ["P wr6", "P rb5"] })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop?.playerId).toBe("wr5");
  });
});

const claim = (transactionId: string, value: number, seats = 1): HeldClaim => ({ transactionId, leg: 5, adds: [`add-${transactionId}`], drops: [], seats, value, names: [`Add ${transactionId}`] });
// 2026-10-12: sixteen active, a man coming off IR, and a bench player who
// qualifies for IR under the league's flags. An IR slot is a roster
// expansion (Filip): he takes the seat, nobody is cut. The filter is the
// waiver run's stashCandidates (never a starter, never a claim's drop,
// longest absence first).
describe("a bench player who qualifies for IR takes the returning man's seat (2026-10-12)", () => {
  const withStatus = (rail: RailPlayer[], status: Record<string, string>): RailPlayer[] => rail.map((p) => (p.playerId! in status ? { ...p, injuryStatus: status[p.playerId!] } : p));
  test("full roster, one Out bench man: activate, stash him, no drop, reserve list swaps the two", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop).toBeNull();
    expect(plan.stash?.playerId).toBe("rb5");
    expect(plan.reserveAfter).toEqual(["rb5"]);
    expect(plan.reason).toContain("P rb5");
  });
  test("a man the NFL parked (IR) is stashed before a game-day Out, whatever their values", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { wr4: "Out", rb5: "IR" }), cfg })[0]!;
    expect(plan.stash?.playerId).toBe("rb5");
  });
  test("Questionable and Doubtful are not IR-eligible here: no stash, the forced cut as before", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Questionable", wr6: "Doubtful" }), cfg })[0]!;
    expect(plan.stash).toBeNull();
    expect(plan.drop?.playerId).toBe("wr6");
  });
  test("a pending claim's drop (never-drop) is never the stash", () => {
    const { view, rail } = fixture(16, "Questionable");
    const r = withStatus(rail, { rb5: "Out", wr6: "Out" });
    const asClaimDrop = planReserveActivation({ view, settings: S, cap: 16, railRoster: r, cfg, rails: { ...DEFAULT_RAILS, neverDrop: ["P rb5", "P wr6"] } })[0]!;
    expect(asClaimDrop.stash).toBeNull();
    expect(asClaimDrop.drop?.playerId).toBe("wr5");
  });
  test("a starter in the leg whose own tag qualifies for IR is stashed anyway: the guard benches him as soon as writes are legal", () => {
    const { view, rail } = fixture(16, "Questionable");
    const r = withStatus(rail, { rb5: "Out" });
    const p = planReserveActivation({ view, settings: S, cap: 16, railRoster: r, cfg, keep: ["P rb5"] })[0]!;
    expect(p.stash?.playerId).toBe("rb5");
    expect(p.drop).toBeNull();
  });
  test("the returning man worth less than everyone is still activated, not released, when a seat can be made", () => {
    const { view, rail } = fixture(16, "Questionable");
    const cheap = withStatus(rail.map((p) => (p.playerId === "collins" ? { ...p, points: 20 } : p)), { rb5: "Out" });
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: cheap, cfg })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.stash?.playerId).toBe("rb5");
  });
  test("held no-drop claims are cancelled: the roster is at the cap after the swap", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, heldClaims: [claim("t1", 50)] })[0]!;
    expect(plan.stash?.playerId).toBe("rb5");
    expect(plan.cancel.map((c) => c.transactionId)).toEqual(["t1"]);
  });
  test("a free seat needs no stash", () => {
    const { view, rail } = fixture(15, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg })[0]!;
    expect(plan.stash).toBeNull();
    expect(plan.drop).toBeNull();
  });
});

// 2026-12-07: Sleeper refuses a move TO IR for a man whose own game this week
// has kicked off (Daniels, WAS played Sunday), whatever the slate is doing.
// The reconciler planned "activate A, stash B" in one reserve write and, with
// B the only man who qualifies, the alternative is a cut for the season over
// a lock that ends with the week: it holds.
describe("a bench man locked by his own kickoff is not the stash, and no cut is made for it (2026-12-07)", () => {
  const withStatus = (rail: RailPlayer[], status: Record<string, string>): RailPlayer[] => rail.map((p) => (p.playerId! in status ? { ...p, injuryStatus: status[p.playerId!] } : p));
  test("the only IR-eligible bench man is locked: hold, nobody cut, nobody stashed, no holdUntil", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, stashLocked: new Set(["P rb5"]), returnerKickoff: null, now: 0 })[0]!;
    expect(plan.action).toBe("hold");
    expect(plan.drop).toBeNull();
    expect(plan.stash).toBeNull();
    expect(plan.holdUntil).toBeUndefined();
    expect(plan.cancel).toEqual([]);
    expect(plan.reason).toContain("P rb5");
    expect(plan.reason).toContain("kicked off");
    expect(plan.reason).toContain("when the week is complete");
    expect(plan.reason).toContain("a cut is for the season");
  });
  test("the hold reason reads right for one man and for several", () => {
    const { view, rail } = fixture(16, "Questionable");
    const one = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, stashLocked: new Set(["P rb5"]), returnerKickoff: null })[0]!;
    expect(one.reason).toContain("qualifies for injured reserve, but his game this week has kicked off and Sleeper takes him");
    const two = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out", wr6: "Out" }), cfg, stashLocked: new Set(["P rb5", "P wr6"]), returnerKickoff: null })[0]!;
    expect(two.action).toBe("hold");
    expect(two.reason).toContain("qualify for injured reserve, but their games this week have kicked off and Sleeper takes them");
  });
  describe("the hold is bounded by the returning man's own game", () => {
    const NOW = 1_000_000;
    const locked = { stashLocked: new Set(["P rb5"]), now: NOW };
    test("his game still ahead, final report passed: the forced cut as before the change", () => {
      const { view, rail } = fixture(16, "Questionable");
      const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, ...locked, returnerKickoff: NOW + 3_600_000, cutNotBefore: NOW - 1 })[0]!;
      expect(plan.action).toBe("activate");
      expect(plan.drop).not.toBeNull();
      expect(plan.stash).toBeNull();
    });
    test("his game still ahead, final report not yet: the existing final-report hold, with the cut and holdUntil", () => {
      const { view, rail } = fixture(16, "Questionable");
      const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, ...locked, returnerKickoff: NOW + 3_600_000, cutNotBefore: NOW + 1_800_000 })[0]!;
      expect(plan.action).toBe("hold");
      expect(plan.drop).not.toBeNull();
      expect(plan.holdUntil).toBe(NOW + 1_800_000);
    });
    test("his game has kicked off: the new hold, no cut, no holdUntil", () => {
      const { view, rail } = fixture(16, "Questionable");
      const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, ...locked, returnerKickoff: NOW - 1, cutNotBefore: NOW + 1_800_000 })[0]!;
      expect(plan.action).toBe("hold");
      expect(plan.drop).toBeNull();
      expect(plan.holdUntil).toBeUndefined();
    });
    test("his team is on bye: the new hold", () => {
      const { view, rail } = fixture(16, "Questionable");
      const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, ...locked, returnerKickoff: null })[0]!;
      expect(plan.action).toBe("hold");
      expect(plan.drop).toBeNull();
    });
    test("kickoff not supplied (schedule unread): no kickoff-lock hold", () => {
      const { view, rail } = fixture(16, "Questionable");
      const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, ...locked })[0]!;
      expect(plan.action).toBe("activate");
      expect(plan.drop).not.toBeNull();
    });
  });
  test("a second eligible man who is not locked is the stash", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out", wr6: "Out" }), cfg, stashLocked: new Set(["P rb5"]) })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.stash?.playerId).toBe("wr6");
    expect(plan.drop).toBeNull();
  });
  test("locked set absent or null: behaviour unchanged (the Out man is stashed)", () => {
    const { view, rail } = fixture(16, "Questionable");
    const r = withStatus(rail, { rb5: "Out" });
    expect(planReserveActivation({ view, settings: S, cap: 16, railRoster: r, cfg })[0]!.stash?.playerId).toBe("rb5");
    expect(planReserveActivation({ view, settings: S, cap: 16, railRoster: r, cfg, stashLocked: null })[0]!.stash?.playerId).toBe("rb5");
    expect(planReserveActivation({ view, settings: S, cap: 16, railRoster: r, cfg, stashLocked: new Set() })[0]!.stash?.playerId).toBe("rb5");
  });
  test("a locked man who does not qualify for IR changes nothing: the forced cut as before", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg, stashLocked: new Set(["P rb5"]) })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop).not.toBeNull();
    expect(plan.stash).toBeNull();
  });
  test("a free seat needs neither a stash nor a hold, locked man or not", () => {
    const { view, rail } = fixture(15, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: withStatus(rail, { rb5: "Out" }), cfg, stashLocked: new Set(["P rb5"]) })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop).toBeNull();
    expect(plan.stash).toBeNull();
  });
});

// 2026-10-07, 03:07 ET: fourteen active, two on IR, two no-drop claims pending,
// Dowdle flips Out -> Questionable eight minutes before the waiver run. The
// old rule counted the held seats as taken and recorded "drop Croskey-Merritt
// (96 for the season) and activate Dowdle". A claim is a maybe (we were last
// in the order and the Bengals claim did lose); a drop is for the season.
describe("a seat held for a pending no-drop claim is still a seat for the returning man (2026-10-07)", () => {
  test("one free seat, one held claim: he takes it, nobody is dropped, the claim is cancelled", () => {
    const { view, rail } = fixture(15, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg, heldClaims: [claim("t1", 137)] })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop).toBeNull();
    expect(plan.cancel.map((c) => c.transactionId)).toEqual(["t1"]);
    expect(plan.reason).toContain("cancelled");
  });
  test("two free seats, two held claims: he takes one, the cheaper claim is cancelled, the dearer keeps its seat", () => {
    const { view, rail } = fixture(14, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg, heldClaims: [claim("harvey", 137.4), claim("cin", 71.3)] })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop).toBeNull();
    expect(plan.cancel.map((c) => c.transactionId)).toEqual(["cin"]);
  });
  test("two free seats, one held claim: nothing is cancelled", () => {
    const { view, rail } = fixture(14, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg, heldClaims: [claim("harvey", 137.4)] })[0]!;
    expect(plan.drop).toBeNull();
    expect(plan.cancel).toEqual([]);
  });
  test("physically full: the forced drop as before, and every held claim is cancelled because no seat survives the move", () => {
    const { view, rail } = fixture(16, "Questionable");
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: rail, cfg, heldClaims: [claim("t1", 50)] })[0]!;
    expect(plan.action).toBe("activate");
    expect(plan.drop).not.toBeNull();
    expect(plan.cancel.map((c) => c.transactionId)).toEqual(["t1"]);
  });
  test("a release (he is the cheapest body himself) also cancels the seatless claims", () => {
    const { view, rail } = fixture(16, "Questionable");
    const cheap = rail.map((p) => (p.playerId === "collins" ? { ...p, points: 20 } : p));
    const plan = planReserveActivation({ view, settings: S, cap: 16, railRoster: cheap, cfg, heldClaims: [claim("t1", 50)] })[0]!;
    expect(plan.action).toBe("release");
    expect(plan.cancel.map((c) => c.transactionId)).toEqual(["t1"]);
  });
  test("claimsToCancel: cheapest first, whole claims, only as many as the overflow needs", () => {
    const held = [claim("a", 100), claim("b", 30), claim("c", 60, 2)];
    expect(claimsToCancel(held, 4).map((c) => c.transactionId)).toEqual([]);
    expect(claimsToCancel(held, 3).map((c) => c.transactionId)).toEqual(["b"]);
    expect(claimsToCancel(held, 2).map((c) => c.transactionId)).toEqual(["b", "c"]);
    expect(claimsToCancel(held, 0).map((c) => c.transactionId)).toEqual(["b", "c", "a"]);
    expect(claimsToCancel([], 0)).toEqual([]);
    // A self-financing claim (a drop named) holds no seat and is never cancelled.
    expect(claimsToCancel([claim("swap", 10, 0)], 0)).toEqual([]);
  });
});

// The pass itself (reconcileReserve) over injected reads and writes, 2026-12-07:
// sixteen active, a man stale on IR, one bench man Out who is the only
// stash. All of our men are on HOU in this fixture, so one game decides every
// kickoff.
describe("reconcileReserve and the kickoff lock on a stash (2026-12-07)", () => {
  const M = 60_000;
  const T0 = Date.UTC(2026, 11, 7, 16, 0);
  const LOCK_MSG = "graphql roster_update_reserve: Sorry, you must wait until this week's games are complete to move this player to IR.";
  const STORE = `${tmpdir()}/sleeper-coach-test/stash-kickoff-reconcile-${process.pid}.json`;
  function setup(game: Pick<ScheduleGame, "startTime" | "status"> & Partial<Pick<ScheduleGame, "away" | "home">>, refusedIds: string[] = []) {
    resetReserveState();
    rmSync(STORE, { force: true });
    const { view, rail } = fixture(16, "Questionable");
    const railOut = rail.map((p) => (p.playerId === "rb5" ? { ...p, injuryStatus: "Out" } : p));
    const log = { writes: [] as string[][], events: [] as string[], refused: [...refusedIds] };
    const io: ReserveIo = {
      league: async () => ({ settings: S, roster_positions: ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF", "BN", "BN", "BN", "BN", "BN", "BN"], scoring_settings: {} }) as Awaited<ReturnType<ReserveIo["league"]>>,
      rosterView: async () => view,
      nflState: async () => ({ week: 13, season: "2026" }),
      weekSchedule: async () => [{ gameId: "g", away: "HOU", home: "DAL", ...game }],
      snapshot: async () => ({ ourRosterId: 3, rosterOf: new Map([[3, railOut]]), playerById: new Map() }),
      scheduleContext: async () => ({ upcomingWeeks: [13, 14, 15, 16], remainingWeeks: 4, headToHeadRemaining: 1 }),
      currentStarters: async () => [],
      pendingClaimPlayers: async () => NO_PENDING,
      loadStartableThisWeek: async () => () => false,
      dropPlayers: async () => { throw new Error("nobody is cut in this test"); },
      updateReserve: async (_gql, reserve) => { log.writes.push(reserve); throw new Error(LOCK_MSG); },
      cancelWaiverClaim: async () => { throw new Error("no claim"); },
      stashRefusals: () => log.refused,
      freezeState: () => ({ frozen: false, reason: "" }),
      logEvent: (_a, type) => { log.events.push(type); },
      sendAlert: async () => {},
    };
    const look = (now: number) => reconcileReserve({ gql: async () => ({}), tokenReady: async () => true, now, intents: new DropIntentStore(STORE), io });
    return { log, look };
  }
  test("his game has kicked off (complete, nothing in progress): the pass holds, writes nothing, cuts nobody", async () => {
    const { log, look } = setup({ startTime: T0 - 3 * 3_600_000, status: "complete" });
    expect(RESERVE_LOCKED_RE.test(LOCK_MSG)).toBe(true);
    const plan = await look(T0);
    expect(plan?.action).toBe("hold");
    expect(plan?.drop).toBeNull();
    expect(log.writes).toEqual([]);
    expect(log.events).toContain("ir-activate-held");
    // Looked at again within the hour, not every poll.
    expect(await look(T0 + 30 * M)).toBeNull();
    expect((await look(T0 + 61 * M))?.action).toBe("hold");
  });
  test("a persisted refusal with his own game still ahead: no kickoff-lock hold; the final-report hold (cut named, holdUntil) as before", async () => {
    const { log, look } = setup({ startTime: T0 + 72 * 3_600_000, status: "pre_game" }, ["rb5"]); // Thu 11:00 ET: the final report is Wed 18:00 ET
    const plan = await look(T0);
    expect(plan?.action).toBe("hold");
    expect(plan?.drop).not.toBeNull();
    expect(plan?.holdUntil).toBeGreaterThan(T0);
    expect(log.writes).toEqual([]);
  });
  test("a persisted refusal and his game kicked off: the new hold, nobody cut", async () => {
    const { log, look } = setup({ startTime: T0 - 3_600_000, status: "complete" }, ["rb5"]);
    const plan = await look(T0);
    expect(plan?.action).toBe("hold");
    expect(plan?.drop).toBeNull();
    expect(plan?.holdUntil).toBeUndefined();
    expect(log.writes).toEqual([]);
  });
});
