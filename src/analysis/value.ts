// The ONE value behind every roster decision that is not this week's lineup.
//
// Filip, 2026-09-30, after the coach cut its best bench running back to take a
// worse one off injured reserve, and I then recommended cutting the next best
// one from Monday's numbers:
//
//   "When you drop a player you drop them for the season. We are playing for
//    20 weeks, not one." "If the numbers you are checking can swing, a player
//    is the weakest one day and the strongest the next, then you're checking
//    the wrong numbers. Those may be fine numbers to set the lineup for the
//    week, but not the numbers to drop a player." "Their projected score is
//    like an average of eight all the future weeks and there's a player on
//    waivers whose average for the rest of the season is ten: swap them."
//
// Before this file, four code paths valued a player four ways: the over-cap
// drop and IR activation priced him by how much THIS WEEK's best lineup fell
// without him (every bench player: zero, ties to list order); the trade
// engine used a full-season number scaled by a news feed (a one-week Out
// player: 5% of himself); the waiver engine used rest-of-season points but
// only counted a gain when a starter changed; and "injured stash" had two
// definitions, one of which could never fire. Each incident was fixed where
// it showed and the shared rule kept running elsewhere.
//
// Now: one number, one stash rule, built here and nowhere else.
//
//   value     = rest-of-season points: the sum of this week through the
//               championship week of the projection feed's weekly tables,
//               unscaled. No news multiplier, no weekly number.
//   valueAvg  = value / weeks left. What a manager reads: "he averages 10".
//   stash     = injured now, but ranked inside the startable tier at his
//               position on the full-season projection. Never cut, never
//               traded away, never stashed-and-forgotten by an automatic move.
//   injury    = the LIVE status from the roster read, never a cached dump.
//
// The lineup guard keeps using this week's projection. That is the one place
// a weekly number belongs.

import { loadRestOfSeason, type RosProjection } from "./ros-projections.ts";
import { loadSeasonProjections } from "./projections.ts";
import type { ScoringSettings, Position } from "../sleeper/types.ts";
import type { RailPlayer } from "./rails.ts";
import { loadInjuryReports, factsFor } from "../data/injury-report.ts";

/** The fantasy season ends with the championship in week 17. */
export const LAST_WEEK = 17;

/** How many weeks a decision made in `week` still plays for. */
export function weeksLeft(week: number): number {
  return Math.max(1, LAST_WEEK - Math.max(1, Math.trunc(week)) + 1);
}

/** The startable tier per position in an 8-team league with 2 RB, 2 WR, 1 TE,
 *  2 FLEX: a player ranked inside it on full-season talent is a starter for
 *  somebody, and an injury does not change that. Generous on purpose: the cost
 *  of protecting a fringe player for a few weeks is a bench slot; the cost of
 *  cutting a real one is the season. */
export const STASH_TIER: Record<string, number> = { QB: 14, RB: 36, WR: 40, TE: 14 };

/** Statuses that mean "not playing now". Both the league's IR-eligible set and
 *  the ordinary game-day designations; a stash is about talent, not about
 *  whether Sleeper lets him sit on IR. */
export const NOT_PLAYING = new Set(["IR", "PUP", "NA", "SUS", "DNR", "COV", "OUT", "DOUBTFUL"]);

export function notPlaying(status: string | null | undefined): boolean {
  return NOT_PLAYING.has((status ?? "").trim().toUpperCase());
}

export function isStash(position: string, seasonRank: number, injuryStatus: string | null | undefined, week: number): boolean {
  if (!notPlaying(injuryStatus)) return false;
  if (week >= LAST_WEEK) return false; // nothing to come back for
  const tier = STASH_TIER[position] ?? 0;
  return seasonRank > 0 && seasonRank <= tier;
}

