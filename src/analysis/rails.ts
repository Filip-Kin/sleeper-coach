// Deterministic guards in front of every irreversible roster move.
//
// The design rule for the whole in-season system is: the model proposes, code
// decides what is permitted. An agent having a bad day should be UNABLE to do
// lasting damage, not merely unlikely to. Filip dropped a good player last
// season for exactly this class of reason, and unlike the draft there is no
// rehearsal available in-season, so these are checks rather than advice.
//
// Everything here is a pure function of a roster and a projection table, which
// means it is fully testable offline with no live writes. That is deliberate:
// the untestable part of the system should be as small as possible.

import type { Health } from "./health.ts";

export interface RailPlayer {
  name: string;
  position: string;
  points: number; // rest-of-season projection
  /** Sleeper player id. Optional so hand-built fixtures still type-check; every
   *  live roster carries it. Matching by id is what makes the IR rules real:
   *  the 2026-09-19 drop-table filter matched on a field nobody set and was
   *  silently dead. */
  playerId?: string;
  /** Parked on injured reserve. Still an asset we own and value for the season;
   *  cannot start this week and provides no injury cover. Both at once. */
  onIr?: boolean;
  /** Named as the drop of one of our own pending waiver claims. He is still
   *  ours until the claim processes, so he stays in the lineup and depth
   *  maths, but he is committed: no other move may cut him or trade him away.
   *  Set on the trade snapshot (trade-wire.ts markClaimDrops). */
  claimDrop?: boolean;
  /** The add side of one of our own pending waiver claims. Planned with as
   *  ours (so a second claim does not count the seat he will take), but not
   *  ours yet: never a drop, never a stash, never offered in a trade. */
  claimAdd?: boolean;
  /** A leg we give in a live trade of ours (the transaction id): an offer
   *  we sent that is still open, or a trade we accepted that is in review.
   *  He is ours until it processes, so lineup and depth maths count him,
   *  but he is committed: no cut takes him and no second offer gives him
   *  (Sleeper voids a trade whose player has left). Set on the trade
   *  snapshot (trade-wire.ts markTradeGives); the cut paths hold him by
   *  name through the rails instead. 2026-11-09: Shakir, Meyers and
   *  Prescott were legs of a live +13 offer and cuts #2 to #4. */
  tradeGive?: string;
  /** Starts for us this week and the trade would process before his game,
   *  with nobody on the roster who can take his slot (analysis/trade-week.ts
   *  weekLockedIds, the kept-starters rule at trade-processing time). A
   *  trade is a cut plus an add and gets the cut's test: he is not given
   *  away mid-week. Set on the trade snapshot (trade-wire.ts markWeekLocked),
   *  never on a drop path's roster, whose cuts are now and keep their
   *  starters through `keep`. 2026-10-14: the proposer picked Loveland (the
   *  only TE playing in week 6) plus JAX (the DEF on the leg) for Tate on
   *  a Wednesday; the trade would have processed Friday and emptied two
   *  slots on Sunday for +9.8 season points. */
  weekLocked?: boolean;
  injuryStatus?: string; // Sleeper injury_status, if any
  /** Why he has lost this week from the one value (lost-week.ts
   *  markLostWeek): the feed reads zero, or our report rules him out. */
  lostWeek?: string;
  returnsBeforePlayoffs?: boolean; // hurt but expected back before week 16
  /** Full-season projection: the talent signal, the tie-break behind `points`. */
  seasonPoints?: number;
  /** Rank at his position on seasonPoints, 1 = best. */
  seasonRank?: number;
  /** His ONE value on the most recent earlier stored ET day (value-history.ts),
   *  the second day a cut must clear its bar on. Absent = he was not in that
   *  day's table: unknown, not zero. */
  priorPoints?: number;
  /** Beyond the depth cap at his position (value.ts markSurplus): worth zero. */
  surplus?: boolean;
  /** Certain he will not play again this season (value.ts seasonOver). */
  seasonOver?: boolean;
  /** A week of his projection is not a projection (value.ts suspect), so
   *  `points` is a floor and not his value: never cut, never traded away. */
  suspect?: string;
  /** What the reporting says about his health this week (health.ts; data/
   *  health-read.ts healthOf). Absent = not read: unknown, not clear. Read
   *  for a newcomer only; a move that costs a man waits for it. */
  health?: Health;
  // Bye week, when known. Optional because the rails themselves do not care, but
  // trade and waiver scoring do: four of our starters share the week 8 bye, which
  // costs about 10.7 points in that week and is the worst single-week hole in the
  // league. A move that relieves it is worth more than its raw points suggest.
  bye?: number;
  // NFL depth chart slot at his position (1 = starter), from the Sleeper dump.
  // The one field that catches a projection which has not caught up: Josh
  // Jacobs was offered to us projecting like an RB1 while listed 4th on Green
  // Bay's depth chart with an unresolved legal case. Optional because K/DEF and
  // the unit tests do not carry it, and absence must never block a trade.
  depthChartOrder?: number;
}

