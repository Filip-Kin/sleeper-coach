// The moves a blocked waiver run would have made, and when the final-report
// hold gives way to them.
//
// Wed 2026-12-30, week 17, the last scoring week: Mike Evans (2216) was
// Questionable on injured reserve with sixteen active and nobody to stash, so
// the forced cut of Caleb Douglas was held to Fri 1 Jan 18:00 ET
// (reserve-hold.ts) and every add was blocked for days: Sleeper refuses adds
// on an illegal roster. The same minute the planner's best free add was
// "Antonio Williams / drop Caleb Douglas": he went either way, and the hold
// protected nobody. The hold is right only while the man it protects is worth
// more than what it blocks. The blocked run records what it could have
// written; the reconciler reads it (reserve-reconcile.ts).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { STATE_DIR } from "../paths.ts";
import { partsInZone } from "../schedule.ts";
import { LAST_WEEK } from "../analysis/value.ts";
import { confirmArgs } from "./stash-add.ts";

// #region the record
const HELD_PATH = `${STATE_DIR}/held-moves.json`;

/** A free add or free-add stream the blocked run could have written. */
export interface HeldMove {
  kind: "add" | "stream";
  add: string;
  addId: string;
  drop: string | null;
  dropId: string | null;
  /** What it adds to this week's lineup. */
  weekGain: number;
  /** The newcomer's team kickoff this week (ms), or null when not known. */
  kickoff: number | null;
  forWeek: number;
}

export interface HeldMoves {
  /** When the run that planned `moves` ran. */
  at: number;
  season: string;
  week: number;
  /** The men stale on IR who held that run. */
  stale: string[];
  /** What the held runs could have written: "add", "claim", "stash-add". */
  kinds: string[];
  moves: HeldMove[];
}

/** Kinds accumulate over the held runs of a week. `moves` and `at` are the
 *  latest run's, except that a run which could not write free adds in full
 *  (claims only, stash adds only) leaves an adds run's moves and time as they
 *  are: it says nothing about them, and must not pass for a second look. */
export function saveHeldMoves(run: HeldMoves, path = HELD_PATH): void {
  const prev = loadHeldMoves(path);
  const same = prev && prev.season === run.season && prev.week === run.week && prev.stale.some((id) => run.stale.includes(id)) ? prev : null;
  const kinds = [...new Set([...(same?.kinds ?? []), ...run.kinds])];
  const keepPlan = !!same && same.kinds.includes("add") && !run.kinds.includes("add");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...(keepPlan ? same : run), kinds }));
}

const isMove = (m: unknown): boolean => {
  const x = m as Partial<HeldMove> | null;
  return !!x && (x.kind === "add" || x.kind === "stream") && typeof x.add === "string" && typeof x.addId === "string"
    && (x.drop === null || typeof x.drop === "string") && (x.dropId === null || typeof x.dropId === "string")
    && Number.isFinite(x.weekGain) && (x.kickoff === null || Number.isFinite(x.kickoff)) && Number.isFinite(x.forWeek);
};
const isStrings = (a: unknown): boolean => Array.isArray(a) && a.every((s) => typeof s === "string");

