// Replay of Wednesday 2026-12-09, 03:07 ET, on the league as captured the
// evening before (analysis/incidents/league-2026-12-08.json) and the week-14
// slate (schedule-2026-week14.json, read from Sleeper's scores feed on
// 2026-12-09): fifteen active, Jayden Daniels (WAS) on injured reserve, a
// no-drop claim for Zach Charbonnet (tx 1436034403011657728) pending into the
// one open seat. Sleeper reset Daniels from Out to Questionable at 03:07; the
// deployed code activated him into the claim's seat and cancelled the claim,
// Sleeper refused the cancel ("wait for waivers to clear"), and at 03:16 the
// claim failed "too many players". Nine minutes of patience would have won it.
// The rule: an activation that would leave a pending no-drop claim seatless
// waits for the claim to process, until the roster must be legal for our next
// game (reserve-hold.ts claimSeatDeadline).
import { beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildRosterView } from "../analysis/roster-view.ts";
import { DEFAULT_FAIRNESS } from "../analysis/trade-fair.ts";
import { DEFAULT_RAILS, type RailPlayer } from "../analysis/rails.ts";
import { openFixture } from "../analysis/incidents/fixture.ts";
import raw from "../analysis/incidents/league-2026-12-08.json";
import slate from "../analysis/incidents/schedule-2026-week14.json";
import { planReserveActivation, reconcileReserve, currentReserveHold, resetReserveState, LOCK_RETRY_MS, type HeldClaim, type ReserveIo } from "./reserve-reconcile.ts";
import { forcedCutNotBefore, fmtZoned, claimSeatDeadline, claimHoldUntil } from "./reserve-hold.ts";
import { DropIntentStore } from "./drop-intent.ts";
import { NO_PENDING, type PendingClaims } from "./pending-claims.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";
import type { Roster, League } from "../sleeper/types.ts";

const { LEAGUE, fx, idOf, tradePlayer, ourRoster } = openFixture(raw);
const S = { reserve_slots: 2, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_cov: 1, reserve_allow_doubtful: 0, reserve_allow_na: 0, reserve_allow_dnr: 0, trade_deadline: 11, waiver_type: 0 } as unknown as League["settings"];
const CAP = LEAGUE.rosterPositions.filter((s) => s !== "IR").length; // 16
const cfg = { ...DEFAULT_FAIRNESS, upcomingWeeks: [14, 15, 16, 17], remainingWeeks: 4, headToHeadRemaining: 1 };
const mine = ourRoster();
const GAMES = (slate as { games: ScheduleGame[] }).games;
const DANIELS = idOf("Jayden Daniels");
const CHARBONNET = idOf("Zach Charbonnet");
const ETIENNE = idOf("Travis Etienne Jr.");
const CLAIM = (LEAGUE.pendingClaims as unknown as { claims: { transactionId: string; leg: number; adds: string[]; seats: number }[] }).claims[0] ?? null;
const ET = "America/New_York";
/** December 2026: EST, UTC-5. */
const et = (d: number, hh: number, mm = 0, ss = 0): number => Date.UTC(2026, 11, d, hh + 5, mm, ss);
const MIN = 60_000;
const HOUR = 60 * MIN;
const WED_0307 = et(9, 3, 7);
const WED_0321 = et(9, 3, 21);
/** Sunday 13:00 ET less the two-hour lead: no game is in progress then
 *  (Thursday's MIN@NE, 20:15 ET, is over at 00:15 Friday), so the walk back
 *  through overlapping games does not move it and no margin is taken. The
 *  game that sets it is the first of ours on the slate, the nine 13:00 games
 *  of which KC@CIN (Mahomes, Walker, Brown, McPherson) and HOU@WAS (Collins,
 *  Daniels) hold seven of our men. */
const DEADLINE = et(13, 11);
const OUR_TEAMS = (view: { active: { team: string | null }[]; reserve: { team: string | null }[] }): (string | null)[] => [...view.active, ...view.reserve].map((e) => e.team);