export interface PlayerValue {
  playerId: string;
  name: string;
  position: Position;
  team: string;
  /** Rest-of-season points, unscaled. The number every cut, add, claim and trade uses. */
  value: number;
  /** value / weeks left. */
  valueAvg: number;
  weeksLeft: number;
  /** Full-season projection: the talent signal behind the stash rule and the tie-break. */
  seasonPoints: number;
  /** Rank at his position on seasonPoints, 1 = best. 0 = unranked. */
  seasonRank: number;
  injuryStatus: string | null;
  stash: boolean;
  /** Certain, from the injury reporting (data/injury-report.ts factsFor):
   *  he will not play again this season. Never a stash; his seat is freed. */
  seasonOver: boolean;
  /** A week of his is not a projection and is left out of `value`
   *  (ros-projections.ts suspect): `value` is a floor. He is not an add on
   *  more than the floor, and is never cut or traded while it stands. */
  suspect?: string | null;
}

/** Pure: join rest-of-season rows, season rows and live statuses into values.
 *  `liveStatus` wins over whatever the projection feed carried, because the
 *  feed is a daily table and the roster read is now. */
export function buildValues(
  ros: Iterable<RosProjection>,
  season: { playerId: string; position: Position; points: number }[],
  week: number,
  liveStatus?: Map<string, string | null | undefined>,
  seasonOverIds?: Set<string>,
): Map<string, PlayerValue> {
  const wl = weeksLeft(week);
  const seasonById = new Map(season.map((s) => [s.playerId, s]));
  const rankById = new Map<string, number>();
  const byPos = new Map<string, { playerId: string; points: number }[]>();
  for (const s of season) {
    if (!byPos.has(s.position)) byPos.set(s.position, []);
    byPos.get(s.position)!.push(s);
  }
  for (const list of byPos.values()) {
    list.sort((a, b) => b.points - a.points).forEach((s, i) => rankById.set(s.playerId, i + 1));
  }
  const out = new Map<string, PlayerValue>();
  for (const r of ros) {
    const s = seasonById.get(r.playerId);
    const seasonPoints = s?.points ?? 0;
    const seasonRank = rankById.get(r.playerId) ?? 0;
    const live = liveStatus?.has(r.playerId) ? liveStatus.get(r.playerId) ?? null : r.injuryStatus;
    const value = Math.round(r.points * 10) / 10;
    out.set(r.playerId, {
      playerId: r.playerId,
      name: r.name,
      position: r.position,
      team: r.team,
      value,
      valueAvg: Math.round((value / wl) * 10) / 10,
      weeksLeft: wl,
      seasonPoints: Math.round(seasonPoints * 10) / 10,
      seasonRank,
      injuryStatus: live ?? null,
      stash: !seasonOverIds?.has(r.playerId) && isStash(r.position, seasonRank, live, week),
      seasonOver: seasonOverIds?.has(r.playerId) ?? false,
      suspect: r.suspect ?? null,
    });
  }
  return out;
}

/** The live loader. Weekly and season tables are cached on disk by their own
 *  modules (30 min and 12 h); the live statuses are the caller's roster read. */
export async function loadValues(
  season: string,
  week: number,
  scoring: ScoringSettings,
  liveStatus?: Map<string, string | null | undefined>,
  opts?: { forceRefresh?: boolean },
): Promise<Map<string, PlayerValue>> {
  const ros = await loadRestOfSeason(season, week, scoring, { forceRefresh: opts?.forceRefresh });
  const seasonList = await loadSeasonProjections(season, scoring, { forceRefresh: opts?.forceRefresh });
  // Season-over is a FACT read from the injury reporting, never a value scale.
  const injuries = await loadInjuryReports().catch(() => ({ updatedAt: "", week: 0, reports: {} }));
  const over = new Set<string>();
  for (const [id, r] of Object.entries(injuries.reports)) {
    const live = liveStatus?.has(id) ? liveStatus.get(id) : r.sleeperStatus;
    if (factsFor(r, live, week).seasonOver) over.add(id);
  }
  return buildValues(ros.values(), seasonList, week, liveStatus, over);
}

/** A rail/trade-engine player from a value. `points` is the ONE value. */
export function toRail(v: PlayerValue, extra: Partial<RailPlayer> = {}): RailPlayer {
  return {
    playerId: v.playerId,
    name: v.name,
    position: v.position,
    points: v.value,
    seasonPoints: v.seasonPoints,
    seasonRank: v.seasonRank,
    injuryStatus: v.injuryStatus ?? undefined,
    returnsBeforePlayoffs: v.stash,
    seasonOver: v.seasonOver,
    suspect: v.suspect ?? undefined,
    ...extra,
  };
}

