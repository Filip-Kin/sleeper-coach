// Sleeper's rules, encoded once, each with a test that pins it.
//
// Every one of these was learned from a production incident where the coach
// had ASSUMED the rule instead of encoding it. The audit of 2026-09-23 found
// the same rule written five different ways in five files. This file is the
// only place a Sleeper rule lives; a module that needs one imports it, and a
// new rule gets a row here and a test before any code depends on it.

import type { League, Roster } from "./types.ts";
import type { RosterView, RosterEntry } from "../analysis/roster-view.ts";

export type Settings = League["settings"];

// #region injured reserve
/** Statuses this league allows on IR. IR and PUP always; the rest are the
 *  commissioner's reserve_allow_* flags. This league: OUT, SUS, COV. Questionable
 *  and Doubtful are weekly game states and are NOT eligible, which is how a
 *  stash that improves invalidates the whole roster. */
export function irEligibleSet(s: Settings): Set<string> {
  const set = new Set<string>(["IR", "PUP"]);
  if (s.reserve_allow_out) set.add("OUT");
  if (s.reserve_allow_doubtful) set.add("DOUBTFUL");
  if (s.reserve_allow_sus) set.add("SUS");
  if (s.reserve_allow_cov) set.add("COV");
  if (s.reserve_allow_na) set.add("NA");
  if (s.reserve_allow_dnr) set.add("DNR");
  return set;
}
export function irEligible(status: string | null | undefined, s: Settings): boolean {
  return irEligibleSet(s).has((status ?? "").trim().toUpperCase());
}
/** Players parked on IR who no longer qualify. Sleeper treats the roster as
 *  invalid while any exist and refuses every lineup write. */
export function staleReserve(view: Pick<RosterView, "reserve">, s: Settings): RosterEntry[] {
  return view.reserve.filter((e) => !irEligible(e.injuryStatus, s));
}
export function irSlots(league: Pick<League, "settings" | "roster_positions">): number {
  return league.settings.reserve_slots ?? league.roster_positions.filter((p) => p === "IR").length;
}
/** A row of the scores feed that is not a game anybody plays. On 2026-10-06
 *  the week-6 slate carried SEA@DAL, Thursday 20:15, status "canceled", next
 *  to the real SEA@DEN and DAL@GB. Read as a game it kicks Dallas off three
 *  days early (waiver status, lineup locks), is "in progress" all week (the
 *  reserve lock) and never completes (the weekly review). Every reader of
 *  the feed drops such a row. */
export function gameOff(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return s === "canceled" || s === "cancelled" || s === "postponed";
}
/** No game lasts this long. Past it a row the feed still shows as neither
 *  waiting nor over is a row with a status this code does not know (the
 *  feed's values are undocumented; `pre_game` and `complete` are the two
 *  seen), not a game that locks anything. */
export const MAX_GAME_MS = 6 * 3_600_000;
/** The games being played right now: neither waiting to start, nor over,
 *  nor off. With `now`, a row more than MAX_GAME_MS past its kickoff is not
 *  one: an unknown status must not read as a game in progress for ever. */
export function gamesInProgress<G extends { status: string; startTime?: number }>(games: G[], now?: number): G[] {
  return games.filter((g) => !gameOff(g.status) && g.status !== "pre_game" && g.status !== "complete"
    && (now === undefined || !(Number(g.startTime) > 0) || now < Number(g.startTime) + MAX_GAME_MS));
}
/** The slate is idle by the clock as well as by status: the list is not
 *  empty and no real game has a kickoff in (now - MAX_GAME_MS, now + 10 min].
 *  The feed's status lags the field (a game kicked off five minutes ago can
 *  still read "pre_game"), so a refusal as locked is about the man, and may
 *  be stored for the week, only when no game could be in progress by its
 *  kickoff time either. A row the feed shows as off (gameOff) is no game. */
export function slateIdleByClock(games: readonly { startTime?: number; status?: string }[], now: number): boolean {
  if (!games.length) return false;
  return !games.some((g) => !gameOff(g.status) && Number(g.startTime) > 0 && Number(g.startTime) > now - MAX_GAME_MS && Number(g.startTime) <= now + 10 * 60_000);
}
/** The slate-wide lock on every reserve write. Sleeper refuses
 *  roster_update_reserve while a game is in progress ("must wait until this
 *  week's games are complete"), and between two games of the same week it
 *  takes the write (activations logged Thu 10-15 13:51 before that night's
 *  game, Sat 11-14 16:41 between Thursday's and Sunday's). A refusal of this
 *  kind is over when the game in progress is, not when the week is. It was
 *  learned from activations (IR to active) and still gates every reserve
 *  write. It is NOT the whole rule for the direction TO reserve: a man whose
 *  own game has kicked off is refused after the slate is idle too
 *  (reserveLockedAtKickoff below). `reserveWritable` answers the slate lock
 *  only. */
