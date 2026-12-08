// Replay of Mon 2026-12-07 15:16 ET, the free-agent run that planned "add Zach
// Charbonnet, stash Jayden Daniels" and was refused: Sleeper will not move a
// man TO injured reserve once his own team's game this week has kicked off
// (WAS at TEN, Sun 12-06 13:00; Daniels played and was hurt), though no game
// was in progress (Sunday's slate complete, DAL at SEA Mon 20:15). The run
// stopped with no other path and the free add was lost.
//
// The league is the live capture of Tue 12-08 09:29 (incidents/league-2026-12-08.json,
// week 14) with the 12-07 state rebuilt from it: Daniels back on the active
// roster and Out (16 active, nothing on IR), Charbonnet a free agent (the
// capture has him as our pending claim), the week 13 slate
// (schedule-2026-week13.json, statuses as of the capture) and now =
// 2026-12-07T20:16:00Z. Values are coach.db value_history for 12-07 (today's)
// and 12-06 (the prior day): Charbonnet 67.8 and 67.9, Etienne 56.2 and 55.8,
// Daniels 92.8 and 95.1. The season projection, rank and pool are the
// capture's (the twelve best unrostered at each position on 12-08). Health
// read for Charbonnet: clear (full practice 12-05). No week table: no
// rentals, no week wait. The defect expects no stash through Daniels and
// Charbonnet for Etienne by drop; the second case moves the clock to before
// Sunday's kickoff, where the stash path is as it was.
import { describe, expect, test } from "bun:test";
import { planWaivers, bestClaim, DEFAULT_WAIVERS, stashCandidates, type AvailablePlayer, type RosterState } from "./waivers.ts";
import { openFixture } from "./incidents/fixture.ts";
import raw from "./incidents/league-2026-12-08.json";
import slate from "./incidents/schedule-2026-week13.json";
import { weeksLeft, markSurplus } from "./value.ts";
import { kickoffLockedNames } from "../sleeper/rules.ts";
import type { RailPlayer } from "./rails.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";

const { LEAGUE, idOf, tradePlayer, ourRoster, availableAt } = openFixture(raw);
const GAMES = (slate as { games: ScheduleGame[] }).games;
const SLOTS = LEAGUE.rosterPositions.filter((s) => s !== "BN" && s !== "IR");
const mine = ourRoster();
const WEEK = 13;
const NOW = Date.UTC(2026, 11, 7, 20, 16); // Mon 12-07 15:16 ET
const BEFORE_SUNDAY = Date.UTC(2026, 11, 6, 16, 0); // Sun 12-06 11:00 ET, two hours before WAS at TEN
const irEligible = (s?: string | null): boolean => ["IR", "PUP", "OUT", "SUS", "COV"].includes((s ?? "").trim().toUpperCase());
const weeks = weeksLeft(WEEK);

