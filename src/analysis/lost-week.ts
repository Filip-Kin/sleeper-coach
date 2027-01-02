// Who has LOST HIS WEEK from the one value: the single definition.
//
// A drop is for the season. The one value carries this week's projection, and
// news can take that week away the day it breaks: the man reads as a worse
// body than he is until the feed re-rates or his tag is final. Three ways it
// shows, any of them:
//   - Sleeper lists him Out or Doubtful (review of 2026-10-31: RJ Harvey);
//   - our own injury report rules him out this week;
//   - the feed reads his week as zero although he has a game still to come
//     (2027-01-01: Mike Evans, Questionable, WR20, cut for WR69 on a 0.0).
//     The zero must be news, so it must disagree with the rest of his feed: he
//     has a season projection, and his rest-of-season value is above zero (the
//     feed still expects later weeks of him). A man at zero every week is not
//     held, or a deep-bench scrub could never be cut. In the last scoring week
//     the rest of the season is this week alone and cannot tell, so the season
//     projection decides.
// Never a kicker or defense (their swap is the stream's), never a long
// absence (IR, PUP, suspended: that feed is the real length, and holding him
// would hold the seat for ever).
//
// The planner's roster carries the answer as data (RailPlayer.lostWeek), set
// by markLostWeek wherever it is built from live data; the planner
// (waivers.ts verdict) and the hand tool (roster-move.ts) ask lostWeek().

import { notPlaying, LAST_WEEK } from "./value.ts";
import { SWAP_POSITIONS } from "./streaming.ts";
import { byPlayerId, loadWeekProjections, tableIsUsable, type WeekProjection } from "./week-projections.ts";
import { loadInjuryReports, reportedOutThisWeek } from "../data/injury-report.ts";
import { weekSchedule } from "../sleeper/graphql.ts";
import type { RailPlayer } from "./rails.ts";
import type { ScoringSettings } from "../sleeper/types.ts";

/** Statuses that are multi-week by definition: parked by the NFL, not a
 *  game-day designation. */
export const LONG_ABSENCE = new Set(["IR", "PUP", "SUS", "COV", "NA", "DNR"]);

/** What this week says about a man beyond his Sleeper tag. */
export interface LostWeekEvidence {
  week: number;
  now: number;
  /** This week's projection rows by player id. Not a usable table (tableIsUsable) = unknown. */
  table: ReadonlyMap<string, WeekProjection>;
  /** This week's schedule; null = not read, so who has kicked off is unknown. */
  games: readonly { away: string; home: string; startTime: number }[] | null;
  /** reportedOutThisWeek: the men a fresh report of ours rules out this week. */
  reportedOut: ReadonlyMap<string, unknown>;
}

/** The feed has his week at zero: a game, no bye, not kicked off. */
function feedReadsZero(playerId: string, e: LostWeekEvidence): boolean {
  const r = e.table.get(playerId);
  if (!r || !r.hasGame || r.onBye || r.points > 0 || !e.games) return false;
  if (e.games.some((g) => g.startTime > 0 && g.startTime <= e.now && (g.away === r.team || g.home === r.team))) return false;
  return tableIsUsable(Array.from(e.table.values()));
}

/** Why this man has lost his week from the one value, or null. Without
 *  `e`: his status, and what markLostWeek already found. */
export function lostWeek(p: RailPlayer, e?: LostWeekEvidence): string | null {
  const status = (p.injuryStatus ?? "").trim();
  if (SWAP_POSITIONS.has(p.position) || LONG_ABSENCE.has(status.toUpperCase())) return null;
  if (notPlaying(status)) return `${p.name} is not playing now (${status}) and his feed has lost the week`;
  if (p.lostWeek) return p.lostWeek;
  if (!e || !p.playerId) return null;
  if (e.reportedOut.has(p.playerId)) return `our report rules ${p.name} out this week`;
  const zeroIsNews = (p.seasonPoints ?? 0) > 0 && (p.points > 0 || e.week >= LAST_WEEK);
  if (zeroIsNews && feedReadsZero(p.playerId, e)) return `${p.name}'s feed reads 0 for week ${e.week} under ${status ? `a ${status} tag` : "no injury tag"}`;
  return null;
}

/** The roster with each lost week carried on the man. Pure; same order. */
export function markLostWeek<T extends RailPlayer>(roster: readonly T[], e: LostWeekEvidence): T[] {
  return roster.map((p) => {
    const why = lostWeek(p, e);
    return why ? { ...p, lostWeek: why } : p;
  });
}

// #region io
/** reportedOutThisWeek over the stored reports; unreadable = none, said on the console. */
export async function loadReportedOutForCuts(week: number, now: number): Promise<Map<string, number | null>> {
  try {
    return reportedOutThisWeek((await loadInjuryReports()).reports, week, now);
  } catch (err) {
    console.error(`[lost-week] injury reports unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return new Map();
  }
}

/** The evidence from the live week table, schedule and reports, for a caller
 *  that has not already read them. A failed read is unknown, never zero. */
export async function loadLostWeekEvidence(season: string, week: number, scoring: ScoringSettings, now = Date.now()): Promise<LostWeekEvidence> {
  const reportedOut = await loadReportedOutForCuts(week, now);
  try {
    const [rows, games] = await Promise.all([loadWeekProjections(season, week, scoring), weekSchedule(season, week)]);
    return { week, now, table: byPlayerId(rows), games, reportedOut };
  } catch (err) {
    console.error(`[lost-week] no week ${week} table or schedule: ${err instanceof Error ? err.message : String(err)}; only tags and reports hold a cut`);
    return { week, now, table: new Map(), games: null, reportedOut };
  }
}
// #endregion
