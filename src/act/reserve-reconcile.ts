// Taking a healed player off injured reserve.
//
// Sleeper does not do this for you. A player parked on IR while Out who is
// then listed Questionable is "no longer IR eligible", the roster is invalid,
// and every lineup write is refused until somebody moves him. On 2026-09-23
// that somebody was nobody: the coach could see the state (staleReserve) and
// had the write (updateReserve) and never connected the two, so the lineup
// guard failed every poll for a day. This is the connection.
//
// The decision is pure (planReserveActivation) and the rest is plumbing:
// when the active roster is full, one forced drop goes first, chosen over the
// FULL active roster the same way the over-cap path does; then the reserve
// list is rewritten without him and read back.
//
// Sleeper refuses reserve writes only while a game is in progress
// (2026-11-25). Between games it takes them: activations went through on a
// Thursday afternoon, a Saturday and every Wednesday 03:07. Until that day a
// locked look deferred the man to four hours after the week's LAST kickoff
// (Tuesday 00:15), so one look during Wednesday night's game would have left
// Walker on IR through his own Thursday game with thirteen open hours in
// between. The lock gates the WRITE, not the decision: a pass during a game
// plans, holds and takes its two looks as usual, then looks again every ten
// minutes (LOCK_RETRY_MS) and writes on the first look that finds no game in
// progress. The slate's statuses say when a game is over; nothing here
// guesses it from a kickoff time.
//
// A seat held for a pending no-drop claim is NOT a full roster (2026-10-07).
// Fourteen active, two on IR, two claims pending with no drop: Dowdle flipped
// Out -> Questionable at 03:07 ET, eight minutes before the waiver run, and
// this path counted the two held seats as taken and recorded "drop
// Croskey-Merritt (96 rest-of-season) and activate Dowdle" for its second
// look. The Bengals claim then lost at 03:15 and the second look found a free
// seat, so nobody was cut; had the run been slow the cut would have gone out
// at 03:37 for a claim that failed anyway. A drop is a player gone for the
// season; a claim is a maybe (we are last in the order). So the returning man
// takes any physically free seat with no drop, and the claims that no longer
// have a seat are cancelled, lowest rest-of-season value first (the rental
// before the season body), once the wait of 2026-12-09 below is over. The
// planner refiles a claim as a swap on its next run if the add is worth a
// drop; that drop is then conditional on the claim landing, which is the only
// kind of drop a claim may cause.
//
// A man off IR waits for the claim that wants his seat (2026-12-09). Tuesday
// Jayden Daniels went to IR by hand and a no-drop claim for Zach Charbonnet
// took the open seat; Wednesday 03:07 ET Sleeper reset Daniels from Out to
// Questionable and the 2026-10-07 rule activated him into that seat and
// cancelled the claim. Sleeper refused the cancel ("wait for waivers to
// clear"), and at 03:16 the claim failed "too many players". Nine minutes of
// patience would have won it. The reset is weekly (03:07 on 09-30, 10-07, 10-14,
// 11-18, 12-09), and on 11-18 the Gesicki claim was cancelled the same way
// and refused the same way. So an activation into a free seat that would leave
// a pending no-drop claim seatless waits (action "hold", holdFor "claim": no
// reserve write, no cancel) while the claim is pending. Every look reads the
// live roster and the live claims, and nothing guesses when the claim
// processes (the waiver clock helpers said 03:00 on a day the run was 03:16).
// Claim won: the roster is full and the full-roster path below runs as ever
// (stash, hold for the final report, forced cut). Claim lost or gone: the
// seat is free and he is activated with no drop. A hold is looked at every
// ten minutes (LOCK_RETRY_MS), not hourly: it must end right after the claim
// processes, because Sleeper refuses every add while a man is stale on IR.
// The wait has a deadline, reserve-hold.ts claimSeatDeadline: the roster must
// be legal before our next game, since Sleeper refuses every lineup write and
// every add while he is stale and refuses reserve writes while any game is in
// progress. That is two hours before our next kickoff (inactives are out 90
// minutes before it, the lineup guard polls every ten minutes), moved back to
// the kickoff of any game that would be on at that instant, less a look's
// margin. None of our teams left on a readable slate (Monday night,
// Tuesday): an hour, read again, on every look. Slate unreadable: an hour on
// every look would never end, so the stretch is capped at three hours from
// its first look (CLAIM_HOLD_UNREAD_MAX_MS: a feed down for hours must not
// leave him stale through our kickoffs, and three hours covers every
// Wednesday clear from the 03:07 reset). At the deadline with the claim still
// pending the old move stands: he is activated and the claims without a seat
// are cancelled.
//
// A claim read that failed is not "no claim" (review, 2026-12-09). The same
// loss would follow one failed look: no claim known, a free seat, he is
// activated into it. pendingClaimPlayers marks `unread` when any of its
// queries failed and this pass marks it when the whole read throws; with a
// free seat and the wait still open the plan holds the same way
// (claimsUnread, waitsFor empty) and reads again in ten minutes. A full
// roster is unchanged. Other callers of the read behave as before.
//
// What the invariants see (review, 2026-12-09): the claim hold's `until` in
// currentReserveHold is the reconciler's next look (now + LOCK_RETRY_MS), as
// for the lock, and `deadline` is where the wait ends. The roster-legal slack
// sits on top, so a reconciler that has stopped looking is a fault about
// twenty minutes on instead of hiding behind a deadline days away.
//
// A full roster is not yet a cut (2026-10-12). Sixteen active, Smith (Out)
// and Etienne (IR) on reserve, Dowdle Out on the bench: when Smith's tag
// lifted this path went straight to the cheapest legal cut, the Jaguars that
// day and Jake Bates (K2 on the season) once Tuesday's stream had swapped the
// Jaguars out. Filip's rule: an IR slot is a roster expansion. A bench man
// who qualifies for IR under the league's flags (waivers.ts stashCandidates:
// not a starter, not a claim's drop, not never-drop, longest absence first)
// takes the returning man's reserve seat in the same write, and nobody is
// cut for the season. The forced cut is only for a roster with nobody to
// stash.
//
// A cut waits for the final injury report (2026-10-14). Wednesday 03:07 ET
// the week's report reset flipped Smith (hamstring, no practice) AND Dowdle
// Out -> Questionable in the same minute, so nobody qualified for the seat
// and this path recorded "drop Dowdle (77) and activate Smith" for its
// second look. A Wednesday Questionable is the reset, not news: a man who
// was Out all last week is Out again on Friday's final report more often
// than not, and then he is IR-eligible and nobody is cut at all. Nothing
// that needs the roster legal before then is worth a season body (Sleeper
// refuses lineup writes and adds meanwhile; the lineup guard, the lineup
// job and the waiver run hold with a reason instead of failing). So the
// forced cut is not made before his final injury report (reserve-hold.ts
// forcedCutNotBefore: 18:00 ET two days before his team's kickoff, never
// before Wednesday 18:00 ET of the NFL week). The stash and the free seat
// are never held. No game for his team this week: no hold. Schedule
// unreadable: wait an hour and read again. The roster-legal invariant reads
// the same hold (currentReserveHold) and does not page for a stale IR the
// coach is holding by rule.
//
// The hold gives way to what it blocks (2026-12-30). Evans (Questionable) on
// IR held the cut of Douglas to Friday 18:00 and with it every add of week
// 17, while the best free add of that minute dropped Douglas himself. A
// waiver run the stale man holds records what it could have written
// (held-moves.ts). A move there that drops the man the hold would cut, or
// one with week gain that kicks off before the hold ends against a cut man
// with no lineup role and less to lose later, ends the hold: the forced cut
// takes its two looks and the breaker as ever. Look 1 reads the record. At
// look 2 the reconciler runs the waiver run again (it writes nothing while
// the man is stale) and only a record written after look 1 and within
// FRESH_MS of the write confirms. During a game nothing is written, so the
// confirmed decision stands on any record after look 1, and the first open
// look plans again before the write. The returning man's own release is
// never hurried.