export interface RailConfig {
  // How many of our best players are untouchable. Sized to starters plus a
  // buffer, so a thin bench cannot be raided for a streaming pickup.
  protectTopN: number;
  // A drop must be a clear UPGRADE, not a tie. Ties keep the incumbent, because
  // a tie plus transaction risk is a loss.
  // Names that may never be dropped regardless of projection.
  neverDrop: string[];
  /** Why a name is on the list, keyed by the lower-cased name, for the
   *  refusal's reason: a pending claim's drop or a live trade's leg (set
   *  by act/pending-claims.ts railsWithPendingDrops). A name without one
   *  is simply on the list. */
  neverDropWhy?: Record<string, string>;
}

export const DEFAULT_RAILS: RailConfig = {
  protectTopN: 12, // 10 starting slots + 2
  neverDrop: [],
};

export interface Verdict {
  allowed: boolean;
  reason: string;
}

function norm(n: string): string {
  return n.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
}

// May we drop this player at all, ignoring what we would get back?
export function canDrop(target: string, roster: RailPlayer[], cfg: RailConfig = DEFAULT_RAILS): Verdict {
  const t = norm(target);
  const player = roster.find((p) => norm(p.name) === t);
  if (!player) {
    // Not knowing what we are about to drop is itself disqualifying.
    return { allowed: false, reason: `"${target}" is not on the roster as read back from Sleeper` };
  }
  // No numbers, no decision (2026-11-18, Butker's week 15 row). His value is
  // a floor with a week missing, so every cut order and every trade prices
  // him low; a cut is for the season and is not made on a hole in the feed.
  // The reason reaches the rival in a DM: it says the numbers are out, not
  // which.
  if (player.suspect) {
    return { allowed: false, reason: `"${player.name}" has no usable projection right now, so there is no move on him until the numbers are back` };
  }
  if (cfg.neverDrop.some((n) => norm(n) === t)) {
    const why = cfg.neverDropWhy?.[player.name.toLowerCase()];
    return { allowed: false, reason: why ? `"${player.name}" is not a cut: ${why}` : `"${player.name}" is on the never-drop list` };
  }
  // The drop side of a pending waiver claim is spoken for. Cutting or trading
  // him now kills the claim (nobody left to drop) or the trade (nobody left to
  // give) when the other one processes. 2026-09-30: the proposer chose a deal
  // giving Kenny Gainwell while a claim for Croskey-Merritt was dropping him.
  if (player.claimAdd) {
    return { allowed: false, reason: `"${player.name}" is the add of a pending roster move and is not ours to move yet` };
  }
  if (player.claimDrop) {
    // The reason reaches the rival in a DM, so it does not say what the move
    // is: "the drop of our pending waiver claim" tells a manager with better
    // waiver priority that a claim is in and who is about to hit the wire.
    return { allowed: false, reason: `"${player.name}" is committed to a pending roster move and cannot be moved until it processes` };
  }
  // A leg of a live trade of ours (trade-wire.ts markTradeGives): giving
  // him in a second deal, or cutting him, voids the first when it
  // processes. The reason reaches the rival in a DM, so it does not name
  // the trade or the manager it is with.
  if (player.tradeGive) {
    return { allowed: false, reason: `"${player.name}" is committed to a pending roster move and cannot be moved until it processes` };
  }
  // A starter this week whose slot nobody else can fill, leaving before his
  // game: the week's lineup pays for a season-value trade. The same rule the
  // cut paths apply through keptStarters, at the moment the trade would
  // process. The reason reaches the rival in a DM: it names the week, not
  // the slot maths.
  if (player.weekLocked) {
    return { allowed: false, reason: `"${player.name}" is in my starting lineup this week and the trade would go through before his game; it is a deal for after this week's games` };
  }
  // A player on injured reserve is never cut or traded away by the robot. He
  // costs no roster slot, so there is nothing to gain by moving him, and the
  // season model values a bench-tier stash at nearly nothing (he cannot start
  // and provides no cover this week), which is exactly the price a rival
  // would offer. Found in the staging run of 2026-09-20: giving Nico Collins
  // away evaluated the same with him owned or not. Moving a stash is a human
  // decision, the same as the returns-before-playoffs rule below.
  // ...unless his season is over by a team or doctor report (injury-report.ts):
  // then the IR seat is all he holds.
  if (player.onIr && !player.seasonOver) {
    return { allowed: false, reason: `"${player.name}" is on injured reserve; a stash is not cut or traded away automatically` };
  }

  // A hurt starter looks worthless to a weekly projection and is exactly the
  // player you must not cut. This clause matters more than the rest.
  if (player.returnsBeforePlayoffs) {
    return {
      allowed: false,
      reason: `"${player.name}" is injured but projected back before the week 16 playoffs, so he is a stash, not dead weight`,
    };
  }

  const ranked = roster.slice().sort((a, b) => b.points - a.points);
  const rank = ranked.findIndex((p) => norm(p.name) === t) + 1;
  if (rank > 0 && rank <= cfg.protectTopN && !player.seasonOver) {
    return {
      allowed: false,
      reason: `"${player.name}" is #${rank} on our roster by rest-of-season projection (top ${cfg.protectTopN} is protected)`,
    };
  }
  return { allowed: true, reason: `"${player.name}" is #${rank} of ${roster.length}, outside the protected top ${cfg.protectTopN}` };
}