export function reserveWritable(games: { status: string }[]): boolean {
  return gamesInProgress(games).length === 0;
}
/** The second, separate lock, for the direction TO reserve: a man whose own
 *  team's game this week has kicked off cannot be moved to injured reserve
 *  until the NFL week rolls over, whatever the slate is doing. Mon 12-07 15:16
 *  ET the engine planned "add Charbonnet, stash Jayden Daniels" with no game
 *  in progress (Sunday's slate complete, Monday's at 20:15) and Sleeper
 *  refused: WAS had played Sunday 13:00, and Daniels was hurt in it. The
 *  stash was accepted by hand Tue 12-08 09:22, in week 14. Every stash the
 *  bot has written was before its man's kickoff that week: DeVonta Smith
 *  Fri 10-09 (PHI Sun), Hurts Thu 10-15 (before Thursday's game), Smith Sat
 *  11-14 (before Sunday), McConkey Mon 11-16 13:13 (LAC at BAL Mon 20:15),
 *  Walker Fri 11-20 (SEA bye), Dike Sat 12-05 (before Sunday).
 *
 *  `games` is the schedule of the NFL week as it is now, so the lock lifts
 *  when the week does. A team with no game this week is not locked (Walker
 *  went on IR on a bye). The test is the team's kickoff, not "he played a
 *  snap": a man Out all week after his team's game has no case yet, and the
 *  kickoff fails closed. A row the feed shows as off (gameOff) is no game.
 *  The write-time refusal (league/claim-lock.ts noteStashRefused) is the last
 *  word when this is wrong about a man. */
export function reserveLockedAtKickoff(
  team: string | null | undefined,
  games: readonly { away: string; home: string; startTime: number; status?: string }[],
  now: number,
): boolean {
  if (!team) return false;
  return games.some((g) => (g.away === team || g.home === team) && !gameOff(g.status) && g.startTime > 0 && g.startTime <= now);
}
/** The names among `men` that reserveLockedAtKickoff locks. With no schedule
 *  (`games` null: unreadable) nobody is locked by kickoff: a stash path wrongly
 *  missing would become a season cut, and the refused write decides. */
export function kickoffLockedNames(
  men: readonly { name: string; team?: string | null }[],
  games: readonly { away: string; home: string; startTime: number; status?: string }[] | null,
  now: number,
): Set<string> {
  const out = new Set<string>();
  if (!games) return out;
  for (const m of men) if (reserveLockedAtKickoff(m.team, games, now)) out.add(m.name);
  return out;
}
export const RESERVE_LOCKED_RE = /games are complete/i;
export const RESERVE_INELIGIBLE_RE = /no longer IR eligible/i;
// #endregion

// #region roster legality
export interface Legality { ok: boolean; overBy: number; staleIr: string[]; reserveNotOwned: string[] }
export function rosterLegal(view: RosterView, capacity: number, s: Settings): Legality {
  const overBy = Math.max(0, view.active.length - capacity);
  const staleIr = staleReserve(view, s).map((e) => e.name);
  const reserveNotOwned = [...view.reserveIds].filter((id) => !view.ownedIds.has(id));
  return { ok: overBy === 0 && staleIr.length === 0 && reserveNotOwned.length === 0, overBy, staleIr, reserveNotOwned };
}
// #endregion

// #region transactions
/** A trade changes what anyone holds only when every roster in it has said
 *  yes. The proposer is a consenter from the moment the offer is sent, so a
 *  lone consenter means nobody else has agreed. */
export function tradeInFlight(t: { roster_ids?: number[] | null; consenter_ids?: number[] | null }): boolean {
  const rosters = t.roster_ids ?? [];
  const consenters = new Set(t.consenter_ids ?? []);
  return rosters.length > 0 && rosters.every((r) => consenters.has(r));
}
export const TX_DEAD = new Set(["rejected", "failed", "expired", "cancelled", "canceled"]);
/** An offer that Sleeper reports dead, or that has passed the expiry we set
 *  when proposing it (settings.expires_at, seconds). */