/** Null when there is no record or it cannot be read: the hold stands. */
export function loadHeldMoves(path = HELD_PATH): HeldMoves | null {
  try {
    if (!existsSync(path)) return null;
    const r = JSON.parse(readFileSync(path, "utf8")) as Partial<HeldMoves> | null;
    if (!r || !Number.isFinite(r.at) || typeof r.season !== "string" || !Number.isFinite(r.week)
      || !isStrings(r.stale) || !isStrings(r.kinds) || !Array.isArray(r.moves) || !r.moves.every(isMove)) return null;
    return r as HeldMoves;
  } catch (e) {
    console.error("[held-moves] record unreadable:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

export function clearHeldMoves(path = HELD_PATH): void {
  rmSync(path, { force: true });
}

/** What a held waiver run records: the best free add (adds are written best
 *  first, so only that one could have gone out) and the stream when it is a
 *  free add. A claim or a stream on waivers is not blocked by the clock the
 *  same way and never ends a hold. A move with an id that cannot be resolved
 *  is left out. Pure. */
export function buildHeldMoves(a: {
  at: number; season: string; week: number; stale: string[];
  doAdds: boolean; stashOnly: boolean; doClaims: boolean;
  add: { add: string; drop: string | null; weekGainPts: number } | undefined;
  stream: { add: string; drop: string | null; forWeek: number; onWaivers: boolean; points: number } | null;
  currentStarters: readonly string[];
  /** This week's points by name. */
  weekPoints: ReadonlyMap<string, number>;
  idOf: (name: string) => string | undefined;
  teamOf: (id: string) => string | undefined;
  games: readonly { away: string; home: string; startTime: number }[];
}): HeldMoves {
  const kinds = [a.doAdds ? (a.stashOnly ? "stash-add" : "add") : null, a.doClaims ? "claim" : null].filter((k): k is string => k !== null);
  const moves: HeldMove[] = [];
  const push = (kind: HeldMove["kind"], add: string, drop: string | null, weekGain: number, forWeek: number): void => {
    const addId = a.idOf(add);
    const dropId = drop === null ? null : a.idOf(drop);
    if (!addId || dropId === undefined) return;
    const team = a.teamOf(addId);
    const game = team ? a.games.find((g) => (g.away === team || g.home === team) && g.startTime > 0) : undefined;
    moves.push({ kind, add, addId, drop, dropId, weekGain: Math.round(weekGain * 100) / 100, kickoff: game?.startTime ?? null, forWeek });
  };
  if (a.doAdds && a.add) push("add", a.add.add, a.add.drop, a.add.weekGainPts, a.week);
  const s = a.stream;
  if (s && !s.onWaivers && a.doAdds && !a.stashOnly) {
    const lost = s.drop !== null && a.currentStarters.includes(s.drop) ? a.weekPoints.get(s.drop) ?? 0 : 0;
    push("stream", s.add, s.drop, s.forWeek === a.week ? s.points - lost : 0, s.forWeek);
  }
  return { at: a.at, season: a.season, week: a.week, stale: a.stale, kinds, moves };
}
// #endregion

// #region when the hold yields
/** The oldest plan that may confirm a yielded cut at the write. */
export const FRESH_MS = 15 * 60_000;
/** A week-gain add needs its own two looks, 30 minutes apart, after the cut:
 *  its kickoff and the pass's closing hour must be further off than this. */
export const ADD_LEAD_MS = 45 * 60_000;

/** The free-agent pass's hours, 09:00 to 21:00 ET (schedule.ts free-agent job). */
const inPassHours = (at: number): boolean => { const { hh } = partsInZone(at); return hh >= 9 && hh < 21; };

export type LineupRole = "role" | "none" | "unknown";

/** Has the man a part in this week's lineup: a current starter, or the first
 *  cover at his position (the best of its active non-starters by this week's
 *  points, above zero; the man coming off IR does not count). Unread starters
 *  or week, or a table with no points for anybody, is "unknown". Pure. */
export function lineupRole(a: {
  cutId: string;
  /** The matchup leg's starters; null or empty = not read. */
  starters: readonly string[] | null;
  active: readonly { playerId: string; position: string | null; team: string | null; injuryStatus: string | null }[];
  returningId: string;
  known: boolean;
  points: (p: { playerId: string; injuryStatus: string | null }, team: string | null) => number;
}): LineupRole {
  if (a.starters?.includes(a.cutId)) return "role";
  if (!a.known || !a.starters?.length) return "unknown";
  const pts = (p: (typeof a.active)[number]): number => a.points({ playerId: p.playerId, injuryStatus: p.injuryStatus }, p.team);
  const me = a.active.find((p) => p.playerId === a.cutId);
  if (!me?.position || !a.active.some((p) => pts(p) > 0)) return "unknown";
  const mine = pts(me);
  if (!(mine > 0)) return "none";
  const better = a.active.some((p) => p.playerId !== a.cutId && p.playerId !== a.returningId && p.position === me.position && !a.starters!.includes(p.playerId) && pts(p) > mine);
  return better ? "none" : "role";
}

/** Why the final-report hold gives way now, or null: it stands. */
export function holdYield(a: {
  record: HeldMoves | null;
  season: string;
  week: number;
  /** The man stale on IR. */
  staleId: string;
  /** The cut the hold names. */
  drop: { playerId: string; name: string; cost: number };
  now: number;
  holdUntil: number;
  role: LineupRole;
  /** A second look: only a record written after this counts. */
  after: number | null;
}): string | null {
  const r = a.record;
  if (a.drop.playerId === a.staleId) return null;
  if (!r || r.season !== a.season || r.week !== a.week || !r.stale.includes(a.staleId)) return null;
  if (a.after !== null && !(r.at > a.after)) return null;
  const same = r.moves.find((m) => m.dropId === a.drop.playerId);
  if (same) {
    return `the ${same.kind === "stream" ? "stream" : "free add"} of ${same.add} it blocks drops ${a.drop.name} too, so he goes either way and the cut does not wait`;
  }
  // Week gain counts only while the add can still follow the cut.
  if (a.role !== "none" || !inPassHours(a.now) || !inPassHours(a.now + ADD_LEAD_MS)) return null;
  // The last scoring week has no later: only this week's lineup counts.
  const later = a.week >= LAST_WEEK ? 0 : a.drop.cost;
  const gain = r.moves.find((m) => m.forWeek === a.week && m.weekGain > 0 && m.weekGain > later && m.kickoff !== null && m.kickoff > a.now + ADD_LEAD_MS && m.kickoff < a.holdUntil);
  if (!gain) return null;
  return `it blocks ${gain.add}, worth +${gain.weekGain} this week with his game before the hold ends, and ${a.drop.name} has no lineup role this week and less than that to lose later, so the cut does not wait`;
}
// #endregion

// #region the run after the block lifts
/** The flags after `--live` for the one run that files what was held. Free
 *  adds only from a plan of the same ET day and in the free-agent pass's
 *  hours: the day's own pass, filed late. Otherwise the next daily pass
 *  covers them. Null: nothing to run. */
export function refileArgs(record: HeldMoves, now: number): string[] | null {
  const day = (at: number): string => { const p = partsInZone(at); return `${p.y}-${p.m}-${p.d}`; };
  const adds = day(record.at) === day(now) && inPassHours(now);
  const kinds = record.kinds.filter((k) => k === "claim" || adds);
  return kinds.length ? confirmArgs(new Set(kinds)) : null;
}

/** Once nobody is stale on IR, run the held moves once. The record is cleared
 *  first: a run that fails is not repeated, the daily passes cover it. */
export async function refileHeld(a: {
  season: string; week: number; now: number;
  live: boolean; frozen: boolean; draft: boolean;
  /** Whether anybody is still stale on IR on the live roster. */
  staleIr: () => Promise<boolean>;
  run: (args: string[]) => Promise<number>;
  path?: string;
}): Promise<{ args: string[]; code: number } | null> {
  const record = loadHeldMoves(a.path);
  if (!record || !a.live || a.frozen || a.draft) return null;
  if (await a.staleIr()) return null;
  clearHeldMoves(a.path);
  if (record.season !== a.season || record.week !== a.week) return null;
  const args = refileArgs(record, a.now);
  if (!args) return null;
  return { args, code: await a.run(args) };
}
// #endregion