/** The roster as Sleeper's GraphQL read carries it, Daniels Questionable. */
const FLIP: Record<string, string | null> = { [DANIELS]: "Questionable" };
function rosterOf(players: string[], reserve: string[], status: Record<string, string | null> = FLIP): Roster {
  const player_map: NonNullable<Roster["player_map"]> = {};
  for (const id of players) {
    const p = fx(id);
    if (p.position === "DEF") continue; // a defense has no player_map row
    const [first, ...rest] = p.name.split(" ");
    player_map[id] = { player_id: id, first_name: first ?? "", last_name: rest.join(" "), position: p.position, fantasy_positions: [p.position], team: p.team, status: "Active", injury_status: id in status ? status[id] ?? null : p.injuryStatus, news_updated: null };
  }
  return { roster_id: 3, owner_id: "u", players, starters: mine.starters, reserve, keepers: null, settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 }, player_map };
}
const railOf = (players: string[], reserve: string[], status: Record<string, string | null> = FLIP): RailPlayer[] =>
  players.map((id) => tradePlayer(id, { onIr: reserve.includes(id), injuryStatus: id in status ? status[id] ?? undefined : fx(id).injuryStatus ?? undefined }));
const held = (): HeldClaim[] => [{ transactionId: CLAIM!.transactionId, leg: CLAIM!.leg, adds: CLAIM!.adds, drops: [], seats: CLAIM!.seats, value: fx(CHARBONNET).value, names: [fx(CHARBONNET).name] }];
const starters = mine.starters.map((id) => fx(id).name);

function plan(players: string[], over: { heldClaims?: HeldClaim[]; claimsUnread?: boolean; now?: number; claimHoldUntil?: number | null; cutNotBefore?: number | null; returnerKickoff?: number | null } = {}) {
  const view = buildRosterView(rosterOf(players, mine.reserve));
  const args = { view, settings: S, cap: CAP, railRoster: railOf(players, mine.reserve), cfg, rails: DEFAULT_RAILS, keep: starters, heldClaims: over.heldClaims ?? [], now: over.now ?? WED_0307, ...(over.claimsUnread ? { claimsUnread: true } : {}), ...(over.cutNotBefore !== undefined ? { cutNotBefore: over.cutNotBefore } : {}), ...(over.returnerKickoff !== undefined ? { returnerKickoff: over.returnerKickoff } : {}) };
  return { view, plan: planReserveActivation(over.claimHoldUntil !== undefined ? { ...args, claimHoldUntil: over.claimHoldUntil } : args)[0]! };
}

describe("2026-12-09: the capture and the slate", () => {
  test("fifteen active, Daniels (WAS) alone on IR, one no-drop claim for Charbonnet into the open seat", () => {
    expect(mine.players.length - mine.reserve.length).toBe(15);
    expect(mine.reserve).toEqual([DANIELS]);
    expect(CAP).toBe(16);
    expect(CLAIM?.transactionId).toBe("1436034403011657728");
    expect(CLAIM?.adds).toEqual([CHARBONNET]);
    expect(CLAIM?.seats).toBe(1);
    expect(fx(CHARBONNET).value).toBe(51.6);
  });
  test("week 14: Thursday MIN@NE 20:15 ET (none of ours), nine games Sunday 13:00 ET", () => {
    const sorted = [...GAMES].sort((a, b) => a.startTime - b.startTime);
    expect(sorted[0]!.startTime).toBe(et(10, 20, 15));
    expect(`${sorted[0]!.away}@${sorted[0]!.home}`).toBe("MIN@NE");
    expect(GAMES.filter((g) => g.startTime === et(13, 13)).length).toBe(9);
    const { view } = plan(mine.players);
    const ours = new Set(OUR_TEAMS(view));
    expect(ours.has("MIN") || ours.has("NE")).toBe(false);
    expect(GAMES.filter((g) => g.startTime === et(13, 13) && (ours.has(g.away) || ours.has(g.home))).length).toBeGreaterThan(1);
  });
  test("the deadline for the real slate at Wed 03:07 ET and our real teams is Sunday 13 Dec 11:00 ET", () => {
    const { view } = plan(mine.players);
    expect(WED_0307).toBe(Date.UTC(2026, 11, 9, 8, 7));
    expect(claimSeatDeadline(GAMES, OUR_TEAMS(view), WED_0307)).toBe(DEADLINE);
    expect(DEADLINE).toBe(Date.UTC(2026, 11, 13, 16, 0));
    expect(fmtZoned(DEADLINE, ET)).toBe("Sun Dec 13 11:00 ET");
  });
});

