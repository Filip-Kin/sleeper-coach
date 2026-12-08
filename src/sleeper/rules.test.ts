import { describe, expect, test } from "bun:test";
import { irEligibleSet, irEligible, staleReserve, rosterLegal, tradeInFlight, tradeDead, legsToScan, pastTradeDeadline, claimAllowed, reserveWritable, gamesInProgress, lockedAtKickoff, playerOnWaivers, gameOff, reserveLockedAtKickoff, kickoffLockedNames, slateIdleByClock, MAX_GAME_MS } from "./rules.ts";
import { buildRosterView } from "../analysis/roster-view.ts";
import type { Roster, League } from "./types.ts";

// Fixtures are the REAL league settings read on 2026-09-23.
const S = { reserve_slots: 2, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_cov: 1, reserve_allow_doubtful: 0, reserve_allow_na: 0, reserve_allow_dnr: 0, trade_deadline: 11, waiver_type: 0 } as unknown as League["settings"];
const mini = (id: string, last: string, injury: string | null) => ({ player_id: id, first_name: "P", last_name: last, position: "WR", fantasy_positions: ["WR"], team: "HOU", status: "Active", injury_status: injury, news_updated: null });
function roster(n: number, reserve: string[], injuries: Record<string, string> = {}): Roster {
  const ids = Array.from({ length: n }, (_, i) => `p${i}`);
  return { roster_id: 3, owner_id: "u", players: ids, starters: ids.slice(0, 10), reserve: reserve.length ? reserve : null, keepers: null,
    settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 }, player_map: Object.fromEntries(ids.map((id) => [id, mini(id, id, injuries[id] ?? null)])) };
}

describe("IR eligibility comes from the league flags", () => {
  test("this league: IR, PUP, OUT, SUS, COV and nothing else", () => {
    expect([...irEligibleSet(S)].sort()).toEqual(["COV", "IR", "OUT", "PUP", "SUS"]);
  });
  test("Questionable and Doubtful are not eligible here", () => {
    expect(irEligible("Questionable", S)).toBe(false);
    expect(irEligible("Doubtful", S)).toBe(false);
    expect(irEligible("Out", S)).toBe(true);
    expect(irEligible(null, S)).toBe(false);
  });
  test("a league that allows Doubtful gets it", () => {
    expect(irEligible("Doubtful", { ...S, reserve_allow_doubtful: 1 })).toBe(true);
  });
});

describe("the Collins state: a healed player on IR invalidates the roster", () => {
  test("staleReserve names him", () => {
    const v = buildRosterView(roster(16, ["p15"], { p15: "Questionable" }));
    expect(staleReserve(v, S).map((e) => e.playerId)).toEqual(["p15"]);
  });
  test("a still-Out stash is fine", () => {
    const v = buildRosterView(roster(16, ["p15"], { p15: "Out" }));
    expect(staleReserve(v, S)).toEqual([]);
  });
  test("rosterLegal reports it and the cap together", () => {
    const l = rosterLegal(buildRosterView(roster(17, ["p16"], { p16: "Questionable" })), 16, S);
    expect(l.ok).toBe(false);
    expect(l.overBy).toBe(0);
    expect(l.staleIr).toEqual(["P p16"]);
  });
  test("17 with one valid IR is legal", () => {
    expect(rosterLegal(buildRosterView(roster(17, ["p16"], { p16: "Out" })), 16, S).ok).toBe(true);
  });
});

describe("transactions", () => {
  test("proposer alone is not in flight; all parties is", () => {
    expect(tradeInFlight({ roster_ids: [1, 3], consenter_ids: [3] })).toBe(false);
    expect(tradeInFlight({ roster_ids: [1, 3], consenter_ids: [1, 3] })).toBe(true);
  });
  test("tradeDead on status or on our own expiry", () => {
    const now = 1_800_000_000_000;
    expect(tradeDead({ status: "rejected" }, now)).toBe(true);
    expect(tradeDead({ status: "proposed", settings: { expires_at: now / 1000 - 1 } }, now)).toBe(true);
    expect(tradeDead({ status: "proposed", settings: { expires_at: now / 1000 + 3600 } }, now)).toBe(false);
  });
  test("legsToScan looks one back, never below 1", () => {
    expect(legsToScan(3)).toEqual([3, 2]);
    expect(legsToScan(1)).toEqual([1]);
  });
  test("deadline and claim type", () => {
    expect(pastTradeDeadline(11, S)).toBe(false);
    expect(pastTradeDeadline(12, S)).toBe(true);
    expect(claimAllowed(S)).toBe(true);
    expect(claimAllowed({ ...S, waiver_type: 2 })).toBe(false);
  });
});