import { config } from "../config.ts";
import { sleeper } from "../sleeper/client.ts";
import { staleReserve, gamesInProgress, irEligible, kickoffLockedNames, RESERVE_LOCKED_RE, type Settings } from "../sleeper/rules.ts";
import type { League, NflState } from "../sleeper/types.ts";
import type { RosterView } from "../analysis/roster-view.ts";
import { activeCapacity, keptStarters } from "../analysis/roster-fit.ts";
import { loadStartableThisWeek, loadWeekFacts } from "../analysis/week-projections.ts";
import { stashCandidates } from "../analysis/waivers.ts";
import { DEFAULT_FAIRNESS, type FairnessConfig } from "../analysis/trade-fair.ts";
import { DEFAULT_RAILS, type RailConfig, type RailPlayer } from "../analysis/rails.ts";
import { activeRailRoster, chooseLegalForcedDrops, type LegalDrop } from "../analysis/reconcile-plan.ts";
import { snapshot, scheduleContext } from "../analysis/trade-wire.ts";
import { dropPlayers, updateReserve, myRosterView, currentStarters, cancelWaiverClaim, type Gql } from "../league/api.ts";
import { weekSchedule, type ScheduleGame } from "../sleeper/graphql.ts";
import { FRESH_MS, holdYield, lineupRole, loadHeldMoves, type HeldMoves, type LineupRole } from "./held-moves.ts";
import { forcedCutNotBefore, fmtZoned, claimSeatDeadline, CLAIM_HOLD_UNREAD_MAX_MS } from "./reserve-hold.ts";
import { railsWithPendingDrops, pendingClaimPlayers, claimsToCancel, NO_PENDING, type HeldClaim } from "./pending-claims.ts";
export { claimsToCancel, type HeldClaim } from "./pending-claims.ts";
import { DropIntentStore, decideIntent } from "./drop-intent.ts";
import { DropRefused } from "../league/drop-ledger.ts";
import { noteCancelRefused, stashRefusals } from "../league/claim-lock.ts";
import { freezeState } from "../killswitch.ts";
import { logEvent } from "../log.ts";
import { sendAlert } from "../alert.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// #region pure
export interface ReserveDecision {
  playerId: string;
  name: string;
  injuryStatus: string | null;
  /** activate: take him off IR (with `drop` first when the roster is full).
   *  release: he is himself the least valuable body, so he is dropped instead.
   *  stuck: the rails allow no cut.
   *  hold: the cut (`drop`) is right but not yet due: it waits for his
   *  final injury report (`holdUntil`); nothing is written. Also (`holdFor`
   *  "claim"): a seat is free but a pending no-drop claim holds it, so he
   *  waits for the claim to process: no cut, no cancel. Also, when the
   *  men who could take the seat are locked by their own kickoff
   *  (`stashLocked`) AND the returning man has no game left this week
   *  (`returnerKickoff`): no drop, no `holdUntil`, looked at again in an
   *  hour. A cut is for the season and waiting to the week's end costs a
   *  man with no game left nothing; with his game still ahead the
   *  final-report rule decides as before. */
  action: "activate" | "release" | "stuck" | "hold";
  /** The forced drop that makes room, when the active roster is full and
   *  nobody can be stashed. For "release" this is the IR player himself.
   *  For "hold" the cut that would be made once the hold ends. */
  drop: LegalDrop | null;
  /** For "hold": the instant from which the cut may be made; for a claim
   *  hold, the instant the wait ends (reserve-hold.ts claimSeatDeadline). */
  holdUntil?: number;
  /** For "hold": absent is the final-report hold or the kickoff-lock hold;
   *  "claim" is the wait for a pending claim, listed in `waitsFor`. */
  holdFor?: "claim";
  waitsFor?: HeldClaim[];
  /** The active player who takes the reserve seat instead of a cut, when the
   *  roster is full and he qualifies for IR. He is in `reserveAfter`. */
  stash: { playerId: string; name: string; injuryStatus: string | null } | null;
  /** The reserve list to write (unused for "release": dropping him clears it). */
  reserveAfter: string[];
  /** Our pending no-drop claims that have no seat once he is active, lowest
   *  value first. Cancelled after the move; never a reason to cut anyone. */
  cancel: HeldClaim[];
  /** The final-report hold gave way to a move it blocked (held-moves.ts). */
  yielded?: boolean;
  reason: string;
}

/** One activation per call: the first stale reserve player.
 *
 *  THE RULE (Filip, 2026-09-30): when the roster is full and nobody can
 *  take the reserve seat (2026-10-12, `stash`), the player cut is the one
 *  worth least for the rest of the season, and the man coming off IR is a
 *  candidate like anyone else. On 09-30 this path cut Travis Etienne
 *  (RB26 rest-of-season) to make room for Rico Dowdle (RB32) because it only
 *  looked at active players and priced every bench player at zero. `keep`
 *  is this week's starters plus the drop side of any pending claim; those
 *  are never cut, except a starting kicker or defense with a better body
 *  behind him who can take the slot this week (`canFill`, roster-fit.ts
 *  keptStarters): the rental is the cut, not the better body.
 *
 *  `heldClaims` are our pending claims with no drop. A seat one of them
 *  holds is still a free seat for the returning man (2026-10-07): the claim
 *  is a maybe, the drop would be for the season. He waits for those claims
 *  to process (2026-12-09, `claimHoldUntil`) and only then takes the seat.
 *  Whatever claims are still without a seat when the wait is over are
 *  cancelled, cheapest first, never traded for a cut. */