describe("Wed 03:07 ET, the claim pending: the activation waits (hold, no write, no cancel)", () => {
  const { view, plan: p } = plan(mine.players, { heldClaims: held(), claimHoldUntil: DEADLINE });
  test("a hold: no drop, no stash, no cancel, held until the deadline, kind claim", () => {
    expect(view.active.length).toBe(15);
    expect(p.playerId).toBe(DANIELS);
    expect(p.action).toBe("hold");
    expect(p.drop).toBeNull();
    expect(p.stash).toBeNull();
    expect(p.cancel).toEqual([]);
    expect(p.holdUntil).toBe(DEADLINE);
    expect(p.holdFor).toBe("claim");
    expect(p.waitsFor?.map((c) => c.transactionId)).toEqual([CLAIM!.transactionId]);
  });
  test("the reason names the man, the claim and the deadline", () => {
    expect(p.reason).toContain("Jayden Daniels");
    expect(p.reason).toContain("Zach Charbonnet");
    expect(p.reason).toContain(CLAIM!.transactionId);
    expect(p.reason).toContain("Sun Dec 13 11:00 ET");
  });
});

describe("Wed 03:21 ET, the claim lost: a seat is free, nothing held", () => {
  test("activated with no drop and nothing to cancel", () => {
    const { view, plan: p } = plan(mine.players, { heldClaims: [], now: WED_0321, claimHoldUntil: DEADLINE });
    expect(view.active.length).toBe(15);
    expect(p.action).toBe("activate");
    expect(p.drop).toBeNull();
    expect(p.stash).toBeNull();
    expect(p.cancel).toEqual([]);
    expect(p.reserveAfter).toEqual([]);
  });
});

describe("Wed 03:21 ET, the claim won: sixteen active and Daniels stale, the full-roster path as before", () => {
  const players = [...mine.players, CHARBONNET];
  const hold = forcedCutNotBefore("WAS", GAMES, ET)!;
  test("his final report is Friday 18:00 ET; nobody can be stashed; the cut is Travis Etienne Jr. (35.2, the lowest value among the men who do not start), held until the report", () => {
    expect(hold.until).toBe(et(11, 18));
    const { view, plan: p } = plan(players, { now: WED_0321, claimHoldUntil: DEADLINE, cutNotBefore: hold.until, returnerKickoff: hold.kickoff });
    expect(view.active.length).toBe(16);
    expect(p.action).toBe("hold");
    expect(p.holdFor).toBeUndefined();
    expect(p.holdUntil).toBe(hold.until);
    expect(p.stash).toBeNull();
    expect(p.drop?.playerId).toBe(ETIENNE);
    // The lowest value among the men who do not start this week: McPherson
    // (K, 34.1) is lower but starts, and is kept.
    const bench = players.filter((id) => id !== DANIELS && !mine.starters.includes(id));
    expect(Math.min(...bench.map((id) => fx(id).value))).toBe(fx(ETIENNE).value);
    expect(p.cancel).toEqual([]);
  });
});