describe("game-time rules", () => {
  test("reserve is writable only with no game in progress", () => {
    expect(reserveWritable([{ status: "pre_game" }, { status: "complete" }])).toBe(true);
    expect(reserveWritable([{ status: "in_progress" }])).toBe(false);
  });
  test("the lock is the games being played, not the week's (2026-11-25): one game over and the rest not started is writable", () => {
    const wedNight = [{ id: "GB@LAR", status: "in_game" }, { id: "CHI@DET", status: "pre_game" }, { id: "KC@BUF", status: "pre_game" }];
    expect(gamesInProgress(wedNight).map((g) => g.id)).toEqual(["GB@LAR"]);
    const afterIt = [{ id: "GB@LAR", status: "complete" }, { id: "CHI@DET", status: "pre_game" }, { id: "KC@BUF", status: "pre_game" }];
    expect(gamesInProgress(afterIt)).toEqual([]);
    expect(reserveWritable(afterIt)).toBe(true);
    expect(gamesInProgress([{ status: "canceled" }, { status: "postponed" }])).toEqual([]);
  });
  test("a status the feed never showed before is a game in progress for six hours past its kickoff, then no lock", () => {
    const H = 3_600_000;
    const odd = [{ status: "final_ot", startTime: 100 * H }];
    expect(gamesInProgress(odd, 103 * H).length).toBe(1);
    expect(gamesInProgress(odd, 106 * H)).toEqual([]);
    expect(gamesInProgress(odd).length).toBe(1);
    expect(gamesInProgress([{ status: "in_game" }], 106 * H).length).toBe(1);
  });
  test("a canceled row is not a game: it never locks the reserve", () => {
    // Week 6 of 2026 as the feed had it on 2026-10-06: SEA@DAL canceled, the
    // rest pre_game. Before gameOff the reserve read locked from Tuesday.
    expect(gameOff("canceled")).toBe(true);
    expect(gameOff("Cancelled")).toBe(true);
    expect(gameOff("postponed")).toBe(true);
    expect(gameOff("pre_game")).toBe(false);
    expect(gameOff("in_game")).toBe(false);
    expect(gameOff(null)).toBe(false);
    expect(reserveWritable([{ status: "canceled" }, { status: "pre_game" }, { status: "complete" }])).toBe(true);
    expect(reserveWritable([{ status: "canceled" }, { status: "in_game" }])).toBe(false);
  });
  test("locked at own kickoff, unknown team unlocked", () => {
    const k = new Map([["SF", 100]]);
    expect(lockedAtKickoff("SF", k, 150)).toBe(true);
    expect(lockedAtKickoff("SF", k, 50)).toBe(false);
    expect(lockedAtKickoff("ZZZ", k, 150)).toBe(false);
  });
  test("waivers: dropped this week, or own team kicked off since the last run", () => {
    const day = 86_400_000; const run = 1_000 * day; const now = run + 3 * day;
    expect(playerOnWaivers({ droppedAt: now - day, now, lastWaiverRunAt: run, clearDays: 2 })).toBe(true);
    expect(playerOnWaivers({ droppedAt: now - 3 * day, now, lastWaiverRunAt: run, clearDays: 2 })).toBe(false);
    // Dobbins on 2026-09-20: his team had not kicked off yet, so the free add went through.
    expect(playerOnWaivers({ teamKickoff: now + 3_600_000, now, lastWaiverRunAt: run, clearDays: 2 })).toBe(false);
    expect(playerOnWaivers({ teamKickoff: now - 3_600_000, now, lastWaiverRunAt: run, clearDays: 2 })).toBe(true);
    // Kicked off before the last run: that week is processed, he is a free agent again.
    expect(playerOnWaivers({ teamKickoff: run - day, now, lastWaiverRunAt: run, clearDays: 2 })).toBe(false);
  });
});