export function planReserveActivation(args: {
  view: RosterView; settings: Settings; cap: number; railRoster: RailPlayer[]; cfg: FairnessConfig; rails?: RailConfig;
  keep?: string[]; heldClaims?: HeldClaim[]; canFill?: (body: RailPlayer, starter: RailPlayer) => boolean;
  /** A forced cut is not made before this instant (reserve-hold.ts
   *  forcedCutNotBefore: the man's final injury report). Null or absent: no
   *  hold. `holdWhy` names a hold that is not the report (schedule unread). */
  cutNotBefore?: number | null; now?: number; holdWhy?: string;
  /** Asked while that hold runs, never for the returning man's own release:
   *  why the cut does not wait (held-moves.ts holdYield), or null. */
  holdYields?: (drop: LegalDrop) => string | null;
  /** An activation into a free seat that would leave a pending no-drop claim
   *  seatless waits for the claim to process until this instant
   *  (reserve-hold.ts claimHoldUntil). Null or absent: no wait, the claim is
   *  cancelled at once. */
  claimHoldUntil?: number | null;
  /** The pending-claims read failed (pending-claims.ts `unread`): a claim may
   *  hold the free seat and none is known. With a free seat and a wait still
   *  open he waits for a read that has them, as for a claim. */
  claimsUnread?: boolean;
  /** Names Sleeper will not move to IR now: his own game this week has
   *  kicked off (rules.ts reserveLockedAtKickoff), or it refused the move
   *  (claim-lock.ts noteStashRefused). They are not stash candidates. Absent
   *  or null: none known. */
  stashLocked?: ReadonlySet<string> | null;
  /** The returning man's team kickoff this week: a number, or null when his
   *  team has no game this week. The kickoff-lock hold applies only when he
   *  has no game left to play (null, or a kickoff at or before `now`). Absent
   *  (schedule unread): no kickoff-lock hold, the final-report rule decides. */
  returnerKickoff?: number | null;
}): ReserveDecision[] {
  const { view, settings, cap, railRoster, cfg } = args;
  const rails = args.rails ?? DEFAULT_RAILS;
  const held = args.heldClaims ?? [];
  const stale = staleReserve(view, settings);
  const e = stale[0];
  if (!e) return [];
  const status = e.injuryStatus ?? "healthy";
  const reserveAfter = view.reserve.map((r) => r.playerId).filter((id) => id !== e.playerId);
  const base = { playerId: e.playerId, name: e.name, injuryStatus: e.injuryStatus, reserveAfter };
  const now = args.now ?? Date.now();
  if (view.active.length < cap) {
    // He takes the seat. Seats left over after him stay with the claims; the
    // rest of the claims go, cheapest first.
    const cancel = claimsToCancel(held, cap - view.active.length - 1);
    // THE CLAIM GOES FIRST (2026-12-09). A claim that would lose its seat to
    // him is processed within minutes (the Wednesday clear), and Sleeper
    // refuses a cancel that late: wait for it, then read the roster again.
    // Won: the roster is full and the full-roster path below decides. Lost:
    // the seat is free and he takes it, nobody cut. Still pending at the
    // deadline: today's move, he is activated and the claim cancelled.
    if (!cancel.length && args.claimsUnread && args.claimHoldUntil != null && now < args.claimHoldUntil) {
      return [{ ...base, action: "hold", drop: null, stash: null, cancel: [], holdUntil: args.claimHoldUntil, holdFor: "claim", waitsFor: [], reason: `${e.name} is ${status}, not IR-eligible in this league; an active slot is free but our pending claims could not be read and a claim may hold it, so he waits and reads them again in ten minutes: until ${fmtZoned(args.claimHoldUntil)} at the latest, then he is activated` }];
    }
    if (cancel.length && args.claimHoldUntil != null && now < args.claimHoldUntil) {
      const names = cancel.map((c) => `${c.names.join(" + ")} (transaction ${c.transactionId})`).join("; ");
      return [{ ...base, action: "hold", drop: null, stash: null, cancel: [], holdUntil: args.claimHoldUntil, holdFor: "claim", waitsFor: cancel, reason: `${e.name} is ${status}, not IR-eligible in this league; an active slot is free but the pending claim for ${names} holds it, so he waits for the claim to process: until ${fmtZoned(args.claimHoldUntil)} at the latest, then he is activated and a claim still pending is cancelled` }];
    }
    const note = cancel.length ? `; ${cancel.map((c) => `the claim for ${c.names.join(" + ")} no longer has a seat and is cancelled`).join("; ")}` : "";
    return [{ ...base, action: "activate", drop: null, stash: null, cancel, reason: `${e.name} is ${status}, not IR-eligible in this league; an active slot is free${note}` }];
  }
  // Physically full: after the move the roster is at the cap, so every held
  // seat is gone whichever way the seat is found.
  const cancel = claimsToCancel(held, 0);
  const note = cancel.length ? `; ${cancel.map((c) => `the claim for ${c.names.join(" + ")} has no seat and is cancelled`).join("; ")}` : "";
  const full = activeRailRoster(view, railRoster);
  // THE SEAT FIRST (Filip, BRIEF: an IR slot is a roster expansion). An
  // active player who qualifies for IR takes the seat the returning man
  // leaves, in the same reserve write; nobody is cut. The one stash filter
  // the waiver run uses: the league's flags, never a current starter, never
  // a pending claim's drop (on the never-drop rail), longest absence first
  // (a man the NFL parked holds the seat; a one-week Out flips to
  // Questionable by Thursday and the seat is needed again). A starter whose
  // own tag qualifies for IR is not a starter here: he scores nothing, and
  // the lineup guard cannot bench him while the stale IR man makes every
  // lineup write illegal (this path runs first), so holding him in the leg
  // would send the cut path after Bates.
  const eligible = (st: string | null | undefined): boolean => irEligible(st, settings);
  const parked = new Set(full.filter((p) => eligible(p.injuryStatus)).map((p) => p.name.toLowerCase()));
  const playingStarters = (args.keep ?? []).filter((n) => !parked.has(n.toLowerCase()));
  const stashLocked = args.stashLocked ?? null;
  const stashable = stashCandidates({ roster: full, irEligible: eligible, currentStarters: playingStarters, stashLocked }, { rails })[0];
  if (stashable?.playerId) {
    const stash = { playerId: stashable.playerId, name: stashable.name, injuryStatus: stashable.injuryStatus ?? null };
    return [{ ...base, action: "activate", drop: null, stash, reserveAfter: [...reserveAfter, stash.playerId], cancel, reason: `${e.name} is ${status}, not IR-eligible; the active roster is full and ${stash.name} (${stash.injuryStatus ?? "injured"}) qualifies for injured reserve, so he takes the seat and nobody is cut${note}` }];
  }
  // A man who qualifies for IR but for his own kickoff (rules.ts
  // reserveLockedAtKickoff: Sleeper takes him when the week is complete) is
  // not a reason to cut anybody once the returning man has no game left this
  // week (his team has kicked off, or has none): a cut is for the season, the
  // lock ends with the week, and waiting costs him nothing, so the decision
  // waits and is read again in an hour. While his own game is still ahead
  // nothing changes: the final-report hold and then the forced cut below make
  // the roster legal for his game, as nobody can be stashed. Mon 2026-12-07,
  // Daniels: WAS had played Sunday.
  const returnerDone = args.returnerKickoff !== undefined && (args.returnerKickoff === null || args.returnerKickoff <= now);
  const lockedButQualifying = returnerDone && stashLocked?.size ? stashCandidates({ roster: full, irEligible: eligible, currentStarters: playingStarters, stashLocked: null }, { rails }).filter((p) => stashLocked.has(p.name)) : [];
  if (lockedButQualifying.length) {
    const who = lockedButQualifying.map((p) => `${p.name} (${p.injuryStatus ?? "injured"})`).join(", ");
    const many = lockedButQualifying.length > 1;
    return [{ ...base, action: "hold", drop: null, stash: null, cancel: [], reason: `${e.name} is ${status}, not IR-eligible; the active roster is full and ${who} ${many ? "qualify" : "qualifies"} for injured reserve, but ${many ? "their games" : "his game"} this week ${many ? "have" : "has"} kicked off and Sleeper takes ${many ? "them" : "him"} when the week is complete; a cut is for the season, so it waits` }];
  }
  const keep = keptStarters(args.keep ?? [], full, args.canFill ?? (() => false));
  // The IR player as a cut candidate, valued like everyone else.
  const self = railRoster.find((p) => p.playerId === e.playerId);
  const selfRail: RailPlayer = self
    ? { ...self, onIr: false }
    : { playerId: e.playerId, name: e.name, position: e.position ?? "", points: 0, onIr: false, injuryStatus: e.injuryStatus ?? undefined };
  const union = [...full.filter((p) => p.playerId !== e.playerId), selfRail];
  const drop = chooseLegalForcedDrops(view, union, 1, cfg, rails, keep, new Set([e.playerId]))[0];
  if (!drop) {
    return [{ ...base, action: "stuck", drop: null, stash: null, cancel: [], reason: `${e.name} is ${status}, not IR-eligible; the active roster is full and the rails allow no drop` }];
  }
  // THE CUT WAITS FOR HIS FINAL INJURY REPORT (2026-10-14, reserve-hold.ts).
  // The cut is right and not yet due: his tag is this week's report reset,
  // and a man Out again on the final report is IR-eligible with nobody cut.
  // It gives way only to a move it blocks (2026-12-30, held-moves.ts).
  const holding = args.cutNotBefore != null && now < args.cutNotBefore;
  const yields = holding && drop.playerId !== e.playerId ? args.holdYields?.(drop) ?? null : null;
  if (args.cutNotBefore != null && holding && yields === null) {
    const cutLine = drop.playerId === e.playerId
      ? `he is himself the least valuable body (${Math.round(drop.cost)} points) and would be released`
      : `${drop.name} would go (${drop.reason})`;
    return [{ ...base, action: "hold", drop, stash: null, holdUntil: args.cutNotBefore, cancel: [], reason: `${e.name} is ${status}, not IR-eligible; the active roster is full, nobody qualifies for injured reserve and ${cutLine}; a cut is for the season and his tag is this week's report, so the cut waits for his final injury report: not before ${fmtZoned(args.cutNotBefore)}${args.holdWhy ? ` (${args.holdWhy})` : ""}` }];
  }
  if (drop.playerId === e.playerId) {
    return [{ ...base, action: "release", drop, stash: null, cancel, reason: `${e.name} is ${status}, not IR-eligible; the active roster is full and he is the least valuable body for the rest of the season (${Math.round(drop.cost)} points), so he is released rather than activated${note}` }];
  }
  return [{ ...base, action: "activate", drop, stash: null, cancel, ...(yields !== null ? { yielded: true } : {}), reason: `${e.name} is ${status}, not IR-eligible; the active roster is full, nobody qualifies for injured reserve, so ${drop.name} goes (${drop.reason})${yields !== null ? `; ${yields}` : ""}${note}` }];
}