/** Cut order: lowest rest-of-season value first, then lowest full-season
 *  talent, then name so the order is total. A tie is never list order. */
export function cutOrder<T extends { points: number; seasonPoints?: number; name: string }>(players: T[]): T[] {
  return players.slice().sort((a, b) =>
    a.points - b.points || (a.seasonPoints ?? 0) - (b.seasonPoints ?? 0) || a.name.localeCompare(b.name));
}

/** The live injury status of every player on every roster in the league,
 *  from the roster read's player_map. */
export function liveStatusFromRosters(rosters: { player_map?: Record<string, { injury_status?: string | null } | undefined> | null }[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const r of rosters) for (const [id, p] of Object.entries(r.player_map ?? {})) if (p) out.set(id, p.injury_status ?? null);
  return out;
}

/** Thresholds written in full-season points (a 5-point "noise" floor, a
 *  15-point ceiling on what a trade may hand a rival, a 40-point collusion
 *  line) shrink with the season now that every value is rest-of-season.
 *  weeksLeft / 17, floored so the last weeks are not all noise. */
export function seasonScale(week: number): number {
  return Math.max(0.25, weeksLeft(week) / LAST_WEEK);
}

/** Scale every point-denominated threshold on a config by seasonScale. */
export function scalePts<T extends object>(cfg: T, week: number, keys: (keyof T)[]): T {
  const k = seasonScale(week);
  const out = { ...cfg };
  for (const key of keys) {
    const v = out[key];
    if (typeof v === "number") (out as Record<keyof T, unknown>)[key] = Math.round(v * k * 10) / 10;
  }
  return out;
}

/** Healthy players worth holding at a single-slot position: one starter and
 *  one backup. Filip, 2026-10-28: "why are we holding 4 QBs?" The roster had
 *  Prescott, Mahomes and Bo Nix healthy (Hurts on IR). Every bench rule
 *  valued Nix at his full season worth, so he sat third from the bottom of the
 *  cut order while the receivers the team needed stayed on waivers. A third
 *  quarterback cannot start and covers nothing the second one does not. */
export const DEPTH_CAP: Record<string, number> = { QB: 2 };

/** Mark the healthy players beyond DEPTH_CAP at their position as surplus:
 *  worth zero for every cut, add and claim decision. On IR, a protected stash
 *  or a pending claim's add is never surplus and never counts toward the cap.
 *  Pure; returns a new array, same order. */
export function markSurplus<T extends RailPlayer>(roster: T[]): T[] {
  const surplus = new Set<string>();
  for (const [pos, cap] of Object.entries(DEPTH_CAP)) {
    const healthy = roster
      .filter((p) => p.position === pos && !p.onIr && !p.returnsBeforePlayoffs && !(p as { claimAdd?: boolean }).claimAdd)
      .sort((a, b) => b.points - a.points || (b.seasonPoints ?? 0) - (a.seasonPoints ?? 0) || a.name.localeCompare(b.name));
    for (const p of healthy.slice(cap)) surplus.add(p.name);
  }
  if (!surplus.size) return roster;
  return roster.map((p) => (surplus.has(p.name) ? { ...p, points: 0, seasonPoints: 0, priorPoints: 0, surplus: true } : p));
}

/** Would the newcomer be surplus on the roster as it stands after the move?
 *  `after` is that roster: ours less the drop and less a man stashed on IR,
 *  plus the newcomer (appended when absent). The rule is markSurplus's own,
 *  run on the after-roster, so there is one definition: a healthy man beyond
 *  DEPTH_CAP at his position by points, then season points, then name. A
 *  newcomer who is himself a protected stash (returnsBeforePlayoffs) or on IR
 *  is exempt there, and so here. Pure. */
export function surplusNewcomer(after: RailPlayer[], incoming: RailPlayer): boolean {
  const roster = after.some((p) => p.name === incoming.name) ? after : [...after, incoming];
  return markSurplus(roster).find((p) => p.name === incoming.name)?.surplus === true;
}