// Mon 2026-12-07 15:16 ET: Sleeper refused Daniels's move TO IR with no game in
// progress; WAS at TEN had kicked off Sunday 13:00 ET. The rule is the man's
// own team's kickoff this week, and only for the direction TO reserve.
describe("a man whose team's game this week has kicked off cannot go to IR (2026-12-07)", () => {
  const SUN = Date.UTC(2026, 11, 6, 18, 0); // Sun 12-06 13:00 ET
  const MON = Date.UTC(2026, 11, 8, 1, 15); // Mon 20:15 ET
  const games = [
    { away: "WAS", home: "TEN", startTime: SUN, status: "complete" },
    { away: "DAL", home: "SEA", startTime: MON, status: "pre_game" },
  ];
  const monAfternoon = Date.UTC(2026, 11, 7, 20, 16);
  test("after his team's kickoff, home or away, nothing in progress", () => {
    expect(reserveWritable(games)).toBe(true); // the slate lock says writable
    expect(reserveLockedAtKickoff("WAS", games, monAfternoon)).toBe(true);
    expect(reserveLockedAtKickoff("TEN", games, monAfternoon)).toBe(true);
  });
  test("before his team's kickoff, and a team whose game is later", () => {
    expect(reserveLockedAtKickoff("WAS", games, SUN - 1)).toBe(false);
    expect(reserveLockedAtKickoff("WAS", games, SUN)).toBe(true);
    expect(reserveLockedAtKickoff("SEA", games, monAfternoon)).toBe(false);
    expect(reserveLockedAtKickoff("DAL", games, MON)).toBe(true);
  });
  test("a canceled or postponed row is no game", () => {
    expect(reserveLockedAtKickoff("WAS", [{ away: "WAS", home: "TEN", startTime: SUN, status: "canceled" }], monAfternoon)).toBe(false);
    expect(reserveLockedAtKickoff("WAS", [{ away: "WAS", home: "TEN", startTime: SUN, status: "postponed" }], monAfternoon)).toBe(false);
  });
  test("a team on bye (no game this week) is not locked: Walker was stashed Fri 11-20 on a SEA bye", () => {
    expect(reserveLockedAtKickoff("SEA", games.filter((g) => g.home !== "SEA" && g.away !== "SEA"), monAfternoon)).toBe(false);
  });
  test("no team, or a row with no kickoff: not locked", () => {
    expect(reserveLockedAtKickoff(null, games, monAfternoon)).toBe(false);
    expect(reserveLockedAtKickoff(undefined, games, monAfternoon)).toBe(false);
    expect(reserveLockedAtKickoff("WAS", [{ away: "WAS", home: "TEN", startTime: 0 }], monAfternoon)).toBe(false);
  });
  test("the lock lifts with the week: next week's slate has nothing kicked off", () => {
    expect(reserveLockedAtKickoff("WAS", [{ away: "WAS", home: "NYG", startTime: Date.UTC(2026, 11, 14, 18, 0), status: "pre_game" }], Date.UTC(2026, 11, 8, 14, 22))).toBe(false);
  });
  test("kickoffLockedNames: the men whose team has kicked off; with no schedule nobody", () => {
    const men = [{ name: "Jayden Daniels", team: "WAS" }, { name: "Zach Charbonnet", team: "SEA" }, { name: "Free Man" }];
    expect([...kickoffLockedNames(men, games, monAfternoon)]).toEqual(["Jayden Daniels"]);
    expect(kickoffLockedNames(men, null, monAfternoon).size).toBe(0);
  });
});

describe("the slate is idle by the clock as well as by status", () => {
  const NOW = Date.UTC(2026, 11, 7, 20, 16);
  const MIN = 60_000;
  test("a game that kicked off 5 minutes ago with the feed still saying pre_game is not idle", () => {
    expect(slateIdleByClock([{ startTime: NOW - 5 * MIN, status: "pre_game" }], NOW)).toBe(false);
  });
  test("a game about to kick off (within 10 minutes) is not idle; one an hour away is", () => {
    expect(slateIdleByClock([{ startTime: NOW + 9 * MIN, status: "pre_game" }], NOW)).toBe(false);
    expect(slateIdleByClock([{ startTime: NOW + 60 * MIN, status: "pre_game" }], NOW)).toBe(true);
  });
  test("Sunday night's game 19 hours ago is idle", () => {
    expect(slateIdleByClock([{ startTime: NOW - 19 * 3_600_000, status: "complete" }, { startTime: NOW + 4 * 3_600_000, status: "pre_game" }], NOW)).toBe(true);
    expect(slateIdleByClock([{ startTime: NOW - MAX_GAME_MS + MIN, status: "complete" }], NOW)).toBe(false);
  });
  test("an empty list is not idle", () => {
    expect(slateIdleByClock([], NOW)).toBe(false);
  });
  test("a canceled row inside the window does not count", () => {
    expect(slateIdleByClock([{ startTime: NOW - 5 * MIN, status: "canceled" }, { startTime: NOW - 19 * 3_600_000, status: "complete" }], NOW)).toBe(true);
  });
});
