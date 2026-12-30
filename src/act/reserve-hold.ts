// When a forced cut for a man stuck on injured reserve may be made.
//
// 2026-10-14, Wednesday 03:07 ET: the week's injury-report reset flipped
// DeVonta Smith (hamstring, no practice since week 3) and Rico Dowdle (toe)
// Out -> Questionable in the same minute. Smith was on IR, so the roster was
// illegal; Dowdle was the only bench man who could have taken his seat and
// now did not qualify either; so the reconciler recorded "drop Dowdle (77
// rest-of-season) and activate Smith" for its second look, thirty minutes
// on. A Wednesday Questionable is the reset, not news: a man who sat out
// last week is Out again on the final report more often than not, and then
// he is IR-eligible again and nobody is cut at all. A cut is for the
// season. Nothing that needs the roster legal in the meantime (Sleeper
// refuses lineup writes and adds while a reserve man no longer qualifies)
// is worth a season body, so those paths hold with a reason instead.
// Except when what is blocked costs that same man or is worth more than he
// is (2026-12-30): held-moves.ts holdYield.
//
// The hold ends at the man's FINAL injury report, which the NFL issues on
// the last practice day: two days before kickoff (Friday for a Sunday game,
// Saturday for a Monday game), and Wednesday for a Thursday game. Said as
// one instant: 18:00 ET two days before his kickoff, never before Wednesday
// 18:00 ET of that NFL week, and never after 18:00 ET the day before his
// kickoff. His team not on the week's slate (bye): no report is coming, no
// hold. The stash and the free seat are never held: they cost nobody.
//
// The day-before cap (2026-11-25): week 12 opened with GB@LAR on Wednesday
// 20:00 ET. The Wednesday floor put the hold for a man in that game at
// Wednesday 18:00, two hours before his own kickoff, and for a Wednesday
// afternoon game at the kickoff itself, when Sleeper has locked the reserve
// list (it refuses reserve writes while a game is in progress) and he can
// no longer be activated to play. A team that plays Wednesday reports for
// the last time on Tuesday. For every Thursday-to-Monday kickoff the cap
// changes nothing.
//
// Pure. The reconciler, the roster-legal invariant and the hand tool all
// read this one function, so the three never disagree on when a cut is due.

import { partsInZone, zonedInstant, ZONE } from "../schedule.ts";

const DAY_MS = 24 * 3_600_000;
/** Wall-clock hour (ET) of the final injury report's release. */
export const FINAL_REPORT_HOUR = 18;

export interface CutHold {
  /** The instant from which the cut may be made. */
  until: number;
  /** His team's kickoff this week. */
  kickoff: number;
}

export interface SlateGame { away: string; home: string; startTime: number }

/** The calendar day `days` before the day `at` falls on in `zone`, at `hh:00`. */
function dayBeforeAt(at: number, days: number, hh: number, zone: string): number {
  const p = partsInZone(at, zone);
  const d = new Date(Date.UTC(p.y, p.m - 1, p.d) - days * DAY_MS);
  return zonedInstant(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hh, 0, zone);
}

/** The forced cut for `team`'s man is not made before his final injury
 *  report. Null when his team has no game on the slate (no report is coming)
 *  or no team is known. */
export function forcedCutNotBefore(team: string | null | undefined, games: SlateGame[], zone = ZONE): CutHold | null {
  if (!team) return null;
  const t = team.trim().toUpperCase();
  const game = games.find((g) => g.away.toUpperCase() === t || g.home.toUpperCase() === t);
  if (!game || !(Number(game.startTime) > 0)) return null;
  const kickoff = Number(game.startTime);
  const p = partsInZone(kickoff, zone);
  // Wednesday of the kickoff's NFL week (Thursday to Monday): the Wednesday
  // on or before the kickoff's day.
  const backToWednesday = (p.dow - 3 + 7) % 7;
  const wednesday = dayBeforeAt(kickoff, backToWednesday, FINAL_REPORT_HOUR, zone);
  const twoDaysBefore = dayBeforeAt(kickoff, 2, FINAL_REPORT_HOUR, zone);
  const dayBefore = dayBeforeAt(kickoff, 1, FINAL_REPORT_HOUR, zone);
  return { until: Math.min(Math.max(twoDaysBefore, wednesday), dayBefore), kickoff };
}