/** [12-07, 12-06] rest-of-season value from coach.db value_history. */
const VALUES: Record<string, [number, number]> = {
  "Jayden Daniels": [92.8, 95.1],
  "Patrick Mahomes": [100.7, 100.7],
  "Jonah Coleman": [75.6, 75.8],
  "Christian McCaffrey": [102.2, 101.9],
  "Travis Etienne Jr.": [56.2, 55.8],
  "Kenneth Walker III": [105.4, 105.2],
  "Chase Brown": [60, 59.8],
  "Ladd McConkey": [59.1, 58.1],
  "Caleb Douglas": [52.7, 52.8],
  "Mike Evans": [80.5, 80.4],
  "Stefon Diggs": [63.2, 63.4],
  "DeVonta Smith": [72.6, 72.3],
  "Nico Collins": [76.1, 76.2],
  "Sam LaPorta": [63.2, 63.7],
  "Evan McPherson": [42.2, 42.2],
  "Pittsburgh Steelers": [33.3, 33.4],
  "Zach Charbonnet": [67.8, 67.9],
  "Fernando Mendoza": [69.2, 69],
  "Geno Smith": [66.8, 66.7],
  "Bo Nix": [84.1, 84.1],
  "Cam Ward": [80.5, 80.3],
  "Sam Darnold": [81, 81.4],
  "J.J. McCarthy": [76.6, 76.6],
  "Justin Herbert": [74.3, 74.3],
  "Baker Mayfield": [76.4, 76.5],
  "Anthony Richardson Sr.": [59.5, 59.5],
  "Shedeur Sanders": [71.3, 72.3],
  "Dak Prescott": [72.9, 72.7],
  "Tommy DeVito": [67.1, 66.7],
  "RJ Harvey": [47, 47.1],
  "Samaje Perine": [44.7, 44.2],
  "Rico Dowdle": [44.1, 44.1],
  "Jacory Croskey-Merritt": [45.7, 44.7],
  "Dylan Sampson": [40.9, 41.1],
  "Audric Estime": [21.2, 21],
  "Justice Hill": [29.9, 29.9],
  "Tyrone Tracy Jr.": [30, 29.9],
  "Jeremiyah Love": [24.7, 24.7],
  "Keaton Mitchell": [28.1, 27.2],
  "Mike Washington Jr.": [23, 22.9],
  "Jaylen Waddle": [57.6, 57.6],
  "Omar Cooper Jr.": [41.1, 41.1],
  "Jordan Addison": [48.4, 48.4],
  "Khalil Shakir": [49.2, 48.1],
  "Tre Tucker": [38.8, 38.7],
  "DK Metcalf": [45.2, 45.3],
  "Jakobi Meyers": [47.5, 47.6],
  "Jordyn Tyson": [46.1, 51.7],
  "Josh Downs": [44.1, 44.2],
  "Pat Bryant": [42.1, 42],
  "Devaughn Vele": [43.3, 42.1],
  "Elic Ayomanor": [41.2, 41.2],
  "Chig Okonkwo": [47.4, 47.6],
  "Darren Waller": [40.6, 40.6],
  "Mark Andrews": [33.2, 33.1],
  "Dalton Schultz": [40.6, 40.7],
  "Mike Gesicki": [39.9, 40.4],
  "Hunter Henry": [39.9, 39.8],
  "Pat Freiermuth": [37.9, 38],
  "Gunnar Helm": [37.4, 37.4],
  "Juwan Johnson": [37.9, 42.4],
  "AJ Barner": [36.8, 36.8],
  "Colby Parkinson": [32.1, 32.2],
  "Greg Dulcich": [32.1, 32.1]
};
const withDays = <T extends RailPlayer>(p: T): T => {
  const v = VALUES[p.name];
  if (!v) throw new Error(`no value history for ${p.name}`);
  return { ...p, points: v[0], priorPoints: v[1] };
};
const roster = (): RailPlayer[] => markSurplus(mine.players.map((id) => withDays(tradePlayer(id, { onIr: false }))));
const stateFor = (over: Partial<RosterState> = {}): RosterState => ({
  roster: roster(), reserve: [], openBenchSlots: 0, openIrSlots: 2, startingSlots: SLOTS, irEligible,
  currentStarters: mine.starters.map((id) => LEAGUE.players[id]!.name), weeksLeft: weeks, priorityFree: false,
  prior: { day: "2026-12-06", weeksLeft: weeks }, healthRead: true, ...over,
});
const cand = (name: string, extra: Partial<AvailablePlayer> = {}): AvailablePlayer => ({ ...withDays(tradePlayer(idOf(name))), onWaivers: false, ...extra });
const pool = (): AvailablePlayer[] => [
  cand("Zach Charbonnet", { health: { state: "clear", why: "full practice 12-05" } }),
  ...["QB", "RB", "WR", "TE"].flatMap((pos) => availableAt(pos)).map((p) => cand(p.name)),
];
const daniels = (): RailPlayer => roster().find((p) => p.name === "Jayden Daniels")!;
const lockedAt = (now: number): Set<string> => kickoffLockedNames(roster().map((p) => ({ name: p.name, team: LEAGUE.players[p.playerId!]!.team })), GAMES, now);
const free = (moves: ReturnType<typeof planWaivers>) => moves.filter((m) => m.kind === "free-add");
const forCharbonnet = (moves: ReturnType<typeof planWaivers>) => free(moves).find((m) => m.add === "Zach Charbonnet")!;
const brief = (m: { add: string; drop: string | null; dropPath: string; irStash: string | null; kind: string }): string[] => [m.kind, m.add, m.drop ?? "-", m.dropPath, m.irStash ?? "-"];

