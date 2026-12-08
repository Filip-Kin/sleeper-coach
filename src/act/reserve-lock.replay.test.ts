// Replay of week 12 (Thanksgiving) on the league as captured 2026-11-25
// 09:23 ET (analysis/incidents/league-2026-11-25.json) and that week's slate
// (schedule-2026-week12.json): Wed 20:00 GB@LAR, Thu 13:00 CHI@DET, 16:30
// PHI@DAL, 20:20 KC@BUF, Fri 15:00 DEN@PIT, Sunday, Mon 20:15 CAR@TB.
//
// Kenneth Walker III (KC) is on IR and Questionable since the Wednesday
// reset; sixteen active, nobody qualifies for his seat, the forced cut is
// Juwan Johnson (52 rest-of-season) and it is held for Walker's final
// injury report, Wed 18:00 ET. Two looks then put the write at 18:30, ninety
// minutes before GB@LAR kicks off. Sleeper refuses reserve writes only while
// a game is in progress. The deployed code deferred a locked look to four
// hours after the week's LAST kickoff, Tuesday 00:15 ET: one slipped look
// and Walker would have sat on IR through his own Thursday game with the
// whole of Wednesday night open.
//
// The pass under test is reconcileReserve itself, its reads and writes
// replaced by the capture (ReserveIo).
import { beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildRosterView } from "../analysis/roster-view.ts";
import { openFixture } from "../analysis/incidents/fixture.ts";
import raw from "../analysis/incidents/league-2026-11-25.json";
import slate from "../analysis/incidents/schedule-2026-week12.json";
import { reconcileReserve, currentReserveHold, resetReserveState, LOCK_RETRY_MS, HOLD_SLACK_MS, type ReserveIo } from "./reserve-reconcile.ts";
import { forcedCutNotBefore } from "./reserve-hold.ts";
import { DropIntentStore } from "./drop-intent.ts";
import { NO_PENDING } from "./pending-claims.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";
import type { Roster, League } from "../sleeper/types.ts";
import type { RailPlayer } from "../analysis/rails.ts";

const { LEAGUE, fx, idOf, tradePlayer, ourRoster } = openFixture(raw);
const S = { reserve_slots: 2, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_cov: 1, reserve_allow_doubtful: 0, reserve_allow_na: 0, reserve_allow_dnr: 0, trade_deadline: 11, waiver_type: 0 } as unknown as League["settings"];
const mine = ourRoster();
const WALKER = idOf("Kenneth Walker III");
const JOHNSON = idOf("Juwan Johnson");
const GAMES = (slate as { games: ScheduleGame[] }).games;
const ET = "America/New_York";
const et = (d: number, hh: number, mm = 0, ss = 0): number => Date.UTC(2026, 10, d, hh + 5, mm, ss); // November 2026, EST
const MIN = 60_000;
const POLL = 90_000;
/** Kickoff to the feed's "complete". */
const GAME = 3 * 60 * MIN + 15 * MIN;
const WED_GAME_OVER = et(25, 20) + GAME; // 23:15 ET
const THU_FIRST_KICKOFF = et(26, 13);
const WALKER_KICKOFF = et(26, 20, 20);
const LOCK_MSG = "You must wait until this week's games are complete to make this move.";

interface World {
  clock: number;
  players: string[];
  reserve: string[];
  games: ScheduleGame[];
  /** How far the scores feed lags the field. */
  feedLag: number;
  /** How long a pass takes between its two slate reads. */
  passTakes: number;
  slateReads: number;
  tokenDown: (t: number) => boolean;
  drops: { at: number; ids: string[] }[];
  reserveWrites: { at: number; reserve: string[]; refused: boolean }[];
  events: { at: number; type: string; summary: string }[];
  alerts: string[];
}
const statusAt = (g: ScheduleGame, t: number): string => (t < g.startTime ? "pre_game" : t < g.startTime + GAME ? "in_game" : "complete");
const playing = (w: World, t: number): boolean => w.games.some((g) => statusAt(g, t) === "in_game");

function rosterOf(w: World): Roster {
  const player_map: NonNullable<Roster["player_map"]> = {};
  for (const id of w.players) {
    const p = fx(id);
    if (p.position === "DEF") continue;
    const [first, ...rest] = p.name.split(" ");
    player_map[id] = { player_id: id, first_name: first ?? "", last_name: rest.join(" "), position: p.position, fantasy_positions: [p.position], team: p.team, status: "Active", injury_status: p.injuryStatus, news_updated: null };
  }
  return { roster_id: 3, owner_id: "u", players: w.players, starters: mine.starters, reserve: w.reserve, keepers: null, settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 }, player_map };
}
const railOf = (w: World): RailPlayer[] => w.players.map((id) => tradePlayer(id, { onIr: w.reserve.includes(id) }));