/** "Fri Oct 16 18:00 ET", for reasons and log lines. */
export function fmtZoned(at: number, zone = ZONE): string {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  const got: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(at))) got[x.type] = x.value;
  const hh = got.hour === "24" ? "00" : got.hour;
  return `${got.weekday} ${got.month} ${got.day} ${hh}:${got.minute} ${zone === "America/New_York" ? "ET" : zone}`;
}

// #region claim seat deadline
// When an activation that would leave a pending no-drop claim seatless stops
// waiting for the claim (2026-12-09). Wednesday 03:07 ET Sleeper reset Jayden
// Daniels from Out to Questionable; the one open seat was the pending claim
// for Zach Charbonnet's, and activating him into it cancelled the claim (the
// cancel was refused) and failed it at the 03:16 clear. Nine minutes of
// patience would have won it. The activation now waits for the claim to
// process, and this is where the waiting ends: the roster must be legal
// before our next game, because Sleeper refuses every lineup write and every
// add while a man is stale on IR, and refuses reserve writes while ANY game
// is in progress. No guess of when the claim processes is made (the waiver
// clock helpers said 03:00 on a day the run was 03:16): each look reads the
// live roster and claims and the plan runs again.

/** Inactives are out 90 minutes before kickoff and the lineup guard polls
 *  every ten minutes: the roster is legal two hours before our game. */
export const CLAIM_HOLD_LEAD_MS = 2 * 3_600_000;
/** How long a game keeps Sleeper's reserve lock on. The feed's own cap is
 *  rules.ts MAX_GAME_MS; four hours covers every game of the season but an
 *  overtime playoff game and a long weather delay. */
export const CLAIM_HOLD_GAME_MS = 4 * 3_600_000;
/** One look (the daemon polls every 90 s, a hold is looked at every ten
 *  minutes) plus slack before the kickoff that starts the lock. */
export const CLAIM_HOLD_MARGIN_MS = 15 * 60_000;

/** The instant by which a man waiting on a claim must be activated,
 *  whatever became of the claim. Null: none of `ourTeams` plays again on
 *  this slate. A value at or before `now` means the wait is over.
 *
 *  1. Our next game is the earliest game after `now` with one of our teams.
 *  2. The write goes CLAIM_HOLD_LEAD_MS before it.
 *  3. The write needs a moment with no game in progress: while some game g
 *     of the slate (any team) is on at that instant, the instant moves to
 *     g's kickoff, and again for whatever was on then.
 *  4. When step 3 moved it, a look's margin before that kickoff.
 *  Pure. */
export function claimSeatDeadline(games: SlateGame[], ourTeams: Iterable<string | null | undefined>, now: number): number | null {
  const teams = new Set<string>();
  for (const t of ourTeams) if (t) teams.add(t.trim().toUpperCase());
  const real = games.filter((g) => Number(g.startTime) > 0);
  const ours = real
    .filter((g) => g.startTime > now && (teams.has(g.away.toUpperCase()) || teams.has(g.home.toUpperCase())))
    .sort((a, b) => a.startTime - b.startTime)[0];
  if (!ours) return null;
  let t = ours.startTime - CLAIM_HOLD_LEAD_MS;
  let moved = false;
  for (;;) {
    const on = real.filter((g) => g.startTime <= t && t < g.startTime + CLAIM_HOLD_GAME_MS);
    if (!on.length) break;
    moved = true;
    const kickoff = Math.min(...on.map((g) => g.startTime));
    // A game that kicks off exactly at t: t is already its kickoff.
    if (kickoff === t) break;
    t = kickoff;
  }
  return moved ? t - CLAIM_HOLD_MARGIN_MS : t;
}

/** The reconciler's wait for a claim with the slate unreadable ends this long
 *  after the stretch began (claimHoldUntil alone would roll an hour on every
 *  look). A scores feed down for hours must not leave him stale on IR through
 *  our kickoffs; three hours covers every Wednesday clear from the 03:07
 *  reset (the run was 03:16). */
export const CLAIM_HOLD_UNREAD_MAX_MS = 3 * 3_600_000;

/** The deadline the reconciler, the hand tool and the boot canary all use:
 *  `claimSeatDeadline`, or an hour from now (read again then) when the
 *  slate could not be read (null) or none of our teams plays on it again. */
export function claimHoldUntil(games: SlateGame[] | null, ourTeams: Iterable<string | null | undefined>, now: number): number {
  const d = games ? claimSeatDeadline(games, ourTeams, now) : null;
  return d ?? now + 3_600_000;
}
// #endregion