describe("the deadline reached with the claim still pending: today's behaviour", () => {
  test("now at the deadline: activated, the claim cancelled, nobody dropped", () => {
    const { plan: p } = plan(mine.players, { heldClaims: held(), now: DEADLINE, claimHoldUntil: DEADLINE });
    expect(p.action).toBe("activate");
    expect(p.drop).toBeNull();
    expect(p.cancel.map((c) => c.transactionId)).toEqual([CLAIM!.transactionId]);
    expect(p.reason).toContain("Zach Charbonnet");
    expect(p.reason).toContain("cancelled");
  });
  test("a deadline already past: the same", () => {
    const { plan: p } = plan(mine.players, { heldClaims: held(), now: DEADLINE + HOUR, claimHoldUntil: DEADLINE });
    expect(p.action).toBe("activate");
    expect(p.cancel.length).toBe(1);
  });
});

describe("no claimHoldUntil: today's behaviour", () => {
  test("absent: activated at once and the claim cancelled", () => {
    const { plan: p } = plan(mine.players, { heldClaims: held() });
    expect(p.action).toBe("activate");
    expect(p.holdFor).toBeUndefined();
    expect(p.cancel.map((c) => c.transactionId)).toEqual([CLAIM!.transactionId]);
  });
  test("null: the same", () => {
    const { plan: p } = plan(mine.players, { heldClaims: held(), claimHoldUntil: null });
    expect(p.action).toBe("activate");
    expect(p.cancel.length).toBe(1);
  });
});

describe("two free seats, one claim: nothing is cancelled, so nothing waits", () => {
  test("fourteen active: activated, no cancel, no hold", () => {
    const players = mine.players.filter((id) => id !== idOf("Sam LaPorta"));
    const { view, plan: p } = plan(players, { heldClaims: held(), claimHoldUntil: DEADLINE });
    expect(view.active.length).toBe(14);
    expect(p.action).toBe("activate");
    expect(p.cancel).toEqual([]);
    expect(p.holdFor).toBeUndefined();
  });
});