function io(w: World): ReserveIo {
  return {
    league: async () => ({ settings: S, roster_positions: LEAGUE.rosterPositions, scoring_settings: {} }) as Awaited<ReturnType<ReserveIo["league"]>>,
    rosterView: async () => buildRosterView(rosterOf(w)),
    nflState: async () => ({ week: 12, season: "2026" }),
    weekSchedule: async () => {
      const t = w.clock - w.feedLag + (w.slateReads++ % 2 ? w.passTakes : 0);
      return w.games.map((g) => ({ ...g, status: statusAt(g, t) }));
    },
    snapshot: async () => ({ ourRosterId: 3, rosterOf: new Map([[3, railOf(w)]]), playerById: new Map() }),
    scheduleContext: async () => ({ upcomingWeeks: [12, 13, 14, 15], remainingWeeks: 4, headToHeadRemaining: 1 }),
    currentStarters: async () => mine.starters,
    pendingClaimPlayers: async () => NO_PENDING,
    loadStartableThisWeek: async () => (body, starter) => fx(body.playerId ?? "").position === fx(starter.playerId ?? "").position && (fx(body.playerId ?? "").weekly["12"] ?? 0) > 0,
    dropPlayers: async (_gql, ids) => {
      w.drops.push({ at: w.clock, ids });
      w.players = w.players.filter((id) => !ids.includes(id));
      w.reserve = w.reserve.filter((id) => !ids.includes(id));
      return { transactionId: "t", status: "complete" };
    },
    // Sleeper's own rule, from the field and not from the feed.
    updateReserve: async (_gql, reserve) => {
      const refused = playing(w, w.clock);
      w.reserveWrites.push({ at: w.clock, reserve, refused });
      if (refused) throw new Error(LOCK_MSG);
      w.reserve = reserve;
      return reserve;
    },
    cancelWaiverClaim: async () => { throw new Error("no claim in this replay"); },
    stashRefusals: () => [],
    freezeState: () => ({ frozen: false, reason: "" }),
    logEvent: (_actor, type, summary) => { w.events.push({ at: w.clock, type, summary }); },
    sendAlert: async (title) => { w.alerts.push(title); },
  };
}

const STORE = `${tmpdir()}/sleeper-coach-test/reserve-lock-replay-${process.pid}.json`;
function world(over: Partial<World> = {}): World {
  return { clock: 0, players: [...mine.players], reserve: [...mine.reserve], games: GAMES, feedLag: 0, passTakes: 0, slateReads: 0, tokenDown: () => false, drops: [], reserveWrites: [], events: [], alerts: [], ...over };
}
/** The daemon's poll, every ninety seconds from `from` until `to`. */
async function run(w: World, from: number, to: number, each?: (t: number) => void): Promise<void> {
  const intents = new DropIntentStore(STORE);
  const refuse = async (): Promise<Record<string, unknown>> => { throw new Error("the replay makes no network call"); };
  for (let t = from; t <= to; t += POLL) {
    w.clock = t;
    w.slateReads = 0;
    await reconcileReserve({ gql: refuse, tokenReady: async () => !w.tokenDown(t), now: t, intents, io: io(w) });
    each?.(t);
  }
}
const of = (w: World, type: string) => w.events.filter((e) => e.type === type);

beforeEach(() => {
  rmSync(STORE, { force: true });
  resetReserveState();
});

describe("2026-11-25: the capture", () => {
  test("sixteen active, Walker (KC, Questionable) alone on IR, Johnson the cheapest legal cut, no claim", () => {
    expect(mine.players.length - mine.reserve.length).toBe(16);
    expect(mine.reserve).toEqual([WALKER]);
    expect(fx(WALKER).injuryStatus).toBe("Questionable");
    expect(fx(WALKER).team).toBe("KC");
    expect(mine.starters).not.toContain(JOHNSON);
    expect(LEAGUE.pendingClaims.adds).toEqual([]);
  });
  test("the slate: GB@LAR Wednesday 20:00 ET, CHI@DET Thursday 13:00, Walker's KC@BUF Thursday 20:20, CAR@TB Monday 20:15", () => {
    const at = (away: string) => GAMES.find((g) => g.away === away)!.startTime;
    expect(at("GB")).toBe(et(25, 20));
    expect(at("CHI")).toBe(THU_FIRST_KICKOFF);
    expect(at("KC")).toBe(WALKER_KICKOFF);
    expect(Math.max(...GAMES.map((g) => g.startTime))).toBe(et(30, 20, 15));
    expect(forcedCutNotBefore("KC", GAMES, ET)!.until).toBe(et(25, 18));
  });
});