/** How soon a locked look is repeated. The lock ends when the game in
 *  progress ends, and the slate read on the next look says so. */
export const LOCK_RETRY_MS = 10 * 60_000;
/** How long past the next look a lock still counts as the reason a man is
 *  stale on IR (currentReserveHold): the daemon's poll plus a slow pass. */
const LOCK_SLACK_MS = 5 * 60_000;
/** How long past its end a final-report hold still counts as the reason a
 *  man is stale on IR (currentReserveHold): the end is when the two looks
 *  may start, not when an intent exists. The reconciler looks every poll
 *  once the hold ends; ten minutes is about six polls, room for failed reads.
 *  2026-12-02: the hold on Walker ended 18:00 ET, the next look timed out,
 *  and the invariant paged at 18:01:42 for a move the 18:03:14 look recorded. */
export const HOLD_SLACK_MS = 10 * 60_000;

/** Per-player deferral and alert throttling. In memory: a restart simply
 *  retries once, which is harmless. */
export class ReserveDeferrals {
  private until = new Map<string, number>();
  private alerted = new Map<string, number>();
  private lockedSince = new Map<string, number>();
  private refusals = new Map<string, number>();
  private claimHeldLogged = new Map<string, number>();
  private claimSince = new Map<string, number>();
  /** When the final-report hold last looked, while its deferral stands. */
  private heldAt = new Map<string, number>();
  /** The final-report hold: look again in `ms`, or as soon as a waiver run
   *  records a blocked move newer than this look. */
  deferHold(playerId: string, now: number, ms: number): void {
    this.deferFor(playerId, now, ms);
    this.heldAt.set(playerId, now);
  }
  holdLookedAt(playerId: string): number | undefined {
    return this.heldAt.get(playerId);
  }
  /** A look found no hold: its deferral is over. */
  holdOver(playerId: string): void {
    if (this.heldAt.delete(playerId)) this.until.delete(playerId);
  }
  /** A game is in progress, so Sleeper refuses the reserve write: look again
   *  in LOCK_RETRY_MS. True on the first locked look of a stretch (the one
   *  the log names); the stretch ends with `unlocked`. */
  deferLocked(playerId: string, now: number): boolean {
    this.heldAt.delete(playerId);
    this.until.set(playerId, now + LOCK_RETRY_MS);
    this.refusals.delete(playerId);
    if (this.lockedSince.has(playerId)) return false;
    this.lockedSince.set(playerId, now);
    return true;
  }
  /** A look found no game in progress: the locked stretch is over. */
  unlocked(playerId: string): void {
    this.lockedSince.delete(playerId);
  }
  /** Nobody is stale on IR: every stretch and refusal count is over, however
   *  the man left (a hand move, a tag that changed back). */
  settled(): void {
    this.lockedSince.clear();
    this.refusals.clear();
    this.claimHeldLogged.clear();
    this.claimSince.clear();
    this.heldAt.clear();
  }
  /** He waits for a pending claim: look again in LOCK_RETRY_MS (the wait must
   *  end right after the claim processes, and a stale IR man blocks every
   *  add meanwhile), or at the wait's end when that is sooner. True when this
   *  look is the one the log names: the first of a stretch, then one an hour. */
  deferClaimHold(playerId: string, now: number, until: number): boolean {
    this.heldAt.delete(playerId);
    this.until.set(playerId, now + Math.max(60_000, Math.min(LOCK_RETRY_MS, until - now)));
    if (!this.claimSince.has(playerId)) this.claimSince.set(playerId, now);
    const last = this.claimHeldLogged.get(playerId);
    if (last !== undefined && now - last < HOUR) return false;
    this.claimHeldLogged.set(playerId, now);
    return true;
  }
  /** A look found no claim to wait for: the stretch is over. */
  claimHoldOver(playerId: string): void {
    this.claimHeldLogged.delete(playerId);
    this.claimSince.delete(playerId);
  }
  /** When this stretch of waiting for a claim began: now on its first look. */
  claimStretchStart(playerId: string, now: number): number {
    return this.claimSince.get(playerId) ?? now;
  }
  /** Sleeper refused the write as locked although the slate showed no game
   *  in progress (a kickoff between the read and the write, a feed that
   *  lags). Ten minutes, doubling to an hour while it keeps refusing, so a
   *  disagreement that lasts is not a refused write every ten minutes.
   *  Returns the instant of the next look and how many refusals in a row. */
  deferRefused(playerId: string, now: number): { retryAt: number; count: number } {
    const count = (this.refusals.get(playerId) ?? 0) + 1;
    this.refusals.set(playerId, count);
    this.heldAt.delete(playerId);
    const retryAt = now + Math.min(HOUR, LOCK_RETRY_MS * 2 ** (count - 1));
    this.until.set(playerId, retryAt);
    return { retryAt, count };
  }
  deferFor(playerId: string, now: number, ms: number): void {
    this.heldAt.delete(playerId);
    this.until.set(playerId, now + ms);
  }
  deferred(playerId: string, now: number): boolean {
    return (this.until.get(playerId) ?? 0) > now;
  }
  clear(playerId: string): void {
    this.until.delete(playerId);
    this.lockedSince.delete(playerId);
    this.refusals.delete(playerId);
    this.claimHeldLogged.delete(playerId);
    this.claimSince.delete(playerId);
    this.heldAt.delete(playerId);
  }
  /** One alert per player per day, whatever the poll interval. */
  mayAlert(playerId: string, now: number): boolean {
    const last = this.alerted.get(playerId) ?? Number.NEGATIVE_INFINITY;
    if (now - last < DAY) return false;
    this.alerted.set(playerId, now);
    return true;
  }
}
// #endregion

// #region io
let deferrals = new ReserveDeferrals();
let heldLogged = 0;
/** The stale IR man whose cut the coach is holding for his final injury
 *  report, while the hold runs. The roster-legal invariant reads it. */
