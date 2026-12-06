// The hand tool's legal cuts (roster-move.ts), pure, so the rule it refuses
// by can be pinned on a replay. Nothing here is read by the engine: it is
// the engine's own rules composed the way the hand tool asks them, for the
// moment a human stands in for a job that was deferred or failed.
//
// Who may leave: the cut order (value.ts cutOrder) over the active roster,
// less the never-drop list and the protected stashes (rails.ts canDrop, the
// top-N rail off as every forced cut has it), less the drop side of a
// pending claim, less the starters this week's cut keeps (roster-fit.ts
// keptStarters, the newcomer counted at RB/WR/TE as waivers.ts evalPaths
// counts him).
//
// Plus the stream's need-week swap (streaming.ts planStream, the `covered`
// branch): a starting kicker or defense who is off THIS week fills nothing,
// so a newcomer at his position who plays it takes his slot and he is the
// drop. "Off" is the engine's word for it (streamNeeds coveringFor): on bye
// this week or ruled out by his status, never a missing or zero table row,
// which is unknown, not off. And only where the slot would otherwise start
// nobody (emptyStarterPositions): a rostered body at his position who can
// fill it this week is the engine's spare, not a stream, and the starter
// stays kept. keptStarters keeps the covered man by design (a bye there is
// a swap in the bye week, not a cut path), so until 2026-10-27 the hand tool
// refused the very move the 20:00 claim job files: `claim McPherson --drop
// Fairbairn` on Fairbairn's week-8 bye, our only kicker, answered "not a
// legal cut" and needed --override, which skips every rail. Before the need
// week he plays for us and stays kept, as planStream waits; a newcomer who
// does not play this week covers nothing; with no week table nobody fills a
// slot and every starter is kept.
import { cutOrder, notPlaying, LAST_WEEK } from "../analysis/value.ts";
import { canDrop, DEFAULT_RAILS, type RailPlayer } from "../analysis/rails.ts";
import { keptStarters } from "../analysis/roster-fit.ts";
import { SWAP_POSITIONS } from "../analysis/streaming.ts";

export interface HandCutArgs {
  /** The current NFL week: the need week a cover swap is judged in. */
  week: number;
  /** The active roster (IR excluded) on the one value, `bye` set. */
  roster: readonly RailPlayer[];
  /** This week's leg, by name. */
  starters: readonly string[];
  /** Player ids committed to leave: the drop of a pending claim and each
   *  leg we give in a live trade of ours (pending-claims.ts `drops`). */
  pendingDrops: readonly string[];
  /** week-projections.ts startableThisWeek over the live week: can `body`
   *  take `starter`'s slot this week. False for everyone when the week is
   *  unknown. */
  canFill: (body: RailPlayer, starter: RailPlayer) => boolean;
  /** The add or claim target; none for a plain drop or an activation. */
  newcomer?: RailPlayer;
}

export interface HandCuts {
  /** The legal cuts, cheapest first. */
  cuts: RailPlayer[];
  /** Starters kept from the cut this week, lower-cased names. */
  kept: Set<string>;
  /** The starting kicker or defense the newcomer covers this week: on bye
   *  or ruled out at the newcomer's position, nobody rostered to fill his
   *  slot, while the newcomer plays it. Legal cuts for the newcomer only,
   *  and never charged the add bar: the slot starts nobody otherwise. */
  covered: RailPlayer[];
}

export function handLegalCuts(a: HandCutArgs): HandCuts {
  const lower = (n: string): string => n.toLowerCase();
  const pendingDrop = (p: RailPlayer): boolean => a.pendingDrops.includes(p.playerId ?? "");
  const canFill = (body: RailPlayer, starter: RailPlayer): boolean => a.canFill(body, starter) && !pendingDrop(body);
  const starting = a.roster.filter((p) => a.starters.some((n) => lower(n) === lower(p.name)));
  const kept = new Set(keptStarters(starting.map((p) => p.name), a.roster, canFill, a.newcomer).map(lower));
  const newcomer = a.newcomer;
  const off = (s: RailPlayer): boolean => s.bye === a.week || notPlaying(s.injuryStatus);
  const spareFor = (s: RailPlayer): boolean => a.roster.some((q) => q !== s && q.position === s.position && !q.onIr && !q.claimAdd && canFill(q, s));
  const covered = newcomer && SWAP_POSITIONS.has(newcomer.position)
    ? starting.filter((s) => s.position === newcomer.position && !pendingDrop(s) && off(s) && !a.canFill(s, s) && !spareFor(s) && canFill(newcomer, s))
    : [];
  for (const c of covered) kept.delete(lower(c.name));
  const cuts = cutOrder(a.roster.filter((p) => !kept.has(lower(p.name)) && !pendingDrop(p) && canDrop(p.name, [...a.roster], { ...DEFAULT_RAILS, protectTopN: 0 }).allowed));
  return { cuts, kept, covered };
}