describe("2026-11-25: a look during Wednesday night's game", () => {
  test("nothing slips: held to 18:00, intent at 18:00, Johnson cut and Walker activated at 18:30, before the first kickoff", async () => {
    const w = world();
    await run(w, et(25, 17, 30), et(25, 19, 59));
    expect(of(w, "ir-activate-held").length).toBeGreaterThan(0);
    expect(of(w, "ir-activate-intent").map((e) => e.at)).toEqual([et(25, 18)]);
    expect(w.drops).toEqual([{ at: et(25, 18, 30), ids: [JOHNSON] }]);
    expect(w.reserveWrites).toEqual([{ at: et(25, 18, 30), reserve: [], refused: false }]);
    expect(of(w, "ir-activate-deferred")).toEqual([]);
  });

  test("the confirming look slips past 20:00: nothing is written during the game, and the write goes on the first look after it, Wednesday night", async () => {
    // The token is not ready from 18:20 to 20:05 (the look that should have
    // written at 18:30 never happens).
    const w = world({ tokenDown: (t) => t >= et(25, 18, 20) && t < et(25, 20, 5) });
    const during: (ReturnType<typeof currentReserveHold>)[] = [];
    await run(w, et(25, 17, 30), et(26, 12, 59), (t) => { if (t >= et(25, 20, 30) && t < et(25, 23)) during.push(currentReserveHold(t)); });
    // One line for the locked stretch, naming the game.
    const deferred = of(w, "ir-activate-deferred");
    expect(deferred.length).toBe(1);
    expect(deferred[0]!.at).toBeGreaterThanOrEqual(et(25, 20, 5));
    expect(deferred[0]!.at).toBeLessThan(et(25, 20, 7));
    expect(deferred[0]!.summary).toContain("GB@LAR in progress");
    // No write of any kind while the game is on: Johnson is not cut for a
    // reserve write Sleeper would refuse.
    expect(w.drops.filter((d) => d.at < WED_GAME_OVER)).toEqual([]);
    expect(w.reserveWrites.filter((r) => r.refused)).toEqual([]);
    // The first look that finds no game in progress writes: within one
    // retry of the final whistle, Wednesday night, not Tuesday 00:15.
    expect(w.drops.length).toBe(1);
    expect(w.drops[0]!.ids).toEqual([JOHNSON]);
    expect(w.drops[0]!.at).toBeGreaterThanOrEqual(WED_GAME_OVER);
    expect(w.reserveWrites.length).toBe(1);
    expect(w.reserveWrites[0]!.at).toBeLessThanOrEqual(WED_GAME_OVER + LOCK_RETRY_MS + POLL);
    expect(w.reserveWrites[0]!.at).toBeLessThan(THU_FIRST_KICKOFF);
    expect(of(w, "ir-activated").length).toBe(1);
    expect(w.reserve).toEqual([]);
    expect(w.alerts).toEqual([]);
    // While the game is on the stale man is a known state (the invariant
    // and the canary read this), never an unexplained one.
    expect(during.length).toBeGreaterThan(50);
    expect(during.every((h) => h?.playerId === WALKER && h.why === "lock")).toBe(true);
  });

  test("the first look of all comes during the game (a restart at 20:10): the two looks are taken during it, the write right after it", async () => {
    const w = world();
    await run(w, et(25, 20, 10), et(26, 12, 59));
    expect(of(w, "ir-activate-intent").map((e) => e.at)).toEqual([et(25, 20, 10)]);
    expect(of(w, "ir-activate-deferred").length).toBe(1);
    expect(w.drops.length).toBe(1);
    expect(w.reserveWrites.length).toBe(1);
    expect(w.reserveWrites[0]!.refused).toBe(false);
    expect(w.reserveWrites[0]!.at).toBeGreaterThanOrEqual(WED_GAME_OVER);
    expect(w.reserveWrites[0]!.at).toBeLessThanOrEqual(WED_GAME_OVER + LOCK_RETRY_MS + POLL);
  });

  test("a kickoff between the slate read and the write: Sleeper's refusal cuts nobody twice and the write goes after the game", async () => {
    // A free seat (Johnson already gone), the feed two minutes behind the
    // field, the first look thirty seconds after kickoff.
    const w = world({ players: mine.players.filter((id) => id !== JOHNSON), feedLag: 2 * MIN });
    await run(w, et(25, 20, 0, 30), et(26, 12, 59));
    expect(w.drops).toEqual([]);
    expect(w.reserveWrites.filter((r) => r.refused).length).toBe(1);
    expect(w.reserveWrites.filter((r) => !r.refused).length).toBe(1);
    const done = w.reserveWrites.find((r) => !r.refused)!;
    expect(done.at).toBeGreaterThanOrEqual(WED_GAME_OVER);
    expect(done.at).toBeLessThanOrEqual(WED_GAME_OVER + 2 * MIN + LOCK_RETRY_MS + POLL);
    expect(of(w, "ir-activate-failed")).toEqual([]);
    expect(w.alerts).toEqual([]);
  });
});