// #region claimSeatDeadline
describe("claimSeatDeadline", () => {
  const g = (away: string, home: string, startTime: number): { away: string; home: string; startTime: number } => ({ away, home, startTime });
  const WED = et(9, 3, 7);
  test("no game of ours left on the slate: null", () => {
    expect(claimSeatDeadline([g("MIN", "NE", et(10, 20, 15))], ["WAS", "KC"], WED)).toBeNull();
    expect(claimSeatDeadline([g("HOU", "WAS", et(6, 13))], ["WAS"], WED)).toBeNull();
    expect(claimSeatDeadline([], ["WAS"], WED)).toBeNull();
    expect(claimSeatDeadline([g("HOU", "WAS", et(13, 13))], [null, undefined], WED)).toBeNull();
  });
  test("our Thursday game with nothing before it: kickoff less two hours", () => {
    expect(claimSeatDeadline([g("MIN", "NE", et(10, 20, 15)), g("HOU", "WAS", et(13, 13))], ["NE"], WED)).toBe(et(10, 18, 15));
  });
  test("the earliest upcoming game of ours counts, not the earliest on the slate", () => {
    expect(claimSeatDeadline([g("MIN", "NE", et(10, 20, 15)), g("HOU", "WAS", et(13, 13))], ["was"], WED)).toBe(et(13, 11));
  });
  test("our first game Sunday 16:25 with 13:00 games before it: 13:00 less the 15 minute margin", () => {
    const games = [g("MIN", "NE", et(10, 20, 15)), g("HOU", "WAS", et(13, 13)), g("NYG", "SEA", et(13, 16, 25))];
    expect(claimSeatDeadline(games, ["SEA"], WED)).toBe(et(13, 12, 45));
  });
  test("a chain: a 09:30 game overlaps the 13:00 games, which overlap the 14:25 point", () => {
    const games = [g("HOU", "JAX", et(13, 9, 30)), g("HOU", "WAS", et(13, 13)), g("NYG", "SEA", et(13, 16, 25))];
    expect(claimSeatDeadline(games, ["SEA"], WED)).toBe(et(13, 9, 15));
  });
  test("our 13:00 game with a Saturday 20:15 game over by then: Sunday 11:00", () => {
    const games = [g("DEN", "LV", et(12, 20, 15)), g("HOU", "WAS", et(13, 13))];
    expect(claimSeatDeadline(games, ["WAS"], WED)).toBe(et(13, 11));
  });
  test("a game starting exactly at the point: moved to its kickoff, less the margin, and the walk ends", () => {
    const games = [g("DEN", "LV", et(13, 11)), g("HOU", "WAS", et(13, 13))];
    expect(claimSeatDeadline(games, ["WAS"], WED)).toBe(et(13, 10, 45));
  });
  test("a game already in progress at now, ours later in the same window: a deadline at or before now", () => {
    const now = et(13, 13, 30);
    const games = [g("HOU", "JAX", et(13, 13)), g("NYG", "SEA", et(13, 16, 25))];
    const d = claimSeatDeadline(games, ["SEA"], now)!;
    expect(d).toBe(et(13, 12, 45));
    expect(d).toBeLessThanOrEqual(now);
  });
  test("team names compare in upper case; a game exactly at now is not upcoming", () => {
    expect(claimSeatDeadline([g("HOU", "WAS", WED)], ["WAS"], WED)).toBeNull();
    expect(claimSeatDeadline([g("hou", "was", et(13, 13))], ["WAS"], WED)).toBe(et(13, 11));
  });
  test("claimHoldUntil: an unreadable slate or no game of ours left reads again in an hour", () => {
    expect(claimHoldUntil(null, ["WAS"], WED)).toBe(WED + HOUR);
    expect(claimHoldUntil([g("MIN", "NE", et(10, 20, 15))], ["WAS"], WED)).toBe(WED + HOUR);
    expect(claimHoldUntil([g("HOU", "WAS", et(13, 13))], ["WAS"], WED)).toBe(et(13, 11));
  });
});
// #endregion

// #region the pass
interface World {
  clock: number;
  players: string[];
  /** The claim is still pending. */
  claim: boolean;
  slate: "ok" | "unreadable";
  /** The pending-claims read throws. */
  pendingThrows: boolean;
  reserve: string[];
  reads: { schedule: number; snapshot: number; pending: number };
  reserveWrites: string[][];
  cancels: string[];
  events: { at: number; type: string; detail: unknown }[];
}
const claimRow = { transactionId: CLAIM!.transactionId, leg: CLAIM!.leg, adds: CLAIM!.adds, drops: [] as string[], seats: 1 };
const PENDING: PendingClaims = { adds: [CHARBONNET], drops: [], slotsNeeded: 1, claims: [claimRow], tradeGives: [] };
const everyone = new Map(Object.keys(LEAGUE.players).map((id) => [id, tradePlayer(id)] as const));

