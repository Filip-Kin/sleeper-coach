// Publish the weekly review by itself, once the week is actually over.
// Filip: "Have it generate blog posts automatically once the scores are final."
//
// "Final" is deliberately stricter than "the last game ended". Sleeper keeps
// moving fantasy points after the whistle: our own week 1 total read 163.32
// while Monday night was still going, then 164.72, then 165.52 once the stat
// feed settled. A review published into that window would quote a score that
// stops being true an hour later, in public, where the league reads it. So the
// publisher waits for every game of the week to report complete AND for a
// settle delay past the last kickoff before it writes anything.
//
// The trigger is the 90-second daemon poll rather than a fixed Tuesday timer,
// because the week does not end at a fixed time: a Saturday slate in December
// finishes two days earlier than a Monday night one.

import { publicGql } from "../sleeper/graphql.ts";
import { hasWeekPost, type BlogPost } from "./store.ts";
import { logEvent } from "../log.ts";
import { config } from "../config.ts";
import { gameOff } from "../sleeper/rules.ts";

/** How long after the last kickoff of the week before the score is trusted.
 *  Six hours clears a full game plus the stat corrections that follow it. */
export const SETTLE_MS = Number(process.env.BLOG_SETTLE_MS ?? 6 * 60 * 60 * 1000);

/** After a failed run for a week, no new attempt for that week for this long.
 *  Each attempt spawns a full model run and the poll fires every 90 seconds. */
export const RETRY_MS = Number(process.env.BLOG_RETRY_MS ?? 60 * 60 * 1000);

export interface WeekGame { status: string; startTime: number }

// #region pure
/** Is the NFL week finished and settled? Needs every game complete (an empty
 *  slate is NOT finished, it means the read failed or the week has no games)
 *  and the last kickoff far enough back for the stat feed to stop moving. */
export function weekSettled(games: WeekGame[], now: number, settleMs = SETTLE_MS): boolean {
  if (games.length === 0) return false;
  if (!games.every((g) => g.status === "complete")) return false;
  const last = Math.max(...games.map((g) => g.startTime));
  return now - last >= settleMs;
}

/** Should the publisher write the review for this week right now? */
export function shouldPublish(
  week: number, games: WeekGame[], posts: BlogPost[], now: number, settleMs = SETTLE_MS,
): boolean {
  if (week < 1) return false;
  if (hasWeekPost(week, posts)) return false;
  return weekSettled(games, now, settleMs);
}
// #endregion

/** Every NFL game of a week, from the public scores feed (no token). */
export async function weekGames(week: number, season = config.season): Promise<WeekGame[]> {
  if (!Number.isInteger(week) || week < 1 || week > 22) throw new Error(`bad week: ${week}`);
  if (!/^[0-9]{4}$/.test(season)) throw new Error(`bad season: ${season}`);
  const data = await publicGql(
    `{scores(sport:"nfl",season:"${season}",season_type:"regular",week:${week}){status start_time}}`,
  );
  const raw = data.scores;
  if (!Array.isArray(raw)) throw new Error("sleeper graphql: scores missing from response");
  // A canceled row is not a game (rules.ts gameOff): it would never report
  // complete, so the week would never settle and IR would read locked.
  return (raw as Record<string, unknown>[]).map((s) => ({
    status: String(s.status ?? ""),
    startTime: typeof s.start_time === "number" ? s.start_time : 0,
  })).filter((g) => !gameOff(g.status));
}

/** Which week a review is owed for: the one before the week now in progress.
 *  Week 1's review is owed while the NFL is in week 2. */
export function reviewableWeek(currentWeek: number): number {
  return Math.max(0, currentWeek - 1);
}

// #region failure backoff
// Week -> time of the last failed run. Module memory: a daemon restart clears it,
// which at worst costs one extra attempt.
const lastFailure = new Map<number, number>();

/** Test hook: forget every recorded failure. */
export function resetBlogBackoff(): void { lastFailure.clear(); }
// #endregion

/** What a generator run produced: the post body to publish, or the reason to
 *  publish nothing. An error or blank text must never become a post body. */
export function publishableBody(res: { text: string; error?: string | null }): { ok: true; body: string } | { ok: false; reason: string } {
  if (res.error) return { ok: false, reason: res.error };
  if (!res.text || !res.text.trim()) return { ok: false, reason: "empty text" };
  return { ok: true, body: res.text };
}

export interface PublishDeps {
  now?: number;
  posts: () => BlogPost[];
  currentWeek: () => Promise<number>;
  run: (week: number) => Promise<number>; // spawn the generator, resolve with its exit code
  games?: (week: number) => Promise<WeekGame[]>; // defaults to the live scores feed
}

/** One pass, called from the daemon poll. Returns the week published, or null. */
export async function maybePublishWeekly(deps: PublishDeps): Promise<number | null> {
  const now = deps.now ?? Date.now();
  const week = reviewableWeek(await deps.currentWeek());
  if (week < 1) return null;
  const posts = deps.posts();
  if (hasWeekPost(week, posts)) return null; // cheap exit before any network call
  const games = await (deps.games ?? weekGames)(week);
  if (!shouldPublish(week, games, posts, now)) return null;
  const failedAt = lastFailure.get(week);
  if (failedAt !== undefined && now - failedAt < RETRY_MS) return null;

  console.log(`[blog] week ${week} is final; writing the review.`);
  const code = await deps.run(week);
  if (code !== 0) {
    // Not alerted. No post exists, so a later poll retries, but only after
    // RETRY_MS: every attempt is a full model run.
    lastFailure.set(week, now);
    console.error(`[blog] week ${week} review exited ${code}; retrying after ${Math.round(RETRY_MS / 60000)} min`);
    logEvent("coach", "blog-failed", `Week ${week} review failed to generate (exit ${code}).`, { week, code });
    return null;
  }
  return week;
}