// #region The second day (waivers.ts THE DAY CHECK, review of 2026-12-02)
/** The hand tool's copy of the day check for an add or claim with a drop:
 *  the swap's margin on the most recent earlier stored day's value. `line`
 *  is what the tool prints; `refusal` is why it stops without --override
 *  (null when the swap holds, or is not bound). */
export interface SecondDay { line: string; refusal: string | null }
export function secondDay(a: {
  target: string; drop: string;
  /** The ONE value of each on the earlier day; undefined = not in that day's table. */
  targetPrior: number | undefined; dropPrior: number | undefined;
  prior: { day: string; weeksLeft: number } | null;
  /** The stream's cover swap, or a kicker or defense cut: the check never binds. */
  exempt: boolean;
  /** The per-week bar a swap must clear on the earlier day too. */
  bar?: number;
}): SecondDay {
  const bar = a.bar ?? 1;
  const stop = (why: string): SecondDay => ({
    line: `second day: ${why}`,
    refusal: a.exempt ? null : `the margin is one day old: under ${bar.toFixed(1)} points per week on ${a.prior?.day ? `${a.prior.day}'s` : "an earlier day's"} value. A cut is for the season; it must hold on a second day. --override to insist.`,
  });
  if (!a.prior) return stop("no earlier day's value is stored");
  if (a.targetPrior === undefined) return stop(`${a.target} has no value on ${a.prior.day}`);
  if (a.dropPrior === undefined) return stop(`${a.drop} has no value on ${a.prior.day}`);
  const wk = Math.round(((a.targetPrior - a.dropPrior) / a.prior.weeksLeft) * 10) / 10;
  return {
    line: `second day: on ${a.prior.day} ${a.target} ${Math.round((a.targetPrior / a.prior.weeksLeft) * 10) / 10}/wk for ${a.drop} ${Math.round((a.dropPrior / a.prior.weeksLeft) * 10) / 10}/wk = ${wk >= 0 ? "+" : ""}${wk}/wk`,
    refusal: wk >= bar || a.exempt ? null : stop("").refusal,
  };
}
// #endregion

// #region What a hand drop man is worth to a swap (2026-12-06)
/** The single read of the man a hand `--drop` removes, on the markSurplus'ed
 *  rail (roster-move.ts `rail`). A healthy man beyond the depth cap is worth
 *  zero to every cut (value.ts markSurplus: zero now, zero season, zero on the
 *  earlier day), and zero is a KNOWN value for him, as in waivers.ts
 *  `seasonGain`. Everybody else: the raw value table, unchanged, and a season
 *  of 0 stays "unlisted = unknown". */
export interface CutWorth { points: number; seasonPoints: number; seasonKnown: boolean; prior: number | undefined; surplus: boolean }
export function cutWorth(a: { row: RailPlayer | undefined; value: number; seasonPoints: number; prior: number | undefined }): CutWorth {
  if (a.row?.surplus === true) return { points: 0, seasonPoints: 0, seasonKnown: true, prior: 0, surplus: true };
  return { points: a.value, seasonPoints: a.seasonPoints, seasonKnown: a.seasonPoints > 0, prior: a.prior, surplus: false };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
/** The swap's gain per week on rest-of-season value (the add bar's number). */
export function swapGain(a: { targetValue: number; weeksLeft: number; worth: CutWorth }): number {
  return round1((a.targetValue - a.worth.points) / a.weeksLeft);
}
/** The swap's margins: today's gain, the season margin, and whether the stable
 *  check fails (waivers.ts verdict): an unstable side needs the swap to hold on
 *  the season by the same bar, and an unlisted drop (season 0, not surplus) is
 *  unknown, so it fails. */
export function swapMargins(a: { targetValue: number; targetSeason: number; weeksLeft: number; worth: CutWorth; unstable: boolean }): { gainWk: number; seasonWk: number; stableFails: boolean } {
  const seasonWk = round1((a.targetSeason - a.worth.seasonPoints) / LAST_WEEK);
  return { gainWk: swapGain(a), seasonWk, stableFails: a.unstable && (seasonWk < 1 || !a.worth.seasonKnown) };
}
// #endregion
