// Reacting to a man of ours becoming IR-eligible. The stash + add has to land
// before his kickoff and the free-agent pass runs once a day, so this covers
// only the gap that pass cannot: today's pass has run and he kicks off before
// tomorrow's could finish its two looks. It starts a stash-adds run
// (act/stash-add.ts) when the status is first seen and looks again, sooner as
// the kickoff nears. The second look before the write is the daemon's confirm
// loop, not a timer here. Memory only: a restart costs one extra look.

import { irEligible, irSlots, reserveLockedAtKickoff, gameOff } from "../sleeper/rules.ts";
import type { League } from "../sleeper/types.ts";
import type { ScheduleGame } from "../sleeper/graphql.ts";
import type { RosterEntry } from "../analysis/roster-view.ts";
import { lastOccurrence, partsInZone, zonedInstant, type Job } from "../schedule.ts";

export const STASH_RELOOK_MAX_MS = 3 * 3_600_000;
export const STASH_RELOOK_MIN_MS = 20 * 60_000;
export const STASH_RETRY_MS = 20 * 60_000;
/** From the next pass's occurrence to the earliest it could finish two looks. */
const PASS_TWO_LOOKS_MS = 30 * 60_000;

// #region what the daily pass covers
export interface PassFacts {
  /** The latest daily occurrence has been handled (run-ledger.ts). */
  ran: boolean;
  /** The occurrence after it. */
  nextPass: number;
}

/** `lastRun` is scheduled_runs.last_run: the occurrence, in ms. */
export function passFacts(job: Job, now: number, lastRun: number): PassFacts {
  const occ = lastOccurrence(job, now);
  if (occ === null) return { ran: false, nextPass: 0 };
  const p = partsInZone(occ);
  return { ran: lastRun >= occ, nextPass: zonedInstant(p.y, p.m, p.d + 1, job.hour, job.minute) };
}
// #endregion

/** How long after a run the same men are looked at again. */
export function relookGap(kickoff: number, now: number): number {
  return Math.min(STASH_RELOOK_MAX_MS, Math.max(STASH_RELOOK_MIN_MS, (kickoff - now) / 3));
}

export interface StashMan {
  playerId: string;
  name: string;
  status: string;
  /** His game this week. */
  kickoff: number;
}

export interface StashReactMemory {
  /** `playerId:status` pairs a run that exited 0 has looked at. */
  looked: Set<string>;
  /** When the last run for a pair failed. */
  failedAt: Map<string, number>;
  lastRun: number;
}
export function newStashReactMemory(): StashReactMemory {
  return { looked: new Set(), failedAt: new Map(), lastRun: 0 };
}

export interface StashReactArgs {
  memory: StashReactMemory;
  /** Our active roster (IR men are not candidates). */
  active: readonly Pick<RosterEntry, "playerId" | "name" | "team" | "injuryStatus">[];
  reserveCount: number;
  league: Pick<League, "settings" | "roster_positions">;
  /** This NFL week's games; null when unreadable. */
  games: readonly ScheduleGame[] | null;
  /** Men Sleeper refused to move to IR this week (claim-lock.ts). */
  refused: readonly string[];
  pass: PassFacts;
  now: number;
  frozen: boolean;
  draft: boolean;
  /** Writes are on (WAIVERS_LIVE). */
  live: boolean;
  /** Spawn the stash-adds run; resolve with its exit code. */
  run: () => Promise<number>;
}

/** Active men who could go to IR now and whom the next daily pass is too late
 *  for. A man on a bye or kicking off later is that pass's. An empty or unread
 *  schedule names nobody. */
export function stashMen(a: Pick<StashReactArgs, "active" | "league" | "games" | "refused" | "pass" | "now">): StashMan[] {
  const games = a.games;
  if (!games?.length || !a.pass.ran) return [];
  return a.active
    .filter((e) => irEligible(e.injuryStatus, a.league.settings) && !a.refused.includes(e.playerId) && !reserveLockedAtKickoff(e.team, games, a.now))
    .flatMap((e) => {
      const game = games.find((g) => (g.away === e.team || g.home === e.team) && !gameOff(g.status) && g.startTime > 0);
      if (!game || game.startTime >= a.pass.nextPass + PASS_TWO_LOOKS_MS) return [];
      return [{ playerId: e.playerId, name: e.name, status: (e.injuryStatus ?? "").trim(), kickoff: game.startTime }];
    });
}

export async function reactToStashCore(a: StashReactArgs): Promise<{ ran: boolean; men: StashMan[]; code: number | null }> {
  const none = { ran: false, men: [], code: null };
  if (!a.live || a.frozen || a.draft || irSlots(a.league) - a.reserveCount <= 0) return none;
  const men = stashMen(a);
  const m = a.memory;
  const key = (x: StashMan): string => `${x.playerId}:${x.status}`;
  const fresh = men.some((x) => !m.looked.has(key(x)) && a.now - (m.failedAt.get(key(x)) ?? -Infinity) >= STASH_RETRY_MS);
  const seen = men.filter((x) => m.looked.has(key(x)));
  const again = seen.length > 0 && a.now - m.lastRun >= relookGap(Math.min(...seen.map((x) => x.kickoff)), a.now);
  if (!fresh && !again) return none;
  m.lastRun = a.now;
  // Counted as failed until the run says otherwise, so a run that throws is
  // held for the retry time too.
  for (const x of men) { m.looked.delete(key(x)); m.failedAt.set(key(x), a.now); }
  const code = await a.run();
  if (code === 0) for (const x of men) { m.looked.add(key(x)); m.failedAt.delete(key(x)); }
  return { ran: true, men, code };
}