export function tradeDead(t: { status?: string | null; settings?: { expires_at?: number | null } | null }, nowMs: number): boolean {
  if (TX_DEAD.has(String(t.status ?? "").toLowerCase())) return true;
  const exp = t.settings?.expires_at;
  return typeof exp === "number" && exp > 0 && exp * 1000 < nowMs;
}
/** How long an offer we send stays open (settings.expires_at on propose_trade). */
export const OFFER_TTL_DAYS = 3;
/** A trade of ours that still binds its legs: not dead by status, and not
 *  past its expiry. An offer with no expiry read back (every offer we send
 *  carries one; Sleeper sets one on a trade in review) is taken to expire
 *  OFFER_TTL_DAYS after it was created, the TTL we send, so a stale row
 *  never holds a player for the season. `created` is ms, `expiresAt` seconds. */
export function offerLive(t: { status?: string | null; created: number; expiresAt?: number | null }, nowMs: number): boolean {
  return !tradeDead({ status: t.status, settings: { expires_at: t.expiresAt ?? Math.floor(t.created / 1000) + OFFER_TTL_DAYS * 86_400 } }, nowMs);
}
/** A transaction is filed under the leg it was created in and stays there until
 *  processed, while the NFL week rolls over on Tuesday. Every read of open
 *  transactions has to look one leg back or it goes blind on Tuesday and
 *  Wednesday. Learned 2026-09-22 (claims) and 2026-09-23 (trades, audit). */
export function legsToScan(leg: number): number[] {
  const l = Math.max(1, Math.trunc(leg));
  return l > 1 ? [l, l - 1] : [l];
}
export function pastTradeDeadline(week: number, s: Settings): boolean {
  const deadline = s.trade_deadline ?? 99;
  return week > deadline;
}
/** Waiver claims only make sense under rolling priority (waiver_type 0). Under
 *  FAAB a claim without a bid is a wasted claim. */
export function claimAllowed(s: Settings): boolean {
  return (s.waiver_type ?? 0) === 0;
}
// #endregion

// #region players
/** Sleeper player ids: numeric for people, the team code for a defense. */
export const isTeamCode = (id: string): boolean => /^[A-Z]{2,4}$/.test(id);
/** A player is locked in place once his own game has kicked off. A team with no
 *  known kickoff is treated as unlocked: the worst case is a refused write. */
export function lockedAtKickoff(team: string | null | undefined, kickoffs: Map<string, number>, now: number): boolean {
  if (!team) return false;
  const k = kickoffs.get(team);
  return typeof k === "number" && k <= now;
}
/** A player dropped in the last `clearDays` is on waivers; and from his team's
 *  kickoff until the next waiver run every player is. Verified 2026-09-22 from
 *  week-2 transactions: free adds of players whose teams had NOT kicked off
 *  went through on Sunday evening while others were refused. A team on bye
 *  has no kickoff of its own and its players are on waivers too (2026-10-13,
 *  Butker, KC bye in week 5, refused on Tuesday): `teamKickoff` is the instant
 *  the team's unrostered players went on waivers, which for a bye week is the
 *  week's first kickoff (act/waiver-status.ts waiverInstantsByTeam). The
 *  write-time fallback in waiver-run remains the last word. */
export function playerOnWaivers(args: {
  droppedAt?: number | null; teamKickoff?: number | null; now: number; lastWaiverRunAt: number; clearDays: number;
}): boolean {
  return waiverState(args) !== "free";
}
/** free:    addable now at no cost.
 *  waivers: a claim lands at the next processing (dropped inside clearDays,
 *           or his team has kicked off since the last run).
 *  locked:  neither addable nor claimable until the weekly clear. A team on
 *           bye has no kickoff, and Sleeper holds its unrostered men from the
 *           week's first kickoff: a free add is refused ("on waivers",
 *           Butker, Tue 2026-10-13) and so is a claim ("The time to claim
 *           this player has passed", Reichard, Fri 2026-10-16 through Sun
 *           10-18, six times). On Wednesday after the clear he is a free
 *           agent. A dropped man is claimable whatever his team is doing. */
export type WaiverState = "free" | "waivers" | "locked";
export function waiverState(args: {
  droppedAt?: number | null; teamKickoff?: number | null; teamOnBye?: boolean; now: number; lastWaiverRunAt: number; clearDays: number;
}): WaiverState {
  const { droppedAt, teamKickoff, teamOnBye, now, lastWaiverRunAt, clearDays } = args;
  if (typeof droppedAt === "number" && now - droppedAt < clearDays * 86_400_000) return "waivers";
  if (typeof teamKickoff === "number" && teamKickoff <= now && teamKickoff > lastWaiverRunAt) return teamOnBye ? "locked" : "waivers";
  return "free";
}
// #endregion

/** Status strings the bot compares against, in one place. */
export const TX_STATUS = { proposed: "proposed", pending: "pending", complete: "complete", rejected: "rejected", failed: "failed" } as const;
export type RosterLike = Pick<Roster, "players" | "reserve">;