describe("a kickoff during the pass that would cut", () => {
  test("the slate is read again right before the drop: the game has started, Johnson is not cut for a write Sleeper refuses", async () => {
    // The confirming look comes at 19:58:30 and its own reads take two minutes.
    const w = world({ passTakes: 2 * MIN, tokenDown: (t) => t >= et(25, 18, 20) && t < et(25, 19, 58) });
    await run(w, et(25, 17, 30), et(26, 12, 59));
    expect(w.drops.filter((d) => d.at < WED_GAME_OVER)).toEqual([]);
    expect(w.reserveWrites.filter((r) => r.refused)).toEqual([]);
    expect(of(w, "ir-activate-deferred").length).toBe(1);
    expect(of(w, "ir-activate-deferred")[0]!.at).toBe(et(25, 19, 58, 30));
    expect(w.drops.length).toBe(1);
    expect(w.reserveWrites.length).toBe(1);
    expect(w.reserveWrites[0]!.at).toBeLessThanOrEqual(WED_GAME_OVER + LOCK_RETRY_MS + POLL);
  });
});

describe("a hold that ends inside a game", () => {
  // The same roster with Walker's game moved to Sunday 13:00: his final
  // report is then Friday 18:00 ET, and DEN@PIT (Friday 15:00) is in
  // progress until 18:15.
  const sunday = GAMES.map((g) => (g.away === "KC" ? { ...g, startTime: et(29, 13) } : g));
  test("the first look is taken at the hold's end, during the game; the write goes at 18:30, on the confirming look, not half an hour after the game", async () => {
    expect(forcedCutNotBefore("KC", sunday, ET)!.until).toBe(et(27, 18));
    const w = world({ games: sunday });
    const seen: (ReturnType<typeof currentReserveHold>)[] = [];
    await run(w, et(27, 17, 30), et(27, 19, 30), (t) => { if (t < et(27, 18)) seen.push(currentReserveHold(t)); });
    // Before 18:00 the reason he is on IR is the report, not the game.
    expect(seen.every((h) => h?.playerId === WALKER && h.why === undefined && h.until === et(27, 18))).toBe(true);
    expect(of(w, "ir-activate-intent").map((e) => e.at)).toEqual([et(27, 18)]);
    expect(w.drops).toEqual([{ at: et(27, 18, 30), ids: [JOHNSON] }]);
    expect(w.reserveWrites).toEqual([{ at: et(27, 18, 30), reserve: [], refused: false }]);
  });
});

describe("2026-12-02: a final-report hold past its end", () => {
  test("currentReserveHold keeps the report hold, `until` unchanged, for HOLD_SLACK_MS past it, then lets go", async () => {
    const w = world();
    await run(w, et(25, 17, 30), et(25, 17, 59));
    expect(currentReserveHold(et(25, 17, 59))?.until).toBe(et(25, 18));
    const inSlack = currentReserveHold(et(25, 18) + HOLD_SLACK_MS - 1);
    expect(inSlack?.playerId).toBe(WALKER);
    expect(inSlack?.until).toBe(et(25, 18));
    expect(inSlack?.why).toBeUndefined();
    expect(currentReserveHold(et(25, 18) + HOLD_SLACK_MS)).toBeNull();
  });
});