let reserveHold: { playerId: string; name: string; until: number; drop: string | null; why?: "claim"; claims?: string[]; deadline?: number } | null = null;
/** The stale IR man the reconciler could not write for on its last look
 *  because a game was in progress, until just past its next look. A chosen
 *  state like the hold: Sleeper takes no reserve write from anyone then. */
let reserveLock: { playerId: string; name: string; until: number } | null = null;
/** `why` absent: the final-report hold. "lock": a game is in progress.
 *  "claim" (2026-12-09): a free seat is held for a pending no-drop claim and
 *  he waits for it to process; `claims` names its adds. A claim hold's
 *  `until` is the reconciler's next look (like the lock hold's), so a
 *  reconciler that stopped looking shows as a fault; `deadline` is where the
 *  wait ends. */
export interface ReserveHoldState { playerId: string; name: string; until: number; drop: string | null; why?: "lock" | "claim"; claims?: string[]; deadline?: number }
export function currentReserveHold(now = Date.now()): ReserveHoldState | null {
  if (reserveHold && reserveHold.until > now) return reserveHold;
  if (reserveLock && reserveLock.until > now) return { ...reserveLock, drop: null, why: "lock" };
  // Past its end, inside the slack: the paging view only. `until` stays the
  // report's time; the reconciler's own decision never reads this.
  if (reserveHold && reserveHold.until + HOLD_SLACK_MS > now) return reserveHold;
  return null;
}
/** Forget every in-memory hold, lock and deferral, as a restart does. */
export function resetReserveState(): void {
  deferrals = new ReserveDeferrals();
  heldLogged = 0;
  reserveHold = null;
  reserveLock = null;
}
/** The IR activations recorded for a second look and not yet confirmed
 *  (drop-intent.ts: two looks MIN_AGE_MS apart, forgotten after MAX_AGE_MS).
 *  The roster-legal invariant reads it: a stale IR man whose move is between
 *  its two looks is handled, not a fault. 2026-10-15 13:20 ET Hurts flipped
 *  Out, the hold on Smith's cut gave way to "move Hurts to injured reserve
 *  and activate Smith" (nobody cut), and the invariant paged on Smith at
 *  13:28 with the confirming look 22 minutes away: the hold had cleared, and
 *  the intent was invisible to it. Read from the store on disk, so a
 *  restart between the looks changes nothing. */
export const RESERVE_INTENT_PREFIX = "ir-activate:";
export interface ReserveIntent { key: string; playerId: string; firstSeen: number; note: string }
export function currentReserveIntents(now = Date.now(), store: DropIntentStore = new DropIntentStore()): ReserveIntent[] {
  return store.all()
    .filter((i) => i.key.startsWith(RESERVE_INTENT_PREFIX) && decideIntent(i, now).action !== "record")
    .map((i) => ({ key: i.key, playerId: i.key.slice(RESERVE_INTENT_PREFIX.length).split(":")[0] ?? "", firstSeen: i.firstSeen, note: i.note }));
}

/** Every read and write a pass makes, so a replay test can run the pass
 *  itself over a captured league and slate (reserve-lock.replay.test.ts).
 *  The daemon uses LIVE_IO. */
export interface ReserveIo {
  league(): Promise<Pick<League, "settings" | "roster_positions" | "scoring_settings">>;
  rosterView(): Promise<RosterView>;
  nflState(): Promise<Pick<NflState, "week" | "season">>;
  weekSchedule(season: string, week: number): Promise<ScheduleGame[]>;
  snapshot(): Promise<{ ourRosterId: number; rosterOf: Map<number, RailPlayer[]>; playerById: Map<string, RailPlayer> }>;
  scheduleContext(): Promise<Partial<FairnessConfig>>;
  currentStarters(gql: Gql, week: number): Promise<string[]>;
  pendingClaimPlayers: typeof pendingClaimPlayers;
  loadStartableThisWeek: typeof loadStartableThisWeek;
  dropPlayers(gql: Gql, playerIds: string[], via: string): Promise<unknown>;
  updateReserve(gql: Gql, reserve: string[]): Promise<string[]>;
  cancelWaiverClaim(gql: Gql, transactionId: string, leg: number): Promise<string>;
  /** Sleeper's refusals of a move to IR as locked in this season and week
   *  (claim-lock.ts), as player ids. Only the waiver run's single-man stash
   *  write notes one; this write is two moves in one and a refusal cannot be
   *  pinned on the stash man. */
  stashRefusals(season: string, week: number): string[];
  freezeState: typeof freezeState;
  logEvent: typeof logEvent;
  sendAlert(title: string, message: string): Promise<void>;
  /** What the last held waiver run could have written (held-moves.ts). */
  heldMoves?(): HeldMoves | null;
  /** The waiver run again, for the second look at a yielded hold. The daemon
   *  injects it; without it the old record never confirms and the hold
   *  stands. */
  replanHeld?(record: HeldMoves): Promise<number>;
  /** This week's points, for the cut man's lineup role. */
  loadWeekFacts?: typeof loadWeekFacts;
}
const LIVE_IO: Required<ReserveIo> = {
  league: () => sleeper.league(config.leagueId),
  rosterView: () => myRosterView(),
  nflState: () => sleeper.nflState(),
  weekSchedule,
  snapshot,
  scheduleContext: () => scheduleContext(null),
  currentStarters: (gql, week) => currentStarters(gql, week, []),
  pendingClaimPlayers,
  loadStartableThisWeek,
  dropPlayers: (gql, playerIds, via) => dropPlayers(gql, playerIds, config.rosterId, config.leagueId, via),
  updateReserve: (gql, reserve) => updateReserve(gql, reserve, config.rosterId, config.leagueId),
  cancelWaiverClaim: (gql, transactionId, leg) => cancelWaiverClaim(gql, transactionId, leg),
  stashRefusals,
  freezeState,
  logEvent,
  sendAlert: (title, message) => sendAlert(title, message),
  heldMoves: () => loadHeldMoves(),
  replanHeld: async () => -1,
  loadWeekFacts,
};

/** Cancel the claims the plan left without a seat. After the roster move, so
 *  legality never waits on this write; a cancel that fails costs nothing
 *  (Sleeper fails a no-drop claim into a full roster on its own) and is
 *  logged so the review sees it. */