function io(w: World): ReserveIo {
  return {
    league: async () => ({ settings: S, roster_positions: LEAGUE.rosterPositions, scoring_settings: {} }) as Awaited<ReturnType<ReserveIo["league"]>>,
    rosterView: async () => buildRosterView(rosterOf(w.players, w.reserve)),
    nflState: async () => ({ week: 14, season: "2026" }),
    weekSchedule: async () => { w.reads.schedule++; if (w.slate === "unreadable") throw new Error("scores feed down"); return GAMES; },
    snapshot: async () => { w.reads.snapshot++; return { ourRosterId: 3, rosterOf: new Map([[3, railOf(w.players, w.reserve)]]), playerById: everyone }; },
    scheduleContext: async () => ({ upcomingWeeks: [14, 15, 16, 17], remainingWeeks: 4, headToHeadRemaining: 1 }),
    currentStarters: async () => mine.starters,
    pendingClaimPlayers: async () => { w.reads.pending++; if (w.pendingThrows) throw new Error("graphql down"); return w.claim ? PENDING : NO_PENDING; },
    loadStartableThisWeek: async () => (body, starter) => fx(body.playerId ?? "").position === fx(starter.playerId ?? "").position && (fx(body.playerId ?? "").weekly["14"] ?? 0) > 0,
    dropPlayers: async () => { throw new Error("nobody is cut in this replay"); },
    updateReserve: async (_gql, reserve) => { w.reserveWrites.push(reserve); w.reserve = reserve; return reserve; },
    cancelWaiverClaim: async (_gql, transactionId) => { w.cancels.push(transactionId); return "cancelled"; },
    stashRefusals: () => [],
    freezeState: () => ({ frozen: false, reason: "" }),
    logEvent: (_actor, type, _summary, detail) => { w.events.push({ at: w.clock, type, detail }); },
    sendAlert: async () => {},
  };
}
const STORE = `${tmpdir()}/sleeper-coach-test/reserve-claim-hold-replay-${process.pid}.json`;
const withoutCharbonnet = mine.players;
function world(over: Partial<World> = {}): World {
  return { clock: WED_0307, players: [...withoutCharbonnet], claim: true, slate: "ok", pendingThrows: false, reserve: [...mine.reserve], reads: { schedule: 0, snapshot: 0, pending: 0 }, reserveWrites: [], cancels: [], events: [], ...over };
}
async function pass(w: World, at: number) {
  w.clock = at;
  const refuse = async (): Promise<Record<string, unknown>> => { throw new Error("the replay makes no network call"); };
  return reconcileReserve({ gql: refuse, tokenReady: async () => true, now: at, intents: new DropIntentStore(STORE), io: io(w) });
}
const heldEvents = (w: World) => w.events.filter((e) => e.type === "ir-activate-held");

beforeEach(() => {
  rmSync(STORE, { force: true });
  resetReserveState();
});