describe("a man whose game has kicked off is not a stash (2026-12-07)", () => {
  test("the state is the 12-07 one: Daniels active and Out, 16 active, Charbonnet free with a clear read", () => {
    expect(mine.players.length).toBe(16);
    expect(mine.players).toContain(idOf("Jayden Daniels"));
    expect(daniels().injuryStatus).toBe("Out");
    expect(roster().find((p) => p.name === "Zach Charbonnet")).toBeUndefined();
    expect(pool().find((p) => p.name === "Zach Charbonnet")).toMatchObject({ points: 67.8, priorPoints: 67.9, onWaivers: false });
    expect(roster().find((p) => p.name === "Travis Etienne Jr.")).toMatchObject({ points: 56.2, priorPoints: 55.8 });
  });

  test("1. the lock rule reads WAS as kicked off at 15:16 Monday, and nobody else of ours", () => {
    expect([...lockedAt(NOW)]).toContain("Jayden Daniels");
    // Monday's game (DAL at SEA 20:15) has not kicked off; no other man of ours is on a team that played Sunday and is IR-eligible.
    expect(lockedAt(NOW).has("Zach Charbonnet")).toBe(false);
  });

  test("2. as deployed (no lock known) the move for Charbonnet is the stash of Daniels, no drop (the one Sleeper refused)", () => {
    const moves = planWaivers(pool(), stateFor(), DEFAULT_WAIVERS);
    expect(brief(forCharbonnet(moves))).toEqual(["free-add", "Zach Charbonnet", "-", "ir-stash", "Jayden Daniels"]);
    // Every free add of the unlocked plan rides the one IR seat Daniels would free.
    expect(free(moves).every((m) => m.dropPath === "ir-stash" && m.irStash === "Jayden Daniels")).toBe(true);
  });

  test("3. with Daniels locked at 15:16 Monday there is no ir-stash path through him; the move is Charbonnet for Etienne by drop", () => {
    const st = stateFor({ stashLocked: lockedAt(NOW) });
    const moves = planWaivers(pool(), st, DEFAULT_WAIVERS);
    expect(moves.some((m) => m.irStash === "Jayden Daniels" || m.dropPath === "ir-stash")).toBe(false);
    expect(moves.map(brief)).toEqual([["free-add", "Zach Charbonnet", "Travis Etienne Jr.", "drop", "-"]]);
    expect(stashCandidates({ ...st, stashLocked: lockedAt(NOW) }, DEFAULT_WAIVERS).map((p) => p.name)).not.toContain("Jayden Daniels");
    expect(bestClaim(moves)?.irStash ?? null).toBeNull();
  });

  test("4. the same roster before Sunday's kickoff: the ir-stash path through Daniels, as today", () => {
    const locked = lockedAt(BEFORE_SUNDAY);
    expect(locked.has("Jayden Daniels")).toBe(false);
    expect(brief(forCharbonnet(planWaivers(pool(), stateFor({ stashLocked: locked }), DEFAULT_WAIVERS)))).toEqual(["free-add", "Zach Charbonnet", "-", "ir-stash", "Jayden Daniels"]);
  });

  test("5. the lock lifts with the week: Tuesday's schedule (week 14, nothing kicked off) locks nobody", () => {
    const week14 = [{ away: "DAL", home: "DET", startTime: Date.UTC(2026, 11, 10, 1, 15), status: "pre_game" }];
    const tue = kickoffLockedNames(roster().map((p) => ({ name: p.name, team: LEAGUE.players[p.playerId!]!.team })), week14, Date.UTC(2026, 11, 8, 14, 22));
    expect(tue.size).toBe(0);
  });
});