async function cancelHeldClaims(gql: Gql, plan: ReserveDecision, io: ReserveIo): Promise<void> {
  for (const c of plan.cancel) {
    const who = c.names.join(" + ");
    try {
      const status = await io.cancelWaiverClaim(gql, c.transactionId, c.leg);
      io.logEvent("coach", "claim-cancelled", `Waiver claim for ${who} cancelled: no seat once ${plan.name} is off injured reserve.`, { transactionId: c.transactionId, leg: c.leg, adds: c.adds, value: c.value, status, player: plan.playerId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const known = noteCancelRefused(c.transactionId, c.adds, msg);
      io.logEvent("coach", "claim-cancel-failed", `Could not cancel the waiver claim for ${who}: ${msg}. It has no seat; if it is still pending it fails at processing.`, { transactionId: c.transactionId, leg: c.leg, adds: c.adds, player: plan.playerId, preClear: known });
    }
  }
}

export interface ReserveDeps {
  gql: Gql;
  tokenReady: () => Promise<boolean>;
  now?: number;
  /** Injected for tests; defaults to the live reads. */
  view?: RosterView;
  intents?: DropIntentStore;
  io?: Partial<ReserveIo>;
}

/** One pass. Returns the decision acted on, or null when there was nothing to
 *  do or the work was deferred. Never throws for a Sleeper refusal. */
export async function reconcileReserve(deps: ReserveDeps): Promise<ReserveDecision | null> {
  return reservePass(deps, null);
}

/** The waiver run made again for this pass: its exit code and the time of
 *  the record it was to replace. */
interface Replan { code: number; before: number }

/** `replanned`: set when the waiver run has just been run again for this
 *  pass, which reads everything afresh. */
async function reservePass(deps: ReserveDeps, replanned: Replan | null): Promise<ReserveDecision | null> {
  const now = deps.now ?? Date.now();
  const io: Required<ReserveIo> = { ...LIVE_IO, ...deps.io };
  const { logEvent, sendAlert } = io;
  const league = await io.league();
  const view = deps.view ?? (await io.rosterView());
  const stale = staleReserve(view, league.settings);
  const first = stale[0];
  if (!first) { reserveHold = null; reserveLock = null; deferrals.settled(); return null; }
  if (!replanned && deferrals.deferred(first.playerId, now)) {
    const looked = deferrals.holdLookedAt(first.playerId);
    if (looked === undefined || !((io.heldMoves()?.at ?? 0) > looked)) return null;
  }

  const froze = io.freezeState();
  if (froze.frozen) {
    if (now - heldLogged > HOUR) {
      heldLogged = now;
      logEvent("coach", "ir-activate-held", `${first.name} needs to come off IR but writes are frozen: ${froze.reason}`, { player: first.playerId });
    }
    return null;
  }
  if (!(await deps.tokenReady())) return null;

  const state = await io.nflState();
  const week = Math.max(1, state.week || 1);
  // One read of the week's slate: the lock (a game in progress) and the
  // hold (his team's kickoff) come from the same list. A failed read is not
  // a lock: proceed and let the write decide.
  const schedule = await io.weekSchedule(state.season || config.season, week).catch(() => null);
  // Sleeper refuses reserve writes while a game is in progress, and only
  // then. The decision below is made all the same (the hold, the two looks);
  // only the writes wait, checked before anyone is dropped so a lock never
  // costs a player for nothing. A row still "in progress" six hours past
  // its kickoff is a status the feed never showed before, not a lock: the
  // write decides, and a refusal backs off (deferRefused).
  const live = gamesInProgress(schedule ?? [], now);
  const locked = live.length > 0;
  if (locked) reserveLock = { playerId: first.playerId, name: first.name, until: now + LOCK_RETRY_MS + LOCK_SLACK_MS };
  else { reserveLock = null; deferrals.unlocked(first.playerId); }

  // What a held waiver run could have written, and the second look at a hold
  // that gave way to it: before the confirming pass the run plans again, and
  // then everything here is read afresh (2026-12-30).
  const season = state.season || config.season;
  const intents = deps.intents ?? new DropIntentStore();
  const report = schedule ? forcedCutNotBefore(first.team, schedule) : null;
  const record = io.heldMoves();
  const blocked = record && record.season === season && record.week === week && record.stale.includes(first.playerId) ? record : null;
  // The oldest a record may be to confirm a due cut: written after look 1,
  // and within FRESH_MS of this write. With a game on nothing is written and
  // the confirmed decision stands on any record after look 1.
  const confirmsAfter = (firstSeen: number): number => (locked ? firstSeen : Math.max(firstSeen, now - FRESH_MS));
  if (!replanned && blocked && report && now < report.until) {
    const due = intents.all().find((i) => i.key.startsWith(`${RESERVE_INTENT_PREFIX}${first.playerId}:activate:`) && decideIntent(i, now).action === "go");
    if (due && blocked.at <= confirmsAfter(due.firstSeen)) {
      const code = await io.replanHeld(blocked).catch((e) => { console.error(`[reserve] the held waiver run could not be run again: ${e instanceof Error ? e.message : String(e)}`); return -1; });
      return reservePass(deps, { code, before: blocked.at });
    }
  }

  const cap = activeCapacity(league.roster_positions);
  // Everything the cut must respect, read now: this week's starters (the
  // matchup leg), the drop side and slot needs of our pending claims, and
  // every player's rest-of-season value with live injury status.
  const snap = await io.snapshot();
  const railRoster = snap.rosterOf.get(snap.ourRosterId) ?? [];
  const cfg: FairnessConfig = { ...DEFAULT_FAIRNESS, ...(await io.scheduleContext()) };
  const startersRead = await io.currentStarters(deps.gql, week).catch(() => null);
  const starters = startersRead ?? [];
  // Names as the RAIL roster spells them (a defense is "SEA" there and
  // "Seattle Seahawks" in the view), since the chooser matches on rail names.
  const nameOf = new Map(railRoster.map((p) => [p.playerId ?? "", p.name]));
  const keep = starters.map((id) => nameOf.get(id)).filter((n): n is string => !!n);
  // `pending.drops` is every committed man: a claim's drop and a leg we
  // give in a live trade (pending-claims.ts, 2026-11-09); neither is the
  // cut for a seat nor a body who can fill a starter's slot.
  // A failed read is not "no claim": the free seat may be one's, and he waits
  // for a read (planReserveActivation claimsUnread, 2026-12-09).
  const pending = await io.pendingClaimPlayers(deps.gql, week).catch(() => ({ ...NO_PENDING, unread: true }));
  const rails = railsWithPendingDrops(DEFAULT_FAIRNESS.rails, railRoster, pending);
  // Our no-drop claims, each at the best rest-of-season value among its
  // adds: the ONE value, so the rental (a defense at 71) yields before the
  // season body (a back at 137).
  const heldClaims: HeldClaim[] = pending.claims.filter((c) => c.seats > 0).map((c) => ({
    ...c,
    value: Math.max(0, ...c.adds.map((id) => snap.playerById.get(id)?.points ?? 0)),
    names: c.adds.map((id) => snap.playerById.get(id)?.name ?? id),
  }));
  // Who can take a starting slot this week, for the starter the cut keeps.
  const startable = await io.loadStartableThisWeek(state.season || config.season, week, league.scoring_settings, now);
  const pendingDrops = new Set<string>(pending.drops);
  const canFill = (body: RailPlayer, starter: RailPlayer): boolean => startable(body, starter) && !pendingDrops.has(body.playerId ?? "");
  // The hold: his final injury report (reserve-hold.ts). With the slate
  // unreadable the report's time is unknown, so a cut waits an hour for a
  // read that has it; the stash and the free seat go regardless.
  const cutNotBefore = schedule ? report?.until ?? null : now + HOUR;
  const holdWhy = schedule ? undefined : "this week's schedule could not be read, so when his final report is due is unknown";
  // The men whose own kickoff this week locks them out of IR (rules.ts
  // reserveLockedAtKickoff), from the slate read above (unreadable: nobody),
  // and the ones Sleeper already refused this NFL week. Named as the rail
  // roster spells them.
  const stashLocked = kickoffLockedNames(view.active.map((a) => ({ name: nameOf.get(a.playerId) ?? a.name, team: a.team })), schedule, now);
  for (const id of io.stashRefusals(season, week)) { const n = nameOf.get(id); if (n) stashLocked.add(n); }
  // The wait for a pending claim ends before our next game; an unreadable
  // slate or none of our teams left on it waits an hour and reads again
  // (reserve-hold.ts claimHoldUntil).
  // Slate unreadable: an hour on every look would never end, so the stretch
  // is capped (CLAIM_HOLD_UNREAD_MAX_MS). A readable slate with none of our
  // teams left stays rolling: correct on Monday night and Tuesday.
  const ourTeams = [...view.active, ...view.reserve].map((e) => e.team);
  const claimHoldUntil = schedule
    ? claimSeatDeadline(schedule, ourTeams, now) ?? now + HOUR
    : Math.min(now + HOUR, deferrals.claimStretchStart(first.playerId, now) + CLAIM_HOLD_UNREAD_MAX_MS);
  // Whether that hold gives way. Never with the slate unread (when it ends
  // is unknown) or the claims unread (the cut may be a claim's drop).
  const facts = blocked && report && blocked.moves.some((m) => m.weekGain > 0) ? await io.loadWeekFacts(season, week, league.scoring_settings, now) : null;
  const holdYields = blocked && report && pending.unread !== true
    ? (drop: LegalDrop): string | null => {
      const intent = intents.get(`${RESERVE_INTENT_PREFIX}${first.playerId}:activate:${drop.playerId}`);
      const role: LineupRole = lineupRole({ cutId: drop.playerId, starters: startersRead, active: view.active, returningId: first.playerId, known: facts?.known === true, points: (p, team) => facts?.points(p, team) ?? 0 });
      return holdYield({ record: blocked, season, week, staleId: first.playerId, drop, now, holdUntil: report.until, role, after: intent && decideIntent(intent, now).action === "go" ? confirmsAfter(intent.firstSeen) : null });
    }
    : undefined;
  const plan = planReserveActivation({ view, settings: league.settings, cap, railRoster, cfg, rails, keep, heldClaims, canFill, cutNotBefore, now, holdWhy, holdYields, stashLocked, returnerKickoff: schedule ? report?.kickoff ?? null : undefined, claimHoldUntil, claimsUnread: pending.unread === true })[0];
  if (!plan) return null;

  const prefix = `${RESERVE_INTENT_PREFIX}${plan.playerId}:`;
  if (plan.action === "hold") {
    const until = plan.holdUntil ?? now + HOUR;
    // A held cut has no live intent: the two looks start when the hold ends.
    intents.forget(prefix);
    if (plan.holdFor === "claim") {
      // The wait for a pending claim (2026-12-09): nothing is written, nothing
      // is cancelled. Looked at again in ten minutes, so the activation or the
      // full-roster path follows the claim's outcome at once; logged on the
      // first look of the stretch and then once an hour.
      const waits = plan.waitsFor ?? [];
      reserveHold = { playerId: plan.playerId, name: plan.name, until: Math.min(until, now + LOCK_RETRY_MS), deadline: until, drop: null, why: "claim", claims: waits.flatMap((c) => c.names) };
      if (deferrals.deferClaimHold(plan.playerId, now, until)) {
        logEvent("coach", "ir-activate-held", `${plan.name} stays on injured reserve for now: ${plan.reason}`, { player: plan.playerId, until, drop: null, action: "hold", why: "claim", claims: waits.map((c) => ({ transactionId: c.transactionId, adds: c.adds })) });
      }
      return plan;
    }
    deferrals.claimHoldOver(plan.playerId);
    reserveHold = { playerId: plan.playerId, name: plan.name, until, drop: plan.drop?.playerId ?? null };
    const again = !replanned ? ""
      : replanned.code !== 0 ? `; the run to plan the blocked move again failed (exit ${replanned.code})`
      : !blocked || blocked.at <= replanned.before ? "; the run to plan the blocked move again failed (no new record)"
      : "; planned again, and the fresh plan no longer ends the hold";
    logEvent("coach", "ir-activate-held", `${plan.name} stays on injured reserve for now: ${plan.reason}${again}`, { player: plan.playerId, until, drop: plan.drop?.playerId ?? null, action: "hold" });
    // Look again within the hour (a tag can change: Out again means no cut
    // at all, a bench man Out means a stash), and at the hold's end.
    const gap = Math.max(60_000, Math.min(HOUR, until - now));
    if (plan.drop) deferrals.deferHold(plan.playerId, now, gap);
    else deferrals.deferFor(plan.playerId, now, gap);
    return plan;
  }
  reserveHold = null;
  deferrals.holdOver(plan.playerId);
  deferrals.claimHoldOver(plan.playerId);

  if (plan.action === "stuck") {
    logEvent("coach", "ir-activate-stuck", plan.reason, { player: plan.playerId });
    if (deferrals.mayAlert(plan.playerId, now)) {
      await sendAlert("Player stuck on IR", `${plan.reason}. Free a slot in Sleeper.`).catch(() => {});
    }
    deferrals.deferFor(plan.playerId, now, HOUR);
    return plan;
  }

  // Two looks before a move that costs a player (a cut) or moves one to IR
  // (a stash): the same decision from fresh data at least MIN_AGE_MS apart.
  // Nothing about an illegal roster is urgent at this resolution, and every
  // one of this month's bad drops was a single read. A tag that changes
  // between looks (the stash listed Questionable, the cut no longer cheapest)
  // restarts the decision under the same prefix.
  const twoLooks = async (key: string, would: string, meta: Record<string, unknown>): Promise<boolean> => {
    const restarts = intents.settle(prefix, key, now);
    const gate = decideIntent(intents.get(key), now);
    if (gate.action === "record") {
      intents.put({ key, firstSeen: now, note: plan.reason });
      logEvent("coach", "ir-activate-intent", `Would ${would} ${plan.name}; confirming on a later look. ${plan.reason}`, { player: plan.playerId, ...meta, restarts });
      if (restarts >= 3) {
        // The decision keeps changing between looks, so nothing ever confirms
        // and the roster stays illegal. That needs eyes, not more patience.
        logEvent("coach", "ir-activate-stuck", `${plan.name}: the decision has changed ${restarts} times without confirming; the roster stays illegal`, { player: plan.playerId, restarts });
        if (deferrals.mayAlert(plan.playerId, now)) await sendAlert("IR activation cannot settle", `${plan.name}: the decision keeps changing (${restarts} restarts). ${plan.reason}`).catch(() => {});
      }
      return false;
    }
    return gate.action !== "wait";
  };
  if (plan.stash) {
    if (!(await twoLooks(`${prefix}stash:${plan.stash.playerId}`, `move ${plan.stash.name} to injured reserve and activate`, { stash: plan.stash.playerId, action: "stash" }))) return null;
  } else if (!plan.drop) {
    // A seat is free, so no cut: any drop or stash recorded for him on an
    // earlier look (a seat that was held then) is moot.
    intents.forget(prefix);
  } else {
    if (!(await twoLooks(`${prefix}${plan.action}:${plan.drop.playerId}`, plan.action === "release" ? "release" : `drop ${plan.drop.name} and activate`, { drop: plan.drop.playerId, action: plan.action, ...(plan.yielded ? { yield: true } : {}) }))) return null;
  }

  // The move is decided and confirmed; a game in progress holds only the
  // write. The intent stays on disk (the invariant and the boot canary read
  // it), the next look is in ten minutes, and the first one that finds no
  // game in progress writes. One log line per locked stretch.
  const waitForGame = (on: ScheduleGame[]): null => {
    reserveLock = { playerId: plan.playerId, name: plan.name, until: now + LOCK_RETRY_MS + LOCK_SLACK_MS };
    if (deferrals.deferLocked(plan.playerId, now)) {
      logEvent("coach", "ir-activate-deferred", `${plan.name} needs to come off IR; ${on.map((g) => `${g.away}@${g.home}`).join(", ")} in progress and Sleeper locks reserve until no game is. Looking again every ${LOCK_RETRY_MS / 60_000} minutes.`, { player: plan.playerId, week, inProgress: on.map((g) => g.gameId), retryAt: now + LOCK_RETRY_MS });
    }
    return null;
  };
  if (locked) return waitForGame(live);

  if (plan.drop) {
    // The slate was read before the plan's own reads; a game that kicked
    // off since would take the drop and refuse the reserve write. Read it
    // again right before the one write that cannot be taken back.
    const fresh = await io.weekSchedule(state.season || config.season, week).catch(() => null);
    const since = gamesInProgress(fresh ?? [], now);
    if (since.length) return waitForGame(since);
    const via = plan.action === "release" ? "ir-release" : "ir-activate";
    try {
      await io.dropPlayers(deps.gql, [plan.drop.playerId], via);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DropRefused) {
        logEvent("coach", "ir-activate-deferred", `Drop of ${plan.drop.name} for ${plan.name} refused by the breaker: ${err.verdict.reason}`, { player: plan.playerId, drop: plan.drop.playerId });
        return null;
      }
      logEvent("coach", "ir-activate-failed", `Could not drop ${plan.drop.name} for ${plan.name}: ${msg}`, { player: plan.playerId, drop: plan.drop.playerId });
      if (deferrals.mayAlert(plan.playerId, now)) await sendAlert("IR activation failed", `${plan.reason}. The drop failed: ${msg}`).catch(() => {});
      deferrals.deferFor(plan.playerId, now, HOUR);
      return null;
    }
    intents.forget(prefix);
    if (plan.action === "release") {
      const after = await io.rosterView();
      if (after.ownedIds.has(plan.playerId)) {
        logEvent("coach", "ir-activate-failed", `Released ${plan.name} but he is still on the roster after read-back`, { player: plan.playerId });
        deferrals.deferFor(plan.playerId, now, HOUR);
        return null;
      }
      logEvent("coach", "ir-released", `${plan.name} released from injured reserve. ${plan.reason}.`, { player: plan.playerId, injuryStatus: plan.injuryStatus, reserve: after.reserve.map((e) => e.playerId), active: after.active.length });
      deferrals.clear(plan.playerId);
      await cancelHeldClaims(deps.gql, plan, io);
      return plan;
    }
  }

  let activated = false;
  try {
    // One write: the returning man off, the stash (if any) on. Sleeper
    // validates the list it is handed, so a stash it refuses fails the whole
    // write and nothing moves; the activation is never made alone on a full
    // roster, which would leave it over the cap.
    const back = await io.updateReserve(deps.gql, plan.reserveAfter);
    if (back.includes(plan.playerId)) throw new Error(`write echoed ${plan.playerId} still on reserve`);
    if (plan.stash && !back.includes(plan.stash.playerId)) throw new Error(`write echoed without ${plan.stash.name} on reserve: the roster is over the cap and the over-cap reconciler will cut`);
    // The write is done: the intent has served, whatever the read-back says.
    if (plan.stash) intents.forget(prefix);
    const after = await io.rosterView();
    if (after.reserveIds.has(plan.playerId)) throw new Error(`read-back still has ${plan.name} on reserve`);
    if (plan.stash && !after.reserveIds.has(plan.stash.playerId)) throw new Error(`read-back has ${plan.stash.name} off reserve: the roster is over the cap and the over-cap reconciler will cut`);
    logEvent("coach", "ir-activated", `${plan.name} taken off injured reserve${plan.stash ? `; ${plan.stash.name} moved to injured reserve in his place` : ""}. ${plan.reason}.`, {
      player: plan.playerId, injuryStatus: plan.injuryStatus, drop: plan.drop ? { playerId: plan.drop.playerId, name: plan.drop.name, cost: plan.drop.cost } : null,
      stash: plan.stash, ...(plan.yielded ? { yield: true } : {}),
      reserve: after.reserve.map((e) => e.playerId), active: after.active.length,
      cancel: plan.cancel.map((c) => ({ transactionId: c.transactionId, adds: c.adds, value: c.value })),
    });
    deferrals.clear(plan.playerId);
    activated = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (RESERVE_LOCKED_RE.test(msg)) {
      // The slate showed no game in progress and Sleeper says one is: a
      // kickoff between the read and the write, or a feed that lags. The
      // next look reads the slate again. The first refusal is a lock like
      // any other; one that repeats is left for the invariant to say.
      const { retryAt, count } = deferrals.deferRefused(plan.playerId, now);
      if (count === 1) reserveLock = { playerId: plan.playerId, name: plan.name, until: retryAt + LOCK_SLACK_MS };
      logEvent("coach", "ir-activate-deferred", `${plan.name}: Sleeper refused the reserve write as locked for a game though the slate showed none in progress. Looking again ${fmtZoned(retryAt)}.`, { player: plan.playerId, week, retryAt, refusals: count });
      return null;
    }
    logEvent("coach", "ir-activate-failed", `Could not take ${plan.name} off IR: ${msg}`, { player: plan.playerId });
    if (deferrals.mayAlert(plan.playerId, now)) await sendAlert("IR activation failed", `${plan.name} is ${plan.injuryStatus ?? "healthy"} and stuck on IR: ${msg}`).catch(() => {});
    deferrals.deferFor(plan.playerId, now, HOUR);
    return null;
  }
  // After the verified write and outside its try: a cancel that throws must
  // never relabel a done activation as a failure.
  await cancelHeldClaims(deps.gql, plan, io);
  return activated ? plan : null;
}
// #endregion

// #region season over
/** Our IR players whose season is over by a team or doctor report
 *  (value.ts seasonOver, from data/injury-report.ts). Pure. */
export function planSeasonOverRelease(view: RosterView, railRoster: RailPlayer[]): RailPlayer[] {
  return railRoster.filter((p) => p.playerId && view.reserveIds.has(p.playerId) && p.seasonOver === true);
}

/** Filip, 2026-11-16: Jalen Hurts held an IR seat for weeks after a
 *  season-ending blood-clot diagnosis because nothing ever released an IR
 *  player or read why he was hurt. One release per pass, through the
 *  two-look gate and the drop breaker. */
export async function releaseSeasonOver(deps: ReserveDeps): Promise<RailPlayer | null> {
  const now = deps.now ?? Date.now();
  const view = deps.view ?? (await myRosterView());
  if (!view.reserve.length) return null;
  if (freezeState().frozen) return null;
  if (!(await deps.tokenReady())) return null;
  const snap = await snapshot();
  const target = planSeasonOverRelease(view, snap.rosterOf.get(snap.ourRosterId) ?? [])[0];
  if (!target?.playerId) return null;
  const intents = deps.intents ?? new DropIntentStore();
  const key = `season-over:${target.playerId}`;
  const gate = decideIntent(intents.get(key), now);
  if (gate.action === "record") {
    intents.put({ key, firstSeen: now, note: `release ${target.name}` });
    logEvent("coach", "season-over-intent", `${target.name} is out for the season by a team or doctor report and holds an IR seat; releasing him on the next look.`, { player: target.playerId });
    return null;
  }
  if (gate.action === "wait") return null;
  try {
    await dropPlayers(deps.gql, [target.playerId], config.rosterId, config.leagueId, "ir-release");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof DropRefused) {
      logEvent("coach", "season-over-deferred", `Release of ${target.name} deferred by the breaker: ${err.verdict.reason}`, { player: target.playerId });
      return null;
    }
    logEvent("coach", "season-over-failed", `Could not release ${target.name}: ${msg}`, { player: target.playerId });
    return null;
  }
  intents.delete(key);
  const after = await myRosterView();
  if (after.ownedIds.has(target.playerId)) {
    logEvent("coach", "season-over-failed", `Released ${target.name} but he is still on the roster after read-back`, { player: target.playerId });
    return null;
  }
  logEvent("coach", "season-over-released", `Released ${target.name}: out for the season, his IR seat is free.`, { player: target.playerId, reserve: after.reserve.map((e) => e.playerId) });
  return target;
}
// #endregion