describe("reconcileReserve at Wed 03:07 ET with the claim pending", () => {
  test("holds: no reserve write, no cancel, the hold is a claim hold until the deadline", async () => {
    const w = world();
    const p = await pass(w, WED_0307);
    expect(p?.action).toBe("hold");
    expect(p?.holdFor).toBe("claim");
    expect(w.reserveWrites).toEqual([]);
    expect(w.cancels).toEqual([]);
    const h = currentReserveHold(WED_0307 + 1);
    expect(h?.playerId).toBe(DANIELS);
    expect(h?.why).toBe("claim");
    // The hold's `until` is the reconciler's next look; the deadline rides alongside.
    expect(h?.until).toBe(WED_0307 + LOCK_RETRY_MS);
    expect(h?.deadline).toBe(DEADLINE);
    expect(h?.claims).toEqual([fx(CHARBONNET).name]);
    expect(heldEvents(w).length).toBe(1);
    const d = heldEvents(w)[0]!.detail as Record<string, unknown>;
    expect(d.action).toBe("hold");
    expect(d.why).toBe("claim");
    expect(d.until).toBe(DEADLINE);
    expect(d.claims).toEqual([{ transactionId: CLAIM!.transactionId, adds: [CHARBONNET] }]);
  });

  test("the man is looked at again in ten minutes, not an hour: a pass 5 minutes on reads nothing; one 11 minutes on, claim gone, activates with no cancel", async () => {
    const w = world();
    await pass(w, WED_0307);
    const reads = { ...w.reads };
    expect(await pass(w, WED_0307 + 5 * MIN)).toBeNull();
    expect(w.reads).toEqual(reads);
    // The look is due at +LOCK_RETRY_MS exactly.
    expect(await pass(w, WED_0307 + LOCK_RETRY_MS - 1)).toBeNull();
    w.claim = false; // lost at 03:16
    const p = await pass(w, WED_0307 + 11 * MIN);
    expect(p?.action).toBe("activate");
    expect(p?.cancel).toEqual([]);
    expect(w.reserveWrites).toEqual([[]]);
    expect(w.cancels).toEqual([]);
    expect(w.events.some((e) => e.type === "ir-activated")).toBe(true);
    expect(currentReserveHold(WED_0307 + 12 * MIN)).toBeNull();
  });

  test("the claim won (sixteen active) before the next look: the full-roster path, no cancel, the cut held for his report", async () => {
    const w = world();
    await pass(w, WED_0307);
    w.claim = false;
    w.players = [...mine.players, CHARBONNET];
    const p = await pass(w, WED_0307 + 11 * MIN);
    expect(p?.action).toBe("hold");
    expect(p?.holdFor).toBeUndefined();
    expect(p?.drop?.playerId).toBe(ETIENNE);
    expect(p?.holdUntil).toBe(et(11, 18));
    expect(w.reserveWrites).toEqual([]);
    expect(w.cancels).toEqual([]);
    expect(currentReserveHold(WED_0307 + 12 * MIN)?.why).toBeUndefined();
  });

  test("the deadline reached with the claim still pending: activated, the claim cancelled (today's behaviour)", async () => {
    const w = world();
    const p = await pass(w, DEADLINE);
    expect(p?.action).toBe("activate");
    expect(w.reserveWrites).toEqual([[]]);
    expect(w.cancels).toEqual([CLAIM!.transactionId]);
  });

  test("a hold of an hour logs once, then at most once an hour: 03:07 and 04:07 over ninety minutes", async () => {
    const w = world();
    for (let t = WED_0307; t <= WED_0307 + 90 * MIN; t += 90_000) await pass(w, t);
    const at = heldEvents(w).map((e) => e.at);
    expect(at.length).toBe(2);
    expect(at[0]).toBe(WED_0307);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(HOUR);
    expect(w.reserveWrites).toEqual([]);
    expect(w.cancels).toEqual([]);
    // Looked at every ten minutes, not every poll: ten looks in ninety minutes.
    expect(w.reads.pending).toBeLessThanOrEqual(10);
    expect(w.reads.pending).toBeGreaterThanOrEqual(9);
  });

  test("a new stretch logs again: the claim lost, then (another man's claim) held again", async () => {
    const w = world();
    await pass(w, WED_0307);
    w.claim = false;
    await pass(w, WED_0307 + 11 * MIN); // activated: the stretch is over
    w.reserve = [...mine.reserve];
    w.claim = true;
    await pass(w, WED_0307 + 20 * MIN);
    expect(heldEvents(w).length).toBe(2);
  });

  test("the slate unreadable: still a hold, an hour out, looked at again in ten minutes", async () => {
    const w = world({ slate: "unreadable" });
    const p = await pass(w, WED_0307);
    expect(p?.action).toBe("hold");
    expect(p?.holdFor).toBe("claim");
    expect(p?.holdUntil).toBe(WED_0307 + HOUR);
    expect(w.reserveWrites).toEqual([]);
    expect(w.cancels).toEqual([]);
    expect(await pass(w, WED_0307 + 5 * MIN)).toBeNull();
    expect((await pass(w, WED_0307 + 10 * MIN))?.action).toBe("hold");
  });
});
// #endregion

// #region claims unread (2026-12-09 review)
describe("the pending claims could not be read: a free seat may be a claim's", () => {
  test("pure: unread and a free seat before the deadline: hold, no cancel, no drop, waiting for nobody named", () => {
    const { plan: p } = plan(mine.players, { claimsUnread: true, claimHoldUntil: DEADLINE });
    expect(p.action).toBe("hold");
    expect(p.holdFor).toBe("claim");
    expect(p.waitsFor).toEqual([]);
    expect(p.cancel).toEqual([]);
    expect(p.drop).toBeNull();
    expect(p.holdUntil).toBe(DEADLINE);
    expect(p.reason).toContain("could not be read");
    expect(p.reason).toContain("Sun Dec 13 11:00 ET");
  });
  test("pure: unread at the deadline: activated as today", () => {
    const { plan: p } = plan(mine.players, { claimsUnread: true, now: DEADLINE, claimHoldUntil: DEADLINE });
    expect(p.action).toBe("activate");
    expect(p.cancel).toEqual([]);
  });
  test("pure: unread without a deadline: activated as today", () => {
    expect(plan(mine.players, { claimsUnread: true }).plan.action).toBe("activate");
  });
  test("pure: unread with a full roster: the full-roster path, unchanged", () => {
    const players = [...mine.players, CHARBONNET];
    const hold = forcedCutNotBefore("WAS", GAMES, ET)!;
    const { plan: p } = plan(players, { now: WED_0321, claimsUnread: true, claimHoldUntil: DEADLINE, cutNotBefore: hold.until, returnerKickoff: hold.kickoff });
    expect(p.holdFor).toBeUndefined();
    expect(p.drop?.playerId).toBe(ETIENNE);
    expect(p.holdUntil).toBe(hold.until);
  });
  test("pass: the read throws at 03:07: a hold, no write; the next look reads the claim: a claim hold naming it; then it is lost and he is activated", async () => {
    const w = world({ pendingThrows: true });
    const p = await pass(w, WED_0307);
    expect(p?.action).toBe("hold");
    expect(p?.holdFor).toBe("claim");
    expect(p?.waitsFor).toEqual([]);
    expect(w.reserveWrites).toEqual([]);
    expect(w.cancels).toEqual([]);
    expect(currentReserveHold(WED_0307 + 1)?.why).toBe("claim");
    w.pendingThrows = false;
    const p2 = await pass(w, WED_0307 + 10 * MIN);
    expect(p2?.holdFor).toBe("claim");
    expect(p2?.waitsFor?.map((c) => c.transactionId)).toEqual([CLAIM!.transactionId]);
    expect(w.reserveWrites).toEqual([]);
    w.claim = false;
    const p3 = await pass(w, WED_0307 + 20 * MIN);
    expect(p3?.action).toBe("activate");
    expect(w.cancels).toEqual([]);
  });
  test("pass: the read keeps failing to the deadline: activated, as today", async () => {
    const w = world({ pendingThrows: true });
    const p = await pass(w, DEADLINE);
    expect(p?.action).toBe("activate");
    expect(w.reserveWrites).toEqual([[]]);
  });
});

describe("the slate unreadable does not hold him for ever", () => {
  test("looks at 0, 1 h, 2 h with the claim pending: hold; at 3 h and 1 minute: activated, the claim cancelled", async () => {
    const w = world({ slate: "unreadable" });
    const looks = [0, HOUR, 2 * HOUR, 3 * HOUR + MIN];
    const got: (string | undefined)[] = [];
    for (const dt of looks) got.push((await pass(w, WED_0307 + dt))?.action);
    expect(got).toEqual(["hold", "hold", "hold", "activate"]);
    expect(w.cancels).toEqual([CLAIM!.transactionId]);
    expect(w.reserveWrites).toEqual([[]]);
  });
  test("a readable slate with none of our teams left stays rolling (Monday night, Tuesday)", async () => {
    // Every game of ours is over: the helper returns null and each look waits an hour more.
    const done = GAMES.map((g) => ({ ...g, startTime: g.startTime - 30 * 24 * HOUR }));
    const w = world();
    const save = GAMES.splice(0, GAMES.length, ...done);
    try {
      const got: (string | undefined)[] = [];
      for (const dt of [0, HOUR, 2 * HOUR, 3 * HOUR + MIN, 10 * HOUR]) got.push((await pass(w, WED_0307 + dt))?.action);
      expect(got).toEqual(["hold", "hold", "hold", "hold", "hold"]);
    } finally { GAMES.splice(0, GAMES.length, ...save); }
  });
});
// #endregion
