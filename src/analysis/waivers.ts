import { canDrop, DEFAULT_RAILS, type RailPlayer, type RailConfig } from "./rails.ts";
import { solveLineup, type LineupPlayer } from "./lineup.ts";
import { irEligible as ruleIrEligible, type Settings } from "../sleeper/rules.ts";
import { LAST_WEEK, notPlaying, surplusNewcomer, DEPTH_CAP } from "./value.ts";
import { healthDoubt } from "./health.ts";
import { byeAwareLineupTotal, depthInsurance, DEFAULT_FAIRNESS } from "./trade-fair.ts";
import { chooseForcedDrops, keptStarters } from "./roster-fit.ts";
import { SWAP_POSITIONS } from "./streaming.ts";
import { lostWeek, LONG_ABSENCE } from "./lost-week.ts";
export { LONG_ABSENCE };

// The waiver engine, priced in WAIVER PRIORITY, not dollars.
//
// This league is ROLLING WAIVER PRIORITY (waiver_type 0), NOT FAAB. The stored
// waiver_budget of 100 is a Sleeper default that is never used. There is no
// bidding and no budget to pace. Instead we hold a position in a queue, and a
// SUCCESSFUL claim sends us to the BACK of it. So the question on every claim is
// not "what is he worth" but "is he worth going LAST for weeks". That argues for
// claiming rarely and decisively: a genuine starter or a real upside play, never
// a streaming defence you could pick up as a free agent anyway. A player who has
// already CLEARED waivers is a free agent and costs nothing, so a costless add
// is always preferred to a claim for the same player.
//
// canDrop in rails.ts is the AUTHORITY on what may be dropped: it protects our
// top-N by ROS, the never-drop list, and above all the injured-but-returns
// stash. This engine never overrides it — every drop it proposes is a
// canDrop-allowed player. But it does NOT use the rails' raw-points upgrade
// margin to choose or price a move, because raw points ACROSS positions is the
// draft-night trap: a backup QB's 250 ROS "beats" our only kicker's 125, yet
// dropping the kicker to roster a third QB is a disaster (it empties the K slot).
// So the engine chooses the drop that maximises our STARTING-LINEUP delta among
// canDrop-legal candidates, and gates every cut on that delta being positive.

export interface WaiverConfig {
  rails: RailConfig;
  // Starting-lineup improvement (ROS points) required before BURNING waiver
  // priority on a claim. Deliberately high: going to the back of the queue is
  // only worth it for a real, multi-week difference to the lineup we field.
  claimMarginPts: number;
  // Starting-lineup improvement (ROS points) required before ANY add that
  // entails a DROP, free agent or not. A costless add into an OPEN slot has no
  // drop and skips this. It was 1 until 2026-09-23, when the planner proposed
  // "add Malik Willis (+2), drop DK Metcalf": a drop is not reversible, the
  // dropped man is claimed by someone else, so the bar is a real gain.
  freeAddMarginPts: number;
  // A claim is only worth a priority burn if the incoming player would actually
  // START for us. A bench/handcuff upgrade never justifies going last; wait and
  // free-add him once he clears. Set false to allow claiming bench depth too.
  claimMustStart: boolean;
  // A bye week carrying this many of our STARTERS or more is "crowded" and worth
  // relieving. Mirrors trade-fair.ts. Four of our starters share the week 8 bye,
  // which costs about 10.7 points that week and is the worst single-week hole in
  // the league. It could not be fixed on draft night, so the weekly cycle carries
  // it forward as a standing objective (see the lookahead below).
  crowdedByeAt: number;
  // Points of tie-break credit for an add that helps a crowded bye (plays that
  // week) and debit for one that deepens it (is on that bye). Deliberately
  // modest and applied ONLY to the ranking score, never to the accept gates: a
  // bye hits one week of seventeen, so it breaks ties between similar candidates
  // and must never justify a move the lineup delta rejects. Same value as trades.
  byeReliefPts: number;
  // How many weeks ahead the weekly run scans for a crowded-starter bye so it can
  // treat relieving it as an explicit objective while there is still time to act
  // (the week-8 hole is a week-7 job). Default 2.
  byeLookaheadWeeks: number;
  // BENCH SWAPS (Filip, 2026-09-30): "there's a running back we have whose
  // projected average for the rest of the season is eight, and a free agent
  // whose average is ten: swap them." A swap that changes no starter still
  // counts when the incoming player beats the outgoing one at a swappable
  // position by this many points PER REMAINING WEEK. A drop is for the
  // season, so the bar is a real per-week gap, not a rounding error.
  benchSwapMarginPerWeek: number;
  // The same for a claim, which costs our waiver position: higher.
  benchClaimMarginPerWeek: number;
  // A free agent into an OPEN bench slot costs nobody, but a body who would
  // start in no week and cover nobody is a wasted slot. He must add this
  // much to the team over the season (depthGain) to be taken.
  openSlotMinPts: number;
  // ONE-WEEK RENTALS (Filip, 2026-10-06): "If we have two players that are
  // injured that means we can pick up two players. Even if it's just for
  // one week, those players might be better than some of our starters but
  // only for this one week. So we want to keep our starters and just for
  // this week stream that defense." A body who lifts THIS week's lineup by
  // this many points is taken into a slot that costs the season nothing: an
  // open slot, an IR stash whose return cut is the rental himself, or the
  // slot of a body worth no more than him for the rest of the season. Two
  // points, because weekly projections at kicker and defense move by a
  // point on no news at all.
  weekRentalMinPts: number;
}

export const DEFAULT_WAIVERS: WaiverConfig = {
  rails: DEFAULT_RAILS,
  claimMarginPts: 15, // lineup ROS; a genuine multi-week difference, not a streamer
  freeAddMarginPts: 5, // a drop is for a real gain, never for a rounding error
  claimMustStart: true,
  crowdedByeAt: 3, // same threshold as the trade engine's byeRelief
  byeReliefPts: 4, // same modest tie-break weight as trades
  byeLookaheadWeeks: 2,
  benchSwapMarginPerWeek: 1.0,
  benchClaimMarginPerWeek: 2.0,
  openSlotMinPts: 1.0,
  weekRentalMinPts: 2.0,
};

// A player available to add. `onWaivers` is the pricing switch: true means a
// claim would burn our queue position; false means he has cleared and is a
// costless free-agent add.
export interface AvailablePlayer extends RailPlayer {
  onWaivers: boolean;
  /** Neither addable nor claimable until the weekly clear (sleeper/rules.ts
   *  waiverState "locked": his team's bye, or Sleeper refused the claim as
   *  past its time). The plan names him as a wait and writes nothing; the
   *  Wednesday free-agent run plans him afresh as a free agent. */
  locked?: boolean;
  rosteredPct?: number; // Sleeper rostered %, a scarcity signal for ranking
}

/** Who leaves when a player parked on IR comes back and the roster is full,
 *  by the same rule the activation uses (roster-fit.ts chooseForcedDrops):
 *  the lowest rest-of-season value that keeps every starting slot filled,
 *  this week's starters kept, the rails respected. The stashed man is back
 *  and healthy, so he is a candidate like anyone. Null when the rails leave
 *  no legal cut. */
export function forecastReturnCut(
  roster: RailPlayer[], returning: RailPlayer, incoming: RailPlayer, currentStarters: string[], rails: RailConfig, slots?: readonly string[],
  canFill: (body: RailPlayer, starter: RailPlayer) => boolean = () => false,
): string | null {
  const back: RailPlayer = { ...returning, onIr: false, claimAdd: false, injuryStatus: undefined, returnsBeforePlayoffs: false };
  // A pending claim's add is ours by then.
  const then = [...roster.filter((p) => p.name !== returning.name).map((p) => ({ ...p, claimAdd: false })), back, { ...incoming, onIr: false, claimAdd: false }];
  // A starting kicker or defense with a better body behind him who plays is
  // not kept (roster-fit.ts keptStarters): the rental is the cut.
  return chooseForcedDrops(then, 1, undefined, keptStarters(currentStarters, then, canFill), rails, slots)[0]?.name ?? null;
}

/** Every return the move leaves to come (the players on IR after it) cuts
 *  somebody this move may cost anyway: the newcomer, the returning man, or
 *  the player the direct path would drop today. Pure. */
export function returnsAcceptable(args: {
  active: RailPlayer[]; reserveAfter: RailPlayer[]; incoming: RailPlayer; directDrop: string | null; currentStarters: string[]; rails: RailConfig; slots?: readonly string[];
  /** The newcomer starts this week: forecast with him kept as well. */
  incomingStarts?: boolean;
  /** Who can take a starter's slot this week (RosterState.canFill). */
  canFill?: (body: RailPlayer, starter: RailPlayer) => boolean;
}): { ok: boolean; cuts: { returning: string; cut: string | null }[] } {
  // Per return: with this week's starters kept, and, for a newcomer who
  // starts this week, with him kept as well, since a rental starts in
  // exactly the weeks it matters and the activation keeps that week's
  // starters (2026-10-06 review: the Bengals starting on a Thursday,
  // Dowdle flipping to Questionable, and the cut landing on
  // Croskey-Merritt instead of the Bengals).
  const cuts = args.reserveAfter.flatMap((r) => [
    { returning: r.name, cut: forecastReturnCut(args.active, r, args.incoming, args.currentStarters, args.rails, args.slots, args.canFill) },
    ...(args.incomingStarts ? [{ returning: r.name, cut: forecastReturnCut(args.active, r, args.incoming, [...args.currentStarters, args.incoming.name], args.rails, args.slots, args.canFill) }] : []),
  ]);
  const ok = cuts.every((c) => c.cut !== null && [args.incoming.name, c.returning, args.directDrop].includes(c.cut));
  return { ok, cuts };
}

// The current roster state the drop-path resolver needs. "Prefer paths that drop
// nobody" (the plan): an empty bench slot first, then an IR slot for a genuinely
// injured incumbent (which opens a bench slot without a drop), and only then a
// straight drop.
export interface RosterState {
  roster: RailPlayer[];
  /** Empty active slots right now, however they arose. A slot opened by
   *  parking a player on IR is a slot (Filip, 2026-10-06: "take advantage of
   *  IR"); his return is priced by forecastReturnCut on the way in, not by
   *  leaving the seat empty. Until 2026-10-06 such a slot was "owed" to him
   *  and took only an add the lineup justified. */
  openBenchSlots: number;
  openIrSlots: number; // empty IR (reserve) slots right now
  startingSlots: string[]; // roster_positions with BN/IR removed, for the "would he start" test
  // Whether a Sleeper injury status makes a player IR-eligible in THIS league.
  // The eligible set is league-configured (reserve_allow_out/sus/cov/... flags),
  // not universal: our league allows OUT and SUS onto IR but not NA or DNR, which
  // the old fixed set got wrong both ways. Absent = IR and PUP only, which every
  // league accepts (sleeper/rules.ts irEligibleSet with no flags).
  irEligible?: (status?: string | null) => boolean;
  /** Names of this week's starters as the site has them. A starter is neither
   *  dropped nor stashed on IR by the waiver run before his game locks: the
   *  lineup guard decides who starts, and a drop table that can name DK
   *  Metcalf is the 2026-09-23 audit's finding R7. */
  currentStarters?: string[];
  /** Whether a body, ours or arriving, can take a starter's slot this week:
   *  projected to play, not locked out of the slot, not leaving on a pending
   *  claim (week-projections.ts startableThisWeek). It decides which starter
   *  a cut keeps (roster-fit.ts keptStarters): a starting kicker or defense
   *  with a better body behind him who can fill the slot is the cut, not the
   *  better body, and a starting back, receiver or tight end the newcomer
   *  beats at his own position and can replace this week is a drop path for
   *  that newcomer. Absent = nobody can, and every starter is kept. */
  canFill?: (body: RailPlayer, starter: RailPlayer) => boolean;
  /** Weeks left in the fantasy season, to turn a per-week margin into points. */
  weeksLeft?: number;
  /** Players of ours already on injured reserve. Each one comes back, and
   *  the activation then cuts the lowest rest-of-season value on the
   *  roster (roster-fit.ts). An add into an open slot is checked against
   *  every return the same way a stash is (forecastReturnCut). Absent =
   *  nobody on IR. */
  reserve?: RailPlayer[];
  /** We are last in the rolling waiver order, so a successful claim moves us
   *  nowhere: a claim costs nothing and is gated like a free add. Absent =
   *  false, the priority has value. */
  priorityFree?: boolean;
  /** THIS week's projection by player name, for our roster and the pool,
   *  already zero for a player on bye, not playing, or whose game this week
   *  has kicked off. The one place a weekly number enters the planner: a
   *  one-week rental is a lineup decision (value.ts). Absent = no rentals. */
  weekPoints?: Map<string, number>;
  /** Which of our players are locked this week (weekLockOf). weekPoints
   *  keeps a kicked-off man of ours at his projection, so the week solve
   *  must hold him where he is: a starter in his slot, a bench body on the
   *  bench. Absent = nobody has kicked off, every slot is open. */
  weekLock?: WeekLock;
  /** The earlier stored day the day check reads (value-history.ts; RailPlayer
   *  priorPoints is each man's value on it). `undefined`: the caller keeps no
   *  history and the day check is off (pure unit tests). `null`: history is
   *  kept but no earlier day is stored, so every move the check binds waits. */
  prior?: { day: string; weeksLeft: number } | null;
  /** The caller reads a newcomer's health before a cut (data/health-read.ts)
   *  and re-plans with `health` set. `true`: a move that costs a man for a
   *  newcomer with no `health` waits and asks for a read (needsHealth).
   *  Absent: nothing waits for a read; a designation on the newcomer still
   *  holds the move (pure unit tests, callers with no reads). */
  healthRead?: boolean;
  /** Names of our men Sleeper will not move to injured reserve now: his own
   *  game this week has kicked off (sleeper/rules.ts reserveLockedAtKickoff)
   *  or the write was refused (league/claim-lock.ts noteStashRefused). The
   *  "ir-stash" path never goes through one of them (stashCandidates). Absent
   *  or null: none known, as when the schedule could not be read. */
  stashLocked?: ReadonlySet<string> | null;
}

/** This week's locks on our own roster, by name. `slots` is the lineup on
 *  the site in startingSlots order (null for an empty slot); `begun` is
 *  every player of ours whose game this week has kicked off. A starter in
 *  `begun` is pinned in his slot and nobody takes it; a bench body in
 *  `begun` cannot come in. The lineup guard plans under the same two rules
 *  (lineup-guard.ts planLineup). The slot stays closed for the week
 *  whoever is on the planning roster: a played starter leaving in a trade
 *  under review is off that roster and still holds the slot on the leg. */
export interface WeekLock { slots: (string | null)[]; begun: ReadonlySet<string> }

/** WeekLock from the starters on the site (player ids in slot order; "0" or
 *  a man not among `bodies` is an empty slot) and a kickoff test per
 *  player. `bodies` is every man the lock can name: the planning roster
 *  AND the live active roster, which differ by an in-flight trade. */
export function weekLockOf<P extends { playerId?: string; name: string }>(starterIds: readonly string[], slotCount: number, bodies: readonly P[], begun: (p: P) => boolean): WeekLock {
  const byId = new Map(bodies.filter((p) => p.playerId).map((p) => [p.playerId!, p.name]));
  return {
    slots: Array.from({ length: slotCount }, (_, i) => byId.get(starterIds[i] ?? "") ?? null),
    begun: new Set(bodies.filter(begun).map((p) => p.name)),
  };
}

export type MoveKind = "free-add" | "waiver-claim" | "wait" | "skip";
export type DropPath = "bench-slot" | "ir-stash" | "drop" | "none";

export interface WaiverMove {
  kind: MoveKind;
  /** The newcomer's health is in doubt (health.ts healthDoubt): the season bar held him. Ranks after a clear man (planWaivers). */
  healthDoubt?: string;
  add: string;
  position: string;
  onWaivers: boolean;
  drop: string | null; // full name of the player dropped; null when a slot absorbs the add
  dropPath: DropPath;
  /** For dropPath "ir-stash": the rostered player who must be moved to IR
   *  BEFORE the add, to free the active slot it goes into. The reason string
   *  named him but nothing could act on prose, so the executor submitted the
   *  add into a full roster and Sleeper rejected it. */
  irStash: string | null;
  /** Justified by THIS week's lineup only (weekRentalMinPts): a one-week
   *  rental into a slot that costs the season nothing. */
  rental: boolean;
  /** This week's lineup gain of the move (weekPoints), 0 when unknown. */
  weekGainPts: number;
  gainPts: number; // ROS points the add clears the player it replaces (or the worst starter, for a slot add)
  benchGainPts: number; // incoming minus the same-position bench body he replaces; the tie-break among equal lineup gains
  startsForUs: boolean; // would the add crack our optimal ROS starting lineup
  priorityWorthy: boolean; // clears the bar to burn a queue position
  /** A wait that exists only because the newcomer's health has not been read
   *  (RosterState.healthRead): the runner reads him and plans again. */
  needsHealth?: boolean;
  // Bye tie-break: + if this add plays through an upcoming crowded starter bye,
  // - if it is itself on that bye. NEVER enters an accept gate; it only ranks
  // moves that already passed the lineup-delta gates (mirrors trade-fair.ts).
  byeCredit: number;
  /** For a free agent into an open bench slot: what the extra body is worth
   *  to the team for the rest of the season (depthGain). 0 for every other
   *  move; those are judged on gainPts and benchGainPts. */
  depthPts: number;
  score: number; // gainPts + byeCredit, or depthPts for a free agent into an open slot; the ranking key
  reason: string;
}

// The rest-of-season lineup. `points` already prices the weeks a hurt player
// misses, so his status is NOT passed: with it, solveLineup benched an Out
// WR1 for the whole rest of the season and any drop of him read as free.
function asLineup(p: RailPlayer): LineupPlayer {
  return { playerId: p.name, name: p.name, position: p.position, points: p.points };
}

// The true value of a transaction, measured on the STARTING LINEUP: how many ROS
// points our optimal starting lineup gains by making this add (and its drop, if
// any). This is the number the rolling-priority decision must use, NOT the gap
// to whatever fringe body we cut. A streaming kicker who beats our benched
// backup QB by 50 points but only lifts the lineup by 8 is an 8-point add, and
// pricing it any other way is exactly the capped-position trap from draft night:
// cross-position gaps are not costs, only lineup deltas are.
//
// Baseline is the current roster's starting total. Result is the starting total
// of (roster minus the drop, plus the incoming). So dropping a starter correctly
// shrinks the gain, and dropping a bench body correctly costs nothing.
/** What lineupDelta measures. The three `prior` numbers are the same gaps on
 *  the earlier stored day's values; null = unknown (a man missing from that
 *  day's table, or no earlier day). */
interface Delta {
  gain: number; starts: boolean; benchGain: number; benchPerGame: number; seasonGain: number; seasonLineupGain: number;
  priorBenchGain: number | null; priorPerGame: number | null; priorLineupGain: number | null;
  against: string | null;
  /** The newcomer would be beyond the depth cap after this move (value.ts surplusNewcomer): every number above is measured with him at zero. */
  newcomerSurplus: boolean;
}

// #region the newcomer on the roster after the move
/** The newcomer as the season measures see him: on the roster as it stands
 *  AFTER the move (ours, less the drop, less a man stashed on IR, plus him),
 *  a man beyond the depth cap at his position is worth zero, exactly as
 *  markSurplus makes the surplus men already on our roster (2026-12-05: Bo
 *  Nix planned for the third quarterback, Dak Prescott, "bench upgrade
 *  +83.9", though after the move Nix would himself be the third). A newcomer
 *  inside the cap is returned as he is. This week's numbers never use it. */
function asAfterMove<T extends RailPlayer>(incoming: T, roster: RailPlayer[], dropName: string | null, stashName: string | null): { player: T; surplus: boolean } {
  if (!(incoming.position in DEPTH_CAP)) return { player: incoming, surplus: false };
  const after = roster.filter((p) => p.name !== dropName && p.name !== stashName);
  if (!surplusNewcomer([...after, incoming], incoming)) return { player: incoming, surplus: false };
  return { player: { ...incoming, points: 0, seasonPoints: 0, priorPoints: 0, surplus: true }, surplus: true };
}
// #endregion

function lineupDelta(
  incomingAsListed: AvailablePlayer,
  dropName: string | null,
  state: RosterState,
  rails: RailConfig = DEFAULT_RAILS,
  /** The drop is a seat (a spare kicker or defense): the bench gain is
   *  measured as for a no-drop path, against the cheapest body at the
   *  newcomer's own position, not against the spare. */
  seat = false,
  /** The man this path stashes on IR: he leaves the active roster, so he
   *  does not count toward a depth cap. */
  stashName: string | null = null,
): Delta {
  const { player: incoming, surplus: newcomerSurplus } = asAfterMove(incomingAsListed, state.roster, dropName, stashName);
  // The stashed man stays in both sides. `points` is rest-of-season value
  // and already carries nothing for the weeks he misses, so the season
  // lineup with him in it is the honest baseline. Until 2026-10-02 he was
  // taken out, and an add who started only while he was hurt counted his
  // whole season as lineup gain: with Nico Collins Out, a 165-point receiver
  // read as +16.9 and a claim, and as +0 with the IR slots full.
  const base = state.roster;
  const baseline = solveLineup(base.map(asLineup), state.startingSlots).total;
  const kept = base.filter((p) => p.name !== dropName).map(asLineup);
  const after = solveLineup([...kept, asLineup(incoming)], state.startingSlots);
  const starts = !newcomerSurplus && after.starters.some((s) => s.playerId === incoming.name);
  // Bench gain: what the add is worth against the man he replaces. For a
  // drop path that is the dropped player; for a no-drop path (open slot, IR
  // stash) it is the cheapest bench body we could otherwise have cut, since
  // that is who the add is really being compared with.
  const dropped = dropName && !seat ? state.roster.find((p) => p.name === dropName) ?? null : cheapestSwappable(incoming, state, rails);
  const benchGain = dropped && swappableFor(incoming, dropped)
    ? Math.round((incoming.points - dropped.points) * 10) / 10
    : 0;
  // The same comparison per game played. A rest-of-season sum counts games,
  // so a player whose bye is still to come trails an equal one whose bye has
  // passed by a whole game; late in the season that alone cleared the bar.
  const benchPerGame = dropped && swappableFor(incoming, dropped)
    ? Math.round((incoming.points / gamesLeft(incoming, state) - dropped.points / gamesLeft(dropped, state)) * 10) / 10
    : 0;
  // The same gaps on the STABLE number, the full-season projection, for the
  // newcomer who is not playing now (verdict: the stable check): the bench
  // gap against the same man, and the lineup gain with every body at his
  // season points. A man the season table does not list is unknown, not
  // zero: the gap reads as nothing, and a newcomer held to it fails.
  const seasonGain = dropped && swappableFor(incoming, dropped) && ((dropped.seasonPoints ?? 0) > 0 || dropped.surplus === true)
    ? Math.round(((incoming.seasonPoints ?? 0) - dropped.seasonPoints!) * 10) / 10
    : 0;
  const asSeason = (p: RailPlayer): LineupPlayer => ({ playerId: p.name, name: p.name, position: p.position, points: p.seasonPoints ?? 0 });
  const seasonBefore = solveLineup(base.map(asSeason), state.startingSlots);
  const seasonAfter = solveLineup([...base.filter((p) => p.name !== dropName).map(asSeason), asSeason(incoming)], state.startingSlots).total;
  // A season starter the table does not list is unknown too: the gain reads as nothing.
  const seasonKnown = seasonBefore.starters.every((x) => x.points > 0);
  const seasonLineupGain = seasonKnown ? Math.round((seasonAfter - seasonBefore.total) * 10) / 10 : 0;
  // THE SAME THREE GAPS ON THE EARLIER DAY'S VALUES (the day check, verdict).
  // A man the earlier table does not list is unknown, never zero.
  const swap = !!dropped && swappableFor(incoming, dropped);
  const known = swap && incoming.priorPoints !== undefined && dropped!.priorPoints !== undefined;
  const priorBenchGain = !swap ? 0 : known ? Math.round((incoming.priorPoints! - dropped!.priorPoints!) * 10) / 10 : null;
  const priorWeeks = state.prior ? { weeksLeft: state.prior.weeksLeft } : null;
  const priorPerGame = !swap ? 0 : known && priorWeeks
    ? Math.round((incoming.priorPoints! / gamesLeft(incoming, priorWeeks) - dropped!.priorPoints! / gamesLeft(dropped!, priorWeeks)) * 10) / 10
    : null;
  const asPrior = (p: RailPlayer): LineupPlayer => ({ playerId: p.name, name: p.name, position: p.position, points: p.priorPoints ?? 0 });
  const priorBefore = solveLineup(base.map(asPrior), state.startingSlots);
  // Fails closed: a man who counts today (points > 0) with no row on the
  // earlier day would read as 0 there, drop out of that lineup and inflate
  // the newcomer's earlier gain. A body worth 0 today with no row (a defense
  // the table does not list) is nothing either day and does not null it.
  const priorLineupGain = incoming.priorPoints === undefined || base.some((p) => p.points > 0 && p.priorPoints === undefined)
    ? null
    : Math.round((solveLineup([...base.filter((p) => p.name !== dropName).map(asPrior), asPrior(incoming)], state.startingSlots).total - priorBefore.total) * 10) / 10;
  return { gain: Math.round((after.total - baseline) * 10) / 10, starts, benchGain, benchPerGame, seasonGain, seasonLineupGain, priorBenchGain, priorPerGame, priorLineupGain, against: dropped?.name ?? null, newcomerSurplus };
}

/** Games a player still has: the weeks left, less his bye if it is still to
 *  come. No bye known means no bye assumed. */
export function gamesLeft(p: { bye?: number }, state: Pick<RosterState, "weeksLeft">): number {
  const weeks = Math.max(1, state.weeksLeft ?? 14);
  const thisWeek = LAST_WEEK - weeks + 1;
  const byeAhead = p.bye != null && p.bye >= thisWeek && p.bye <= LAST_WEEK;
  return Math.max(1, weeks - (byeAhead ? 1 : 0));
}

/** What one more body is worth to the team for the rest of the season, in
 *  the trade engine's currency: the best lineup week by week with the bye
 *  players out, plus the bench as injury cover (trade-fair.ts).
 *
 *  This is the number for a free agent into an OPEN bench slot. Such adds
 *  all tie at a rest-of-season lineup gain of zero, and until 2026-10-01 the
 *  tie broke on points over the cheapest bench body at the newcomer's own
 *  position: a third quarterback, measured against the second, won it. He
 *  covers no bye the second does not and is the third man behind one slot,
 *  so here he is worth nothing; a back or a receiver who fills a flex slot
 *  in a bye week and is next in line behind three starters is worth points.
 *  A newcomer who is not playing now covers nobody, so he gets the lineup
 *  term only. */
export function depthGain(incomingAsListed: RailPlayer, state: Pick<RosterState, "roster" | "startingSlots" | "weeksLeft">, stashName: string | null = null): number {
  // A third quarterback (beyond DEPTH_CAP once any stashed man has left the
  // active roster) is worth nothing, whatever his points.
  const { player: incoming, surplus } = asAfterMove(incomingAsListed, state.roster, null, stashName);
  if (surplus) return 0;
  const weeks = Math.max(1, state.weeksLeft ?? 14);
  const first = LAST_WEEK - weeks + 1;
  const upcoming = Array.from({ length: weeks }, (_, i) => first + i);
  const after = [...state.roster, incoming];
  const lineup = byeAwareLineupTotal(after, upcoming, state.startingSlots) - byeAwareLineupTotal(state.roster, upcoming, state.startingSlots);
  const cover = notPlaying(incoming.injuryStatus) ? 0
    : depthInsurance(after, DEFAULT_FAIRNESS, state.startingSlots) - depthInsurance(state.roster, DEFAULT_FAIRNESS, state.startingSlots);
  return Math.round((lineup + cover) * 10) / 10;
}

/** Positions where a bench body is depth: the trade engine's cover positions. */
const DEPTH_POSITIONS: ReadonlySet<string> = new Set(DEFAULT_FAIRNESS.depthPositions);

/** Positions where a better player may replace a top-N-protected bench
 *  player (evalPaths). The flex positions only: there a bench body is depth
 *  and rest-of-season points are what he is. A bench quarterback plays only
 *  when he beats the starter, so his raw points are not his value, and a
 *  kicker or defense is never bench depth at all. */
export const UPGRADE_POSITIONS: ReadonlySet<string> = new Set(["RB", "WR", "TE"]);

/** The starters the newcomer's drop paths may not touch (roster-fit.ts
 *  keptStarters): every name on the leg but a kicker or defense with a
 *  better body behind him who can fill the slot, and a back, receiver or
 *  tight end the newcomer himself beats on the one value and can replace
 *  this week. With no `canFill` nobody fills a slot and every starter is
 *  kept, the 2026-09-23 finding R7 as it stood. */
function keptFrom(incoming: RailPlayer, state: RosterState): Set<string> {
  return new Set(keptStarters(state.currentStarters ?? [], state.roster, state.canFill ?? (() => false), incoming).map((n) => n.toLowerCase()));
}

function cheapestSwappable(incoming: RailPlayer, state: RosterState, rails: RailConfig): RailPlayer | null {
  const kept = keptFrom(incoming, state);
  // Same-position comparison, so the top-N rail is off here as it is for the
  // same-position drop path in evalPaths; every other rail holds.
  const swapRails: RailConfig = { ...rails, protectTopN: 0 };
  let best: RailPlayer | null = null;
  for (const p of state.roster) {
    if (kept.has(p.name.toLowerCase()) || !swappableFor(incoming, p)) continue;
    if (!canDrop(p.name, state.roster, swapRails).allowed) continue;
    if (!best || p.points < best.points || (p.points === best.points && (p.seasonPoints ?? 0) < (best.seasonPoints ?? 0))) best = p;
  }
  return best;
}

/** A bench swap is same-position only. A better body at another position is
 *  the lineup delta's business: if he would start, the lineup gain shows it;
 *  if he would not, a third tight end for a fifth running back is a worse
 *  bench whatever the raw points say (2026-09-30 replay: Hunter Henry, TE,
 *  131 points, "beat" Kenny Gainwell, RB, 106, and would never have played). */
export function swappable(a: string, b: string): boolean {
  return a === b;
}
/** Swappable for a bench comparison: same position, or the man leaving is
 *  surplus (value.ts markSurplus), whose seat any position may take. */
function swappableFor(incoming: { position: string }, dropped: RailPlayer): boolean {
  return dropped.surplus === true || swappable(incoming.position, dropped.position);
}

interface PathEval {
  path: DropPath;
  drop: string | null;
  gain: number; // starting-lineup ROS delta of taking this path
  benchGain: number; // incoming minus dropped at a swappable position, else 0
  benchPerGame: number; // the same gap per game played, so a bye still to come is not an upgrade
  seasonGain: number; // incoming minus dropped on the full-season projection, the stable number
  seasonLineupGain: number; // the lineup gain with every body at his full-season projection
  priorBenchGain: number | null; // benchGain on the earlier stored day's values; null = unknown
  priorPerGame: number | null; // benchPerGame on the earlier day's values
  priorLineupGain: number | null; // seasonLineupGain's shape on the earlier day's values
  newcomerSurplus: boolean; // beyond the depth cap after this path's move: valued at zero
  against: string | null; // the man benchGain and seasonGain are measured against (the drop, or the cheapest same-position body on a seat path)
  /** A drop only the same-position upgrade rule allows (the top-N rail
   *  protects him). It may serve a bench upgrade, never a lineup-gain add. */
  upgradeOnly?: boolean;
  starts: boolean; // does the add start after it
  reason: string;
  irStash?: string; // set only on the "ir-stash" path
  /** The players on IR after the move, and who the forecast says leaves
   *  when each returns (returnsAcceptable), in the same order. planOne
   *  decides whether those cuts are acceptable. */
  returning?: string[];
  returnCuts?: string[];
  /** The drop is a spare kicker or defense: a seat, not a cut (evalPaths). */
  spare?: boolean;
}

// Rank a path family for tie-breaking when deltas are equal: prefer to drop
// NOBODY. An open bench slot or an IR-stash always beats a straight drop at the
// same lineup delta, because it keeps the roster body it would otherwise cut.
const PATH_RANK: Record<DropPath, number> = { "bench-slot": 0, "ir-stash": 1, drop: 2, none: 3 };

// Enumerate every legal way to fit the incoming player, scored by starting-lineup
// delta. A no-drop path (open bench, or IR-stashing an injured incumbent) drops
// nobody. A drop path is considered ONLY for canDrop-allowed players, so the
// protection rails (top-N, never-drop, the injured-returns stash) are never
// bypassed. Returns paths best-delta first, no-drop winning ties.
function evalPaths(incoming: AvailablePlayer, state: RosterState, cfg: WaiverConfig): PathEval[] {
  const paths: { path: DropPath; drop: string | null; reason: string; irStash?: string; upgradeOnly?: boolean; returnCut?: string | null }[] = [];

  // Every canDrop-ALLOWED player is a candidate drop. canDrop is the authority on
  // what may leave the roster; we pick among the allowed ones by lineup delta.
  // A current-week starter the cut keeps is never on the table (R7, as
  // narrowed on 2026-10-08: a starter is kept only while nobody better can
  // fill his slot this week, the newcomer included. Josh Downs, a bench
  // receiver on the one value starting a bye week at FLEX, was no path for
  // Matthew Golden, 18 ROS better at his position and playing that week,
  // and the add read as "drop Dowdle, +0").
  //
  // One widening (2026-09-30 review): at a flex position (UPGRADE_POSITIONS)
  // a better player at the SAME position may replace a bench player the
  // top-N rail protects. That rail stops a good player being dropped for a
  // streamer; a same-position upgrade leaves the bench stronger where it
  // stood. Without it the swap could only ever reach the two cheapest bench
  // bodies (two quarterbacks fill the top of the list, kicker and defense
  // the bottom), and no free-agent receiver could replace our one bench
  // receiver. Never-drop, the stash, IR and a pending claim's drop are
  // checked with the top-N rail off and still refuse. Such a path is marked
  // upgradeOnly: it serves a bench upgrade and nothing else (see the sort).
  const kept = keptFrom(incoming, state);
  const upgradeRails: RailConfig = { ...cfg.rails, protectTopN: 0 };
  for (const p of state.roster) {
    if (kept.has(p.name.toLowerCase())) continue;
    if (canDrop(p.name, state.roster, cfg.rails).allowed) {
      paths.push({ path: "drop", drop: p.name, reason: `drop ${p.name}` });
      continue;
    }
    const upgrade = UPGRADE_POSITIONS.has(p.position) && swappable(incoming.position, p.position) && incoming.points > p.points;
    if (upgrade && canDrop(p.name, state.roster, upgradeRails).allowed) {
      paths.push({ path: "drop", drop: p.name, reason: `drop ${p.name}`, upgradeOnly: true });
    }
  }

  // A spare kicker or defense (the extra body at his position, not the
  // best there, not a kept starter this week: a rental whose week is over)
  // is a seat, not a cut. Without this a spent rental blocked his own seat:
  // every depth body read as "drop the Bengals, lifts the lineup +0".
  const bestAt = new Map<string, string>();
  for (const p of state.roster) { const b = bestAt.get(p.position); if (!b || (state.roster.find((q) => q.name === b)?.points ?? 0) < p.points) bestAt.set(p.position, p.name); }
  // A kicker or defense with points this week is not spare either: a
  // rental who starts Thursday is "spare" to the roster read until the
  // lineup guard writes the leg (second review, 2026-10-06).
  const isSpare = (name: string | null): boolean => {
    const p = name ? state.roster.find((q) => q.name === name) : undefined;
    return !!p && SWAP_POSITIONS.has(p.position) && bestAt.get(p.position) !== p.name && !kept.has(p.name.toLowerCase())
      && (state.weekPoints?.get(p.name) ?? 0) === 0;
  };
  const evals = paths.map((p) => {
    const spare = isSpare(p.drop);
    return { ...p, ...lineupDelta(incoming, p.drop, state, cfg.rails, spare), spare } as PathEval;
  });
  // Best lineup gain first; among equals drop nobody; then the bigger bench
  // gain (the cheapest body at the newcomer's own position, so a back
  // arriving costs a back and the one tight end behind the starter stays);
  // and finally, among drops that still tie, the cheapest body by the cut
  // order. Never list order: that is how an 80-point back went before a
  // 5-point second defense.
  const cutKey = (e: { drop: string | null }): [number, number, string] => {
    const p = e.drop ? state.roster.find((r) => r.name === e.drop) : undefined;
    return p ? [p.points, p.seasonPoints ?? 0, p.name] : [Number.POSITIVE_INFINITY, 0, ""];
  };
  // A spare's seat ranks just behind a truly open one: nobody leaves while a slot is open.
  const rank = (e: PathEval): number => (e.spare ? PATH_RANK["bench-slot"] + 0.5 : PATH_RANK[e.path]);
  const order = (a: PathEval, b: PathEval): number => {
    const d = b.gain - a.gain || rank(a) - rank(b) || b.benchGain - a.benchGain;
    if (d) return d;
    const [ap, as, an] = cutKey(a); const [bp, bs, bn] = cutKey(b);
    return ap - bp || as - bs || an.localeCompare(bn);
  };
  // When the lineup gain alone justifies the add (he starts, by enough), the
  // ordinary rails decide who leaves, exactly as before the widening: a
  // top-N-protected player is never cut to make room for a starter while an
  // unprotected body exists. Only an add that can count as nothing but a
  // bench upgrade may reach past the top-N rail.
  const lineupEnough = (e: { gain: number; starts: boolean }): boolean => incoming.onWaivers && !state.priorityFree
    ? e.gain >= cfg.claimMarginPts && (e.starts || !cfg.claimMustStart)
    : e.gain >= cfg.freeAddMarginPts;
  const ordinary = evals.filter((e) => !e.upgradeOnly).sort(order);
  const direct = ordinary[0] && lineupEnough(ordinary[0]) ? ordinary : evals.sort(order);
  const starterNames = state.currentStarters ?? [];
  const noDrop = (stash: string | null = null): Delta => lineupDelta(incoming, null, state, cfg.rails, false, stash);
  // Who leaves when each player on IR after the move comes back. A return
  // with no legal cut at all is not offered (the activation would be stuck).
  const forecast = (active: RailPlayer[], reserveAfter: RailPlayer[], dropName: string | null = null): { returning: string[]; returnCuts: string[] } | null => {
    const incomingStarts = weekSolve(incoming, dropName, state).lift > 0;
    const r = returnsAcceptable({ active, reserveAfter, incoming, directDrop: null, currentStarters: starterNames, rails: cfg.rails, slots: state.startingSlots, incomingStarts, canFill: state.canFill });
    if (r.cuts.some((c) => c.cut === null)) return null;
    return { returning: r.cuts.map((c) => c.returning), returnCuts: r.cuts.map((c) => c.cut!) };
  };

  // AN OPEN SLOT is a seat, however it arose (Filip, 2026-10-06: "take
  // advantage of IR"). When a player of ours is on IR the seat is checked
  // against his return the same way a stash is: whoever the activation
  // would cut then must be somebody this move may cost anyway (planOne).
  // A drop path is forecast too: the man dropped is allowed as a return
  // cut, nobody else new (2026-10-06 review: seat Tre Tucker by parking
  // Etienne, then drop Tucker for Malik Washington as a bench upgrade, and
  // Etienne's return cut Mark Andrews after all).
  const out: PathEval[] = direct.map((e) => {
    if (!e.drop || !(state.reserve ?? []).length) return e;
    const f = forecast(state.roster.filter((p) => p.name !== e.drop), state.reserve ?? [], e.drop);
    return f ? { ...e, ...f } : { ...e, returning: ["?"], returnCuts: ["?"] };
  });
  if (state.openBenchSlots > 0) {
    const f = forecast(state.roster, state.reserve ?? []);
    if (f) out.push({ path: "bench-slot", drop: null, ...noDrop(), ...f, reason: "into an open bench slot (no drop)" });
  }

  // THE IR STASH (Filip, 2026-10-06: "take advantage of IR"). An IR slot
  // with an injured incumbent frees an active slot without cutting anyone
  // today, for any add. It is a deferred drop: he comes back, and the
  // activation cuts the lowest rest-of-season value then (roster-fit.ts).
  // Eligibility is the league's flags and nothing else: a playoff-return
  // stash who is merely Questionable is not IR-eligible, and Sleeper
  // refused exactly that write on 2026-09-22. Longest absence first
  // (stashCandidates), never a current starter.
  const stashable = stashCandidates({ ...state, stashLocked: state.stashLocked ?? null }, cfg)[0];
  if (state.openIrSlots > 0 && stashable) {
    const active = state.roster.filter((p) => p.name !== stashable.name);
    const f = forecast(active, [...(state.reserve ?? []), stashable]);
    if (f) {
      const own = f.returnCuts[f.returning.indexOf(stashable.name)];
      out.push({ path: "ir-stash", drop: null, irStash: stashable.name, ...noDrop(stashable.name), ...f,
        reason: `stash ${stashable.name} (${stashable.injuryStatus ?? "injured"}) on IR (no drop; on his return ${own === incoming.name ? "the newcomer" : own === stashable.name ? "he himself" : own} goes)` });
    }
  }
  return out.sort(order);
}

// With no league flags only IR and PUP qualify. The live run always passes the
// league's real flags through RosterState.irEligible.
const NO_FLAGS: Settings = { num_teams: 0, playoff_teams: 0, playoff_week_start: 0, trade_deadline: 0, waiver_budget: 0, max_keepers: 0, disable_trades: 0 };
function defaultIrEligible(status?: string | null): boolean {
  return ruleIrEligible(status, NO_FLAGS);
}

/** Rostered players who may go to IR, longest expected absence first:
 *  eligible under the league's flags, not on the never-drop list, not a
 *  current starter, not a pending claim's add (not ours yet). A player the
 *  NFL has parked (IR, PUP, suspended) before a game-day Out; among the
 *  Out, the one with the smaller share of his season left in the
 *  rest-of-season table, since the table already prices the weeks he
 *  misses. A one-week hamstring flips to Questionable by Thursday, the
 *  roster is then invalid and every lineup write is refused until the
 *  activation (reserve-reconcile.ts), which the week's games lock; the
 *  seat is worth most when its man stays away.
 *
 *  `stashLocked` is required, so no caller can forget it: the men Sleeper
 *  will not move to IR this week (his game has kicked off, or the write was
 *  refused) are not candidates. Mon 2026-12-07 the plan was "add Charbonnet,
 *  stash Jayden Daniels" and WAS had played Sunday. `null` = none known. */
export function stashCandidates(state: Pick<RosterState, "roster" | "irEligible" | "currentStarters"> & { stashLocked: ReadonlySet<string> | null }, cfg: Pick<WaiverConfig, "rails">): RailPlayer[] {
  const irEligible = state.irEligible ?? defaultIrEligible;
  const starters = new Set((state.currentStarters ?? []).map((n) => n.toLowerCase()));
  const never = new Set((cfg.rails.neverDrop ?? []).map((n) => n.toLowerCase()));
  const long = (p: RailPlayer): number => (LONG_ABSENCE.has((p.injuryStatus ?? "").toUpperCase()) ? 0 : 1);
  const left = (p: RailPlayer): number => ((p.seasonPoints ?? 0) > 0 ? p.points / p.seasonPoints! : 1);
  return state.roster
    .filter((p) => !p.claimAdd && irEligible(p.injuryStatus) && !never.has(p.name.toLowerCase()) && !starters.has(p.name.toLowerCase()) && !state.stashLocked?.has(p.name))
    .sort((a, b) => long(a) - long(b) || Number(b.returnsBeforePlayoffs ?? false) - Number(a.returnsBeforePlayoffs ?? false) || left(a) - left(b) || b.points - a.points);
}

// Bye tie-break for one move, in the same spirit as trade-fair.ts byeRelief.
// `crowdedByes` is the set of upcoming weeks where our STARTERS on bye are at or
// over the crowded threshold (computed by upcomingByeCrunch from a lookahead).
// The add earns a credit if it plays through a crowded week and a debit if it is
// itself on one; a drop that thins a crowded week also earns a credit. This is a
// RANKING nudge only and never a gate, so it can reorder two comparable moves but
// can never turn a lineup-negative move into an accepted one (the week-8 lesson:
// a bye relieves one week of seventeen, it is not worth a bad add).
function byeCreditFor(
  incoming: AvailablePlayer,
  dropped: RailPlayer | null,
  crowdedByes: Set<number>,
  cfg: WaiverConfig,
): number {
  if (crowdedByes.size === 0) return 0;
  let credit = 0;
  if (incoming.bye != null && crowdedByes.has(incoming.bye)) credit -= cfg.byeReliefPts; // deepens the hole
  else credit += cfg.byeReliefPts; // an available body through the crowded week
  if (dropped?.bye != null && crowdedByes.has(dropped.bye)) credit += cfg.byeReliefPts; // thinning it out
  return credit;
}

/** THIS week's lineup gain of the move, from RosterState.weekPoints: the
 *  best lineup this week with the newcomer in and the drop out, against
 *  today's. Zero when the week table is absent or he has no points this
 *  week (bye, out, or his game has been played). The lineup guard makes the
 *  same choice on the same numbers, so a positive answer here is a starter
 *  this week.
 *
 *  Both lineups are solved over the slots still OPEN (state.weekLock): a
 *  starter whose game has kicked off holds his slot on both sides while he
 *  is ours, and a bench body whose game has kicked off cannot come in. So a
 *  newcomer is measured against the weakest man he can still replace, and
 *  gains nothing when no open slot takes him. Until 2026-11-15 the solve
 *  was free over the whole roster: on a Sunday morning Zach Charbonnet
 *  (12.4) read as +2.2 over Stefon Diggs (10.2), who had played on
 *  Thursday, where the open FLEX he could take was worth +1.0. */
export function weekLineupGain(incoming: AvailablePlayer, dropName: string | null, state: RosterState): number {
  return weekSolve(incoming, dropName, state).gain;
}

/** weekLineupGain and its two parts. `lift` is what the open slots gain
 *  with the newcomer in and the drop out, before the cost of a pinned
 *  drop: above zero he takes an open slot this week, whoever leaves. */
function weekSolve(incoming: AvailablePlayer, dropName: string | null, state: RosterState): { gain: number; lift: number } {
  const wp = state.weekPoints;
  if (!wp) return { gain: 0, lift: 0 };
  // A newcomer with nothing this week (bye, out, his game played) adds
  // nothing, but the drop still costs what it costs: until 2026-10-09 the
  // answer was 0 for him whoever left.
  const mine = Math.max(0, wp.get(incoming.name) ?? 0);
  const week = (p: RailPlayer): LineupPlayer => ({ playerId: p.name, name: p.name, position: p.position, points: wp.get(p.name) ?? 0 });
  const begun = state.weekLock?.begun;
  const pinned = state.startingSlots.map((_, i) => { const n = state.weekLock?.slots[i] ?? null; return n && begun!.has(n) ? n : null; });
  const openSlots = state.startingSlots.filter((_, i) => pinned[i] === null);
  // A pinned starter scores the same on both sides, so he is left out of
  // both; a kicked-off bench body is out of both too.
  const movable = state.roster.filter((p) => !begun?.has(p.name));
  const baseline = solveLineup(movable.map(week), openSlots).total;
  const kept = movable.filter((p) => p.name !== dropName).map(week);
  const after = solveLineup([...kept, { playerId: incoming.name, name: incoming.name, position: incoming.position, points: mine }], openSlots).total;
  // The drop of a pinned starter still costs the week his points, as it
  // did under the free solve: he plays for us this week, nobody can take
  // his slot, and what Sleeper scores for a starter dropped after his
  // kickoff was never observed. The week wait holds that swap (verdict).
  const pinnedDrop = dropName !== null && pinned.includes(dropName) ? Math.max(0, wp.get(dropName) ?? 0) : 0;
  return { gain: Math.round((after - pinnedDrop - baseline) * 10) / 10, lift: Math.round((after - baseline) * 10) / 10 };
}

// Plan a single available player into a decisive move. `crowdedByes` is optional
// and defaults to none, so the bye term is inert unless the caller supplies the
// lookahead result; every existing gate is unchanged.
export function planOne(
  incoming: AvailablePlayer,
  state: RosterState,
  cfg: WaiverConfig = DEFAULT_WAIVERS,
  crowdedByes: Set<number> = new Set(),
): WaiverMove {
  const { move, refusedDrop } = firstPass(incoming, state, cfg, crowdedByes);
  // A man who has lost his week (lost-week.ts) reads near zero, so he is the
  // cheapest drop and the first path. When the season refuses to cut him, the
  // answer is the planner's own for a roster where he, and only he, is on the
  // never-drop list: the rails choose who is next and that one path is judged
  // like any first pass, its day check, week wait and health-read request
  // included. No walk down the list (second review, 2027-01-02); it goes on
  // only past another man the season refuses to cut. Any other refusal (the
  // day check on a man the season would let go) is the answer itself: he may
  // be the cut tomorrow, and nobody is cut in his place today (third review).
  // The first answer, which names the held man, stands when the next one is
  // nothing at all (a skip).
  if (refusedDrop === null) return move;
  const without: WaiverConfig = { ...cfg, rails: { ...cfg.rails, neverDrop: [...cfg.rails.neverDrop, refusedDrop] } };
  const next = planOne(incoming, state, without, crowdedByes);
  return next.kind === "skip" ? move : next;
}

/** planOne before it looks past a held man. `refusedDrop` is the man this
 *  answer would have dropped, when it is no move and the season does not let
 *  that lost week's man go even for a free add; the verdict that applies the
 *  bar says so. */
export function firstPass(
  incoming: AvailablePlayer,
  state: RosterState,
  cfg: WaiverConfig = DEFAULT_WAIVERS,
  crowdedByes: Set<number> = new Set(),
): { move: WaiverMove; refusedDrop: string | null } {
  const only = (move: WaiverMove): { move: WaiverMove; refusedDrop: string | null } => ({ move, refusedDrop: null });
  const base = { add: incoming.name, position: incoming.position, onWaivers: incoming.onWaivers };
  const note = (kind: "skip" | "wait", reason: string): WaiverMove =>
    ({ ...base, kind, drop: null, dropPath: "none", irStash: null, rental: false, weekGainPts: 0, gainPts: 0, benchGainPts: 0, startsForUs: false, priorityWorthy: false, byeCredit: 0, depthPts: 0, score: 0, reason });
  const skip = (reason: string): WaiverMove => note("skip", reason);
  // Locked: Sleeper takes neither an add nor a claim for him until the
  // weekly clear (a bye team's man from the week's first kickoff; Reichard,
  // 2026-10-16, six refused claims). Nothing to file; the Wednesday run
  // sees him as a free agent and plans him on his merits then.
  if (incoming.locked) return only(note("wait", "neither addable nor claimable until Wednesday's waiver clear (his team's bye week, or Sleeper refused the claim as past its time); the Wednesday free-agent run plans him afresh"));

  const paths = evalPaths(incoming, state, cfg);
  if (!paths.length) return only(skip("no legal path: nothing on the roster may be dropped and no slot is open"));
  // A seat that drops nobody today (an open slot, an IR stash) is a deferred
  // drop when a player of ours is on IR: whoever the activation cuts on his
  // return must be somebody this move may cost anyway. The newcomer
  // himself (a rental, or a body who turned out worse), the returning man
  // (a fringe body, released), the man this move drops today ...
  // ... or the man the roster would shed first anyway: the lowest value
  // that is not a starter, who goes on the next return whatever this move
  // does (Croskey-Merritt on 2026-10-06: the direct path's drop for Harvey,
  // and the cut when a rental starts and Dowdle comes back early).
  // The ONE value decides who goes on a return (Filip, 2026-09-30: one
  // number). The forecast refuses a seat only when a return would have no
  // legal cut at all, or would reach somebody this move neither names nor
  // leaves as the first-shed man; it names him in the reason otherwise.
  const shedFirst = (roster: RailPlayer[]): string | null => {
    const then = roster.map((p) => ({ ...p, claimAdd: false }));
    return chooseForcedDrops(then, 1, undefined, keptStarters(state.currentStarters ?? [], then, state.canFill ?? (() => false)), cfg.rails, state.startingSlots)[0]?.name ?? null;
  };
  const cutFirst = shedFirst(state.roster);
  const seatOk = (e: PathEval): boolean => {
    if (!e.returnCuts?.length) return true;
    if (e.returnCuts.includes("?")) return false; // a return with no legal cut: the activation would be stuck
    const afterDrop = e.drop ? shedFirst(state.roster.filter((p) => p.name !== e.drop)) : null;
    const allowed = new Set([incoming.name, ...(e.returning ?? []), e.drop, cutFirst, afterDrop]);
    return e.returnCuts.every((c) => allowed.has(c));
  };
  const best = paths.find(seatOk);
  if (!best) return only(skip("no seat: every way in leaves a return cut the move does not pay for"));
  const said = { cutRefused: false };
  const move = verdict(best, said);
  const isMove = move.kind === "free-add" || move.kind === "waiver-claim";
  // Only a drop: a seat path measured against him cuts nobody.
  return { move, refusedDrop: !isMove && said.cutRefused && best.drop === best.against ? best.drop : null };

  function verdict(best: PathEval, said: { cutRefused: boolean }): WaiverMove {
  const { gain, starts, path, drop, benchGain, benchPerGame, seasonGain, seasonLineupGain, priorBenchGain, priorPerGame, priorLineupGain, against, newcomerSurplus } = best;
  const irStash = best.irStash ?? null;
  const weeks = Math.max(1, state.weeksLeft ?? 14);
  // Last in the waiver order: a successful claim moves us nowhere, so a
  // claim is gated like a free add (Filip, 2026-10-06, filing a one-week
  // defense from the back of the queue). The priority bars stay for a
  // position worth keeping.
  const free = !incoming.onWaivers || !!state.priorityFree;
  const swapBar = cfg.benchSwapMarginPerWeek * weeks;
  // Who leaves later because of this seat, the newcomer himself aside.
  const laterCost = (best.returnCuts ?? []).filter((c) => c !== incoming.name);
  // A bench swap is a deferred swap when the seat costs a man, today (a drop)
  // or later: a stash whose return cuts him, or an open seat whose man on IR
  // returns and cuts him. The free add's reading, wide: no priority is at
  // stake. Tue 2026-12-08 the same Charbonnet claim was "worth a priority
  // burn" through a stash of Daniels and "do NOT claim" once the stash was
  // done, the roster economics unchanged; the claim's own, stricter reading
  // (`claimSwap`) follows.
  const deferredSwap = drop !== null || path === "ir-stash" || laterCost.length > 0;
  // The CLAIM reads a later cost more strictly: a claim burns waiver priority,
  // the free add costs none, so a later cost may promote a claim only when it
  // is a cut the forecast really makes of the very man the newcomer is
  // measured against, with no seat left for the return. The path is the open
  // bench slot, it is the last open seat (a second seat takes the return and
  // nobody is ever cut), and `against` is on the active roster and is the man
  // the return cuts. Three phantoms the wider reading let through (2026-12-08
  // review): two open seats; a man on reserve worth nothing, who is the
  // return cut himself; a zero-value receiver on reserve while the newcomer
  // is measured against a back. The stash path and a drop are real costs as
  // before. A claim through a no-drop seat files on its first look: a claim
  // writes no cut, and the day, season and health checks bind it.
  const claimSwapBar = cfg.benchClaimMarginPerWeek * weeks;
  // Both in total and per game played (lineupDelta): a bye still to come is
  // not an upgrade.
  // Never at kicker or defense: they are not bench depth, and a "better"
  // spare who never plays would churn the seat of a rental who does.
  const benchable = !SWAP_POSITIONS.has(incoming.position);
  // THE STABLE CHECK (Filip, 2026-09-30: "if the numbers you are checking
  // can swing ... you're checking the wrong numbers"; the brief: before
  // trusting a Tuesday swap, check the static season projection). A
  // newcomer who is not playing now (value.ts NOT_PLAYING: IR, PUP, Out
  // and the rest) carries a rest-of-season feed built on an assumed
  // return, and the feed re-rates every Tuesday. Zach Charbonnet, on PUP
  // after ACL surgery with no game played, read 109 ROS as if he played
  // from week 6, and 67 on the season (RB55), against Rico Dowdle's 104
  // and 161; the week-6 re-rate took Dowdle's played game out and cleared
  // the bar by 0.2 a week. For such a newcomer the swap must hold on the
  // full-season projection too, by the same per-week margin over the whole
  // season. A newcomer who plays is judged on the one value as before: the
  // Golden-for-Downs swap (154 against 136 ROS, 170 against 172 season)
  // stands, because his feed is his games, not a guess at a return.
  // The same for the lineup gain: a newcomer not playing now whose feed
  // makes him a rest-of-season starter must start on the season lineup too,
  // by the same bar (the reviewer of this fix: a feed of 220 on a season of
  // 60 cut Dowdle as "starts for us +60"). Every status in the set, a
  // game-day Out included: the check holds for the week of the tag only,
  // and a cut in doubt is no cut.
  const droppedPlayer = drop ? state.roster.find((p) => p.name === drop) ?? null : null;
  const needsDrop = drop !== null;
  // THE HEALTH READ (review of 2026-12-05). On Thu 12-03 at 10:40 the bot
  // free-added Chimere Dike (WR, ROS 56.9, 89.4 on the season) and dropped
  // Jordyn Tyson (healthy, ROS 51.6, 111 on the season) as "bench upgrade
  // +5.3 ROS (1.1/week)". Dike had hurt his shoulder in his last game, missed
  // practice that day, and on 12-04 the team said he needs surgery and is
  // done for the season. The feed read 56.9 on both days, so the day check
  // passed, and his status was empty, so the stable check above never
  // applied: the only health test on a newcomer was the NOT_PLAYING flag.
  // Before a move costs a skill man his seat, the newcomer's health is read
  // from more than that flag. A newcomer with any designation (Questionable
  // included), a missed or limited practice this week, or an injury in his
  // last game is in doubt (health.ts healthDoubt), and a doubted newcomer is
  // held like a not-playing one: every season bar that binds him binds the
  // doubted man. A newcomer the reporting has put out for the season is no
  // add at all. A newcomer whose health has not been read, for a caller that
  // reads it (RosterState.healthRead), is unknown: the move waits and the
  // runner reads him (needsHealth), then plans again. A seat that costs
  // nobody (an open slot, a stash whose only return cut is the newcomer, a
  // spare kicker or defense) is not bound, nor is a defense newcomer.
  const costsMan = (needsDrop && !best.spare && !(droppedPlayer && SWAP_POSITIONS.has(droppedPlayer.position))) || laterCost.length > 0;
  const doubt = costsMan ? healthDoubt(incoming) : null;
  const held = notPlaying(incoming.injuryStatus) || doubt !== null;
  // THE SAME CHECK ON THE CUT (review of 2026-10-31). The man a swap drops
  // loses his week from the one value the day he is ruled Out, and his
  // backup gains it: RJ Harvey (RB37, 144 on the season) went 94 -> 82 -> 74
  // on one knee designation while Jonah Coleman, his own backup (RB59, 64),
  // rose to 100, and the 10-30 free add cut Harvey for him on a 26-point
  // gap built on a news feed. A drop is for the season, so a swap whose cut
  // (or, for a seat, the man the add is measured against) is not playing
  // now holds to the season projection by the same bar; otherwise the free
  // add waits for the Tuesday re-rate, like the week wait, and a claim is
  // not filed. Never a kicker or defense: his swap is the stream's free body
  // for the week, never a drop for the season. Never a long absence (IR,
  // PUP, suspended): that feed is the real length, and a man on it with no
  // season left would hold his seat for ever. The bench checks are measured
  // against him whatever the path; the lineup checks hold only when he is
  // the cut, now or on a return (a seat path's comparison body is not the
  // man the lineup number depends on), and on the defect's own quantity:
  // the newcomer's season points against his, by the swap's per-week bar.
  const againstPlayer = against ? state.roster.find((p) => p.name === against) ?? null : null;
  const laterSwap = path === "bench-slot" && state.openBenchSlots <= 1 && !!againstPlayer && laterCost.includes(againstPlayer.name);
  const claimSwap = drop !== null || path === "ir-stash" || laterSwap;
  // "Lost his week" is lost-week.ts: the tag, our report, or a feed week of
  // zero. In the last scoring week a stash has no return and so no later
  // cost, whoever its add is measured against: nothing there is held, or it
  // would wait for a re-rate that never comes (2027-01-02, McCaffrey and
  // Smith Out).
  const stashInLastWeek = state.weeksLeft === 1 && path === "ir-stash";
  const lostAgainst = againstPlayer && !stashInLastWeek ? lostWeek(againstPlayer) : null;
  const heldCut = lostAgainst !== null;
  const heldCutLineup = heldCut && (against === drop || laterCost.includes(against!));
  const unstable = held || heldCut;
  const unstableWhy = notPlaying(incoming.injuryStatus)
    ? `he is not playing now (${incoming.injuryStatus}) and the feed assumes his return`
    : doubt !== null
    ? `his health is in doubt (${doubt}) and the feed has not sized it`
    : lostAgainst ?? "";
  const cutSeasonBar = cfg.benchSwapMarginPerWeek * LAST_WEEK;
  const cutSeasonClaimBar = cfg.benchClaimMarginPerWeek * LAST_WEEK;
  // Does the season let the lost week's man be cut: for an add at no priority
  // cost, and for a claim that burns it. The planner looks past him (planOne)
  // only when the add bar refuses. Between the two bars the season would let
  // him go for a free add, so the missed claim bar is the answer: a claim
  // cutting the next man, never season-checked, would cost more than the one
  // refused (third review, 2027-01-02).
  const cutClears = !heldCut || seasonGain >= cutSeasonBar;
  const cutClearsClaim = !heldCut || seasonGain >= cutSeasonClaimBar;
  said.cutRefused = !cutClears;
  const seasonSwap = (!held || seasonGain >= cutSeasonBar) && cutClears;
  const seasonClaim = (!held || seasonGain >= cutSeasonClaimBar) && cutClearsClaim;
  const seasonLineup = (!held || seasonLineupGain >= cfg.freeAddMarginPts) && (!heldCutLineup || cutClears);
  const seasonLineupClaim = (!held || seasonLineupGain >= cfg.claimMarginPts) && (!heldCutLineup || cutClearsClaim);
  // THE DAY CHECK (review of 2026-12-02). On Wed 12-02 the planner cut Jordyn
  // Tyson (WR, ROS 51.6, 111 on the season) for Chimere Dike (WR, ROS 56.9,
  // 89 on the season) as "bench upgrade +5.3 ROS (1.1/week)", both men healthy
  // and playing, so neither check above applied. The day before, Tyson read
  // 55.5 (11.1/week) and Dike 48.5 or lower: the margin was -1.4/week or
  // lower. One day's feed re-rate decided a cut for the season (Filip: "if a
  // player is the weakest one day and the strongest the next day, you're
  // checking the wrong numbers"; in doubt, no cut). The engine stored no value
  // history, so no code could see it. Now a move that costs a skill man his
  // seat, today or on a forecast return, must clear its bar on TWO days'
  // values: today's live value and the stored value of the most recent
  // earlier ET day (value-history.ts, RailPlayer.priorPoints). Either route
  // (lineup gain, or bench upgrade per week and per game) justifying the move
  // on the earlier day is enough: a man who was a bench upgrade yesterday and
  // starts today has not appeared overnight. No earlier day stored, or a man
  // missing from its table, is unknown: the move waits (no numbers, no
  // decision). It never binds a move that costs nobody (an open seat, an IR
  // stash whose only return cut is the newcomer, a spare kicker or defense),
  // a kicker-for-kicker or defense swap, the stream (planStream) or a forced
  // cut (a reserve activation, over the cap). Golden for Downs (154 against
  // 136 ROS, 170 against 172 season, a healthy newcomer) stands once its
  // margin holds on two days' values. `state.prior === undefined` turns the
  // check off for callers that keep no history.
  const dayBound = state.prior !== undefined && costsMan;
  // The earlier lineup gain is a rest-of-season total over the earlier day's
  // weeks left; the bar is for today's. Across a week rollover it is scaled
  // to today's horizon.
  const priorLineupToday = priorLineupGain !== null && state.prior ? Math.round(priorLineupGain * (weeks / state.prior.weeksLeft) * 10) / 10 : null;
  const dayRoute = (lineupBar: number, perWeekBar: number): boolean => !dayBound || (!!state.prior
    && ((priorLineupToday !== null && priorLineupToday >= lineupBar)
      || (benchable && priorBenchGain !== null && priorPerGame !== null
        && priorBenchGain >= perWeekBar * state.prior.weeksLeft && priorPerGame >= perWeekBar)));
  const dayFree = dayRoute(cfg.freeAddMarginPts, cfg.benchSwapMarginPerWeek);
  const dayClaim = dayRoute(cfg.claimMarginPts, cfg.benchClaimMarginPerWeek);
  const stableSwap = seasonSwap && dayFree;
  const stableClaim = seasonClaim && dayClaim;
  const stableLineup = seasonLineup && dayFree;
  const stableLineupClaim = seasonLineupClaim && dayClaim;
  /** Why the earlier day does not carry the move, for the reason text. */
  const dayWhy = (kind: "lineup" | "bench", todayText: string, lineupBar: number, perWeekBar: number): string => {
    const prior = state.prior;
    if (!prior) return `${todayText}, but no earlier day's value is stored: no cut on a margin one day old`;
    // The lineup gain is unknown for any man who counts today; name a starter first.
    const starters = new Set(state.currentStarters ?? []);
    const lacks = kind === "lineup"
      ? [incoming, ...state.roster.filter((p) => starters.has(p.name)), ...state.roster.filter((p) => p.points > 0)].find((p) => p.priorPoints === undefined)
      : [incoming, againstPlayer].find((p) => p && p.priorPoints === undefined);
    const unknown = kind === "lineup" ? priorLineupToday === null : priorBenchGain === null;
    if (unknown) return `${todayText}, but ${lacks?.name ?? "a man"} has no value on ${prior.day}: no cut on a margin one day old`;
    return kind === "lineup"
      ? `${todayText}, but ${priorLineupToday! >= 0 ? "+" : ""}${priorLineupToday} on ${prior.day}'s value (needs ${lineupBar} on both days): no cut on a margin one day old`
      : `${todayText}, but on ${prior.day}'s value he was ${(priorBenchGain! / prior.weeksLeft).toFixed(1)}/week against ${against ?? "the man he would replace"} (needs ${perWeekBar}/week on both days): no cut on a margin one day old`;
  };
  /** The season reading behind a failed lineup check when the cut is the unstable side: the newcomer's gap to him. */
  const cutGapWhy = (cutNeeds: number): string => `on the season projection he is ${seasonGain >= 0 ? "+" : ""}${seasonGain} against ${against} (needs ${cutNeeds}/week over the season)`;
  const seasonLineupText = `${seasonLineupGain >= 0 ? "+" : ""}${seasonLineupGain}`;
  // A seat whose later cut is the first-shed man is a deferred swap too.
  const benchUpgrade = benchable && deferredSwap && benchGain >= swapBar && benchPerGame >= cfg.benchSwapMarginPerWeek && stableSwap;
  const byeCredit = byeCreditFor(incoming, droppedPlayer, crowdedByes, cfg);
  const byeNote =
    byeCredit > 0 ? " [plays through a crowded upcoming bye]" : byeCredit < 0 ? " [on a crowded upcoming bye]" : "";

  // A seat that drops nobody today costs the roster whatever the returns
  // cut later, the newcomer himself aside: a seat he keeps only as long as
  // he is worth it costs nobody else anything.
  // A spare kicker or defense is a seat (evalPaths), so dropping him costs
  // nothing; the two looks still apply to the drop (claim-exec moveCost).
  const costsSomething = (needsDrop && !best.spare) || laterCost.length > 0;
  // A free agent into an open bench slot is judged, and ranked, on what the
  // extra body is worth to the team. Claims and waits keep the lineup gain:
  // they are priced in waiver priority, not in a slot.
  const costless = !costsSomething && free;
  // A kicker or a defense is never bench depth: his bye is covered by a swap
  // in the bye week itself (streaming.ts). One is taken into an open slot
  // when we hold nobody at the position (any gain: the slot scores zero),
  // or when he starts and lifts the lineup by the margin an add with a drop
  // must clear. Without this, the week a spare kicker would cover made him
  // worth nearly as much as a fifth receiver (2026-09-30 replay: 4.7
  // against 5.1).
  const noneAtPosition = !state.roster.some((p) => p.position === incoming.position);
  const depthPts = !costless ? 0
    : DEPTH_POSITIONS.has(incoming.position) ? depthGain(incoming, state, irStash)
    : starts && gain > 0 && (noneAtPosition || gain >= cfg.freeAddMarginPts) ? gain : 0;
  // Below this an extra body is noise: 27 of the 70 best free agents of
  // 2026-09-30 cleared zero, down to an 83-point back worth 0.1.
  const depthFloor = DEPTH_POSITIONS.has(incoming.position) ? cfg.openSlotMinPts : 0;
  // THE ONE-WEEK RENTAL (Filip, 2026-10-06). This week's lineup gain, into
  // a seat that costs the season nothing: an open slot; a stash whose
  // return cut is the newcomer; or the slot of a body at his own position
  // (kicker and defense count as one, the two streamable positions) worth
  // no more than him for the rest of the season, a rental from an earlier
  // week. Never by cutting a season body: that is a drop for the season
  // against one week of points, the trade the value rule forbids; and
  // never across positions on raw points, the draft-night trap (a receiver
  // for a fifth back is not "worth more", he is depth somewhere else).
  const weekGain = weekLineupGain(incoming, drop, state);
  const likeForLike = (a: string, b: string): boolean => swappable(a, b) || (SWAP_POSITIONS.has(a) && SWAP_POSITIONS.has(b));
  // Later: nobody leaves but the newcomer, a returning fringe man, or the
  // body the roster sheds first anyway (a rental who starts keeps his seat
  // on an early return, and the cut lands on that man; he is the lowest
  // value on the roster and goes on the next move whatever this one does).
  // The seat's body is judged on the one value, so an Out season body reads
  // as a spent rental the week his feed loses his game (Harvey, 10-30): a
  // skill-position body who has lost his week keeps his seat unless the season
  // projection also puts him under the newcomer.
  // With history kept, a skill body is also a spent rental only if on the
  // earlier day too he was worth no more than the newcomer (the day check).
  const seatStable = (p: RailPlayer): boolean => SWAP_POSITIONS.has(p.position)
    || ((lostWeek(p) === null || (p.seasonPoints ?? 0) <= (incoming.seasonPoints ?? 0))
      && (state.prior === undefined || (state.prior !== null && p.priorPoints !== undefined && incoming.priorPoints !== undefined && p.priorPoints <= incoming.priorPoints)));
  const seatFree = laterCost.every((c) => (best.returning ?? []).includes(c) || c === cutFirst)
    && (!needsDrop || !!best.spare || (!!droppedPlayer && likeForLike(incoming.position, droppedPlayer.position) && droppedPlayer.points <= incoming.points && seatStable(droppedPlayer)));
  // Never the seat of a body the top-N rail protects (an upgradeOnly path):
  // a starter-tier player is not rented over for one week of points, however
  // small the one-value gap the newcomer clears him by (the 2026-10-08
  // review: a 140-point receiver with an 18-point week would have cut Josh
  // Downs, 136 and starting, as a "rental").
  const rentalOk = weekGain >= cfg.weekRentalMinPts && seatFree && gain >= 0 && !best.upgradeOnly && doubt === null;
  // THE WEEK WAIT (review of 2026-10-09). A free add the season justifies
  // that LOWERS this week's lineup by cutting a man who plays for us this
  // week waits for the week: Romeo Doubs, rented into DeVonta Smith's IR
  // seat for +2.3 in week 5 and started at FLEX, was cut 31 minutes later
  // for Jakobi Meyers, 20 ROS better and 4 points worse that week, before
  // his Sunday game. The wait holds while his points this week count: from
  // his kickoff Sleeper locks him ("wait until this week's games are
  // complete") and every unrostered man is on waivers until Wednesday, so
  // the swap lands on the Wednesday free-agent run, judged on the new
  // week's numbers, exposed to a rival in between (the one-value swap is a
  // bench upgrade, and a bench body is rarely contested). A man with no
  // points this week (bye, out, a spare) costs the week nothing either way.
  // Golden for Downs (14.3 against 12.1 that week) lifts the week and goes
  // at once. A CLAIM is never held: its drop lands at the clear, after the
  // week for the weekly run, and a reaction run that filed nothing would
  // mark a rival's drop reacted and never claim him.
  const playsThisWeek = !!droppedPlayer && (state.weekPoints?.get(droppedPlayer.name) ?? 0) > 0;
  const waitsForWeek = needsDrop && weekGain < 0 && playsThisWeek;
  const move = (kind: MoveKind, priorityWorthy: boolean, rental: boolean, reason: string): WaiverMove => {
    const weekWait = kind === "free-add" && waitsForWeek;
    // A move that would go, for a man we cut, on a newcomer nobody has read:
    // it waits for the read. Not when the week already holds it.
    const needsHealth = !weekWait && (kind === "free-add" || kind === "waiver-claim")
      && state.healthRead === true && costsMan && incoming.position !== "DEF" && incoming.health === undefined;
    const k: MoveKind = weekWait || needsHealth ? "wait" : kind;
    const why = weekWait ? `wait for ${drop}'s week: ${how} lowers this week's lineup by ${-weekGain} while he plays for us, and costs the week nothing once it is over — then ${reason}`
      : needsHealth ? `wait for a health read: no cut for a newcomer whose health has not been read — then ${reason}`
      : reason;
    return { ...base, kind: k, drop, dropPath: path, irStash, rental, weekGainPts: weekGain, gainPts: gain, benchGainPts: benchGain, startsForUs: starts, priorityWorthy: k === kind && priorityWorthy, byeCredit, depthPts,
      ...(needsHealth ? { needsHealth: true } : {}),
      ...(doubt !== null ? { healthDoubt: doubt } : {}),
      score: rental ? weekGain : costless ? depthPts : Math.round((gain + byeCredit) * 10) / 10,
      reason: why + byeNote + (doubt !== null && (k === "free-add" || k === "waiver-claim") ? ` [health in doubt: ${doubt}; the season bar holds]` : "") };
  };

  // A move that would LOWER our starting lineup is never made, whatever the raw
  // point gap suggests. This is the guard against dropping a needed player (our
  // only kicker, say) to roster a higher-scoring but redundant position.
  // The reporting has his season over: no cut for him, whatever the feed reads.
  if (costsMan && incoming.health?.state === "over") {
    return skip(`the reporting has ${incoming.name}'s season over (${incoming.health.why}): no cut for him`);
  }
  if (needsDrop && gain < 0) {
    return skip(`no add improves the lineup without weakening it (best option ${describe(best)} nets ${gain} ROS)`);
  }

  const how = drop ? `drop ${drop}` : path === "ir-stash" ? best.reason : laterSwap || (free && laterCost.length) ? `open bench slot, no drop (on a return ${laterCost.join(", ")} goes)` : "open bench slot, no drop";
  // A newcomer beyond the depth cap after the move is worth zero (asAfterMove):
  // the plain reason, in place of "+0" and "adds only 0".
  const surplusWhy = `${incoming.name} would be the ${(DEPTH_CAP[incoming.position] ?? 0) + 1}rd ${incoming.position} after this move (beyond the depth cap of ${DEPTH_CAP[incoming.position]}): worth zero`;
  if (free) {
    // Costless to our waiver position. Into an open bench slot, take the
    // body only if he is worth something to the team (depthGain): a player
    // who would start in no week and cover nobody is a wasted slot, and a
    // high-scoring one (a third quarterback) also takes a place in the
    // protected top N from a real player. If it entails a drop, require a
    // real lineup improvement, OR a real bench upgrade at a swappable
    // position (the 2026-09-30 rule), OR this week's rental.
    const kind: MoveKind = incoming.onWaivers ? "waiver-claim" : "free-add";
    const label = incoming.onWaivers ? "claim at no priority cost (we are last)" : "free agent, costless";
    const lineupOk = gain >= cfg.freeAddMarginPts && stableLineup;
    if (costsSomething && !lineupOk && !benchUpgrade) {
      if (rentalOk) return move(kind, false, true, `${label} — ${how}; one-week rental, +${weekGain} this week`);
      // A newcomer not playing now is no add (skip); a cut not playing now
      // is the week's number, and the free add waits for the re-rate (wait).
      // A newcomer in doubt on the reporting (not on his status) waits too:
      // the reporting moves in days, the cut is for the season.
      const doubtOnly = doubt !== null && !notPlaying(incoming.injuryStatus);
      const unstableMove = (why: string): WaiverMove => doubtOnly
        ? move("wait", false, false, `wait for his health to settle: ${why}: no cut on a number that can swing`)
        : heldCut && !held
        ? move("wait", false, false, `wait for the Tuesday re-rate: ${why}: no cut on a number that can swing`)
        : skip(`free agent, and ${why}: no cut on a number that can swing`);
      if (!seasonLineup && gain >= cfg.freeAddMarginPts) {
        return unstableMove(`${describe(best)} reads as +${gain} ROS to the lineup, but ${unstableWhy}; ${held ? `on the season projection the lineup gains ${seasonLineupText} (needs ${cfg.freeAddMarginPts})` : cutGapWhy(cfg.benchSwapMarginPerWeek)}`);
      }
      if (!seasonSwap && benchable && benchGain >= swapBar && benchPerGame >= cfg.benchSwapMarginPerWeek) {
        return unstableMove(`${describe(best)} reads as a bench upgrade of +${benchGain} ROS, but ${unstableWhy}; on the season projection he is ${seasonGain >= 0 ? "+" : ""}${seasonGain} against ${against ?? "the man he would replace"} (needs ${cfg.benchSwapMarginPerWeek}/week over the season)`);
      }
      // The season checks pass and today's bar is met; only the earlier day
      // does not carry it. A wait, not a skip: tomorrow's table may.
      if (!dayFree && gain >= cfg.freeAddMarginPts) {
        return move("wait", false, false, `wait for a second day's value: ${dayWhy("lineup", `${describe(best)} reads as +${gain} ROS to the lineup today`, cfg.freeAddMarginPts, cfg.benchSwapMarginPerWeek)}`);
      }
      if (!dayFree && benchable && benchGain >= swapBar && benchPerGame >= cfg.benchSwapMarginPerWeek) {
        return move("wait", false, false, `wait for a second day's value: ${dayWhy("bench", `${describe(best)} reads as a bench upgrade of +${benchGain} ROS today`, cfg.freeAddMarginPts, cfg.benchSwapMarginPerWeek)}`);
      }
      if (newcomerSurplus) return skip(`free agent, but ${surplusWhy} (${describe(best)})`);
      return skip(`free agent, but ${describe(best)} lifts the lineup just +${gain} ROS and the bench ${benchGain >= 0 ? "+" : ""}${benchGain} (${benchPerGame >= 0 ? "+" : ""}${benchPerGame} a game; needs ${cfg.freeAddMarginPts} lineup or ${cfg.benchSwapMarginPerWeek}/week bench, in total and per game)`);
    }
    if (costless && (depthPts <= 0 || depthPts < depthFloor)) {
      if (rentalOk) return move(kind, false, true, `${label} — ${how}; one-week rental, +${weekGain} this week`);
      if (newcomerSurplus) return skip(`free agent and a bench slot is open, but ${surplusWhy}`);
      return skip(DEPTH_POSITIONS.has(incoming.position)
        ? `free agent and a bench slot is open, but he adds only ${depthPts} to the team over the season (needs ${cfg.openSlotMinPts}): no week he would start, nobody he would cover`
        : `free agent and a bench slot is open, but a second ${incoming.position} is not depth and he lifts the lineup just +${gain} ROS (needs ${cfg.freeAddMarginPts})`);
    }
    const why = starts ? `; starts for us (+${gain} ROS)` : benchUpgrade ? `; bench upgrade +${benchGain} ROS (${(benchGain / weeks).toFixed(1)}/week)` : `; +${depthPts} to the team over the season (bye weeks and cover)`;
    return move(kind, false, false, `${label} — ${how}${why}`);
  }

  // On waivers: burning a queue position. High bar: a real LINEUP improvement
  // from a player who starts, or a bench upgrade of claim size. A one-week
  // rental is never worth the position.
  const bigEnough = gain >= cfg.claimMarginPts && stableLineupClaim;
  const startsOk = starts || !cfg.claimMustStart;
  const benchClaim = benchable && claimSwap && benchGain >= claimSwapBar && benchPerGame >= cfg.benchClaimMarginPerWeek && stableClaim;
  if ((bigEnough && startsOk) || benchClaim) {
    // Name the stash: "no drop" on a full roster reads as a free move, and
    // the executor has to park him before it files (act/claim-exec.ts).
    const why = bigEnough && startsOk ? `+${gain} ROS to the lineup${starts ? " (he starts)" : ""}` : `bench upgrade +${benchGain} ROS (${(benchGain / weeks).toFixed(1)}/week)`;
    return move("waiver-claim", true, false, `worth a priority burn: ${why} — ${how}`);
  }
  // Beyond the depth cap after the move: no claim, and nothing to wait for.
  if (newcomerSurplus) return skip(`${surplusWhy} (${describe(best)})`);
  // Not worth going last: wait for him to clear, then free-add for nothing.
  const benchTodayClaim = benchable && claimSwap && benchGain >= claimSwapBar && benchPerGame >= cfg.benchClaimMarginPerWeek;
  const unstableBench = benchTodayClaim && !seasonClaim;
  // Today's bar is met and the season checks pass; the earlier day does not carry it.
  const dayHeldLineup = gain >= cfg.claimMarginPts && startsOk && seasonLineupClaim && !dayClaim;
  const dayHeldBench = benchTodayClaim && seasonClaim && !dayClaim;
  const dayHeld = dayHeldLineup || dayHeldBench;
  const why = gain >= cfg.claimMarginPts && !seasonLineupClaim
    ? `+${gain} ROS to the lineup on the feed, but ${unstableWhy}; ${held ? `the season-projection lineup gains only ${seasonLineupText} (needs ${cfg.claimMarginPts})` : cutGapWhy(cfg.benchClaimMarginPerWeek)}`
    : unstableBench
    ? `a bench upgrade of +${benchGain} ROS on the feed, but ${unstableWhy}; on the season projection he is ${seasonGain >= 0 ? "+" : ""}${seasonGain} against ${against} (needs ${cfg.benchClaimMarginPerWeek}/week over the season)`
    : dayHeldLineup
    ? dayWhy("lineup", `+${gain} ROS to the lineup today`, cfg.claimMarginPts, cfg.benchClaimMarginPerWeek)
    : dayHeldBench
    ? dayWhy("bench", `a bench upgrade of +${benchGain} ROS today`, cfg.claimMarginPts, cfg.benchClaimMarginPerWeek)
    : !bigEnough
    ? `only +${gain} ROS to the lineup, under the ${cfg.claimMarginPts}pt claim bar`
    : "would not start for us";
  const then = doubt !== null && !notPlaying(incoming.injuryStatus) && (unstableBench || (gain >= cfg.claimMarginPts && !seasonLineupClaim)) ? "wait for his health to settle, then free-add at no priority cost if he clears"
    : dayHeld && !(unstableBench || (gain >= cfg.claimMarginPts && !seasonLineupClaim)) ? "wait for a second day's value, then free-add if he clears"
    : heldCut && !held && (unstableBench || (gain >= cfg.claimMarginPts && !stableLineupClaim))
    ? "wait for the Tuesday re-rate, then for him to clear"
    : "wait for him to clear and free-add at no priority cost";
  return move("wait", false, false, `do NOT claim (${why}); ${then}`);
  }
}

/** Sleeper refused a free add because the player is on waivers. May the same
 *  move be filed as a claim instead? Only when the planner, told he is on
 *  waivers, would have claimed him anyway, and by the same route: a claim
 *  costs our waiver position, and a free add clears a far lower bar (a point
 *  a week on the bench, or a point of depth into an open slot). Before
 *  2026-10-01 the fallback filed whatever the free add was. */
export function claimFallbackAllowed(freeAdd: WaiverMove, incoming: AvailablePlayer, state: RosterState, cfg: WaiverConfig = DEFAULT_WAIVERS, crowdedByes: Set<number> = new Set()): boolean {
  const asClaim = planOne({ ...incoming, onWaivers: true }, state, cfg, crowdedByes);
  return asClaim.kind === "waiver-claim" && asClaim.drop === freeAdd.drop && asClaim.dropPath === freeAdd.dropPath;
}

function describe(p: PathEval): string {
  return p.drop ? `drop ${p.drop}` : p.path;
}

// Plan the whole waiver board: evaluate every available player, drop the skips,
// and rank the actionable moves. Free costless adds first (do them regardless),
// then priority-worthy claims by gain, then the "wait" notes. This ordering
// reflects the plan: prefer costless adds, claim rarely and decisively.
export function planWaivers(
  available: AvailablePlayer[],
  state: RosterState,
  cfg: WaiverConfig = DEFAULT_WAIVERS,
  crowdedByes: Set<number> = new Set(),
): WaiverMove[] {
  const moves = available.map((p) => planOne(p, state, cfg, crowdedByes)).filter((m) => m.kind !== "skip");
  const rank: Record<MoveKind, number> = { "free-add": 0, "waiver-claim": 1, wait: 2, skip: 3 };
  // Rank on `score` (gain plus the bye tie-break), not raw gain, so a crowded-bye
  // relief edges ahead of an equal-gain move that ignores the bye. The gates that
  // decided each move were pure lineup delta, so this only reorders survivors.
  // Lineup gain ranks first; two bench swaps with no lineup gain rank by how
  // much better the incoming player is than the one he replaces.
  // A one-week rental ranks after every move the season justifies, within
  // its kind, and among rentals by this week's gain. A newcomer in doubt on
  // the reporting ranks after a clear one of the same kind and rental flag
  // (the one zero-cost seat goes to the clear man first).
  return moves.sort((a, b) => rank[a.kind] - rank[b.kind] || Number(a.rental) - Number(b.rental) || Number(a.healthDoubt !== undefined) - Number(b.healthDoubt !== undefined) || b.score - a.score || b.benchGainPts - a.benchGainPts);
}

// The single most decisive move for this cycle. Because a successful claim sends
// us to the back of the queue, we submit AT MOST ONE claim per waiver run (the
// best one). Costless free-agent adds are unlimited and separate. This returns
// the one claim to submit, if any is worth it.
export function bestClaim(moves: WaiverMove[]): WaiverMove | null {
  return moves.find((m) => m.kind === "waiver-claim") ?? null;
}

// #region claim after the free adds
// A claim is judged on the roster as the plan's free adds leave it: a seat a
// free agent can take is not spent on a claim (a priority burn) for a lesser
// man (2026-12-05: Josh Downs for Dak Prescott's seat while Caleb Douglas and
// Jordyn Tyson were free for it).

/** The fields of a move that change the roster when it lands. */
export type LandedMove = Pick<WaiverMove, "add" | "drop" | "irStash" | "dropPath">;

/** `available` and `state` after a move lands, as NEW objects (nothing in
 *  the inputs changes). The newcomer leaves the pool and joins the roster
 *  (marked claimAdd for a claim: counted as ours, his seat held); a drop
 *  leaves it; an ir-stash moves the man to reserve and uses an IR slot; an
 *  add with no drop uses an open bench slot. Every other field of the state
 *  (weekPoints, prior, healthRead, ...) and of each player (health,
 *  priorPoints, ...) carries over. */
export function landMove(available: AvailablePlayer[], state: RosterState, move: LandedMove, asClaim: boolean): { available: AvailablePlayer[]; state: RosterState } {
  const inc = available.find((p) => p.name === move.add);
  let roster = state.roster.slice();
  if (inc) roster.push(asClaim ? { ...inc, claimAdd: true } : { ...inc });
  if (move.drop) roster = roster.filter((p) => p.name !== move.drop);
  const next: RosterState = { ...state, roster };
  if (move.dropPath === "ir-stash" && move.irStash) {
    const stashed = roster.find((p) => p.name === move.irStash);
    next.roster = roster.filter((p) => p.name !== move.irStash);
    next.reserve = [...(state.reserve ?? []), ...(stashed ? [{ ...stashed, onIr: true }] : [])];
    next.openIrSlots = Math.max(0, state.openIrSlots - 1);
  } else if (!move.drop) {
    next.openBenchSlots = Math.max(0, state.openBenchSlots - 1);
  }
  return { available: available.filter((p) => p.name !== move.add), state: next };
}

/** Does this free add take the seat the claim takes, and beat it on the
 *  plan's own measures? Same cost: the same drop, the same IR stash, or both
 *  an open bench slot (with one left, the two compete for it). A rental free
 *  add never outranks a season claim; a rental claim yields to any season
 *  free add and to a rental one with at least its week gain. */
function contends(freeAdd: WaiverMove, claim: WaiverMove, state: RosterState): boolean {
  const sameCost = claim.drop
    ? freeAdd.drop === claim.drop
    : claim.dropPath === "ir-stash" && claim.irStash
      ? freeAdd.dropPath === "ir-stash" && freeAdd.irStash === claim.irStash
      : !freeAdd.drop && freeAdd.dropPath !== "ir-stash" && state.openBenchSlots <= 1;
  if (!sameCost) return false;
  if (freeAdd.rental && !(claim.rental && freeAdd.weekGainPts >= claim.weekGainPts)) return false;
  return freeAdd.gainPts >= claim.gainPts && freeAdd.benchGainPts >= claim.benchGainPts;
}

/** The claim to record or file. The plain plan's claim stands unless a free
 *  add for the same seat is at least as good (`contends`); then the plan's
 *  free adds are landed on a copy (up to `maxAdds`, each the first free-add
 *  of a fresh plan, as the adds loop does) and the claim is the best claim of
 *  the plan that remains. No plain claim: none, and nothing simulated (a claim
 *  that only appears after adds land is found by the run after they land).
 *  `landed` lists the free adds simulated. A claim that would drop or stash a
 *  man the simulation only just added is no claim (he is not on the roster
 *  yet). */
export function claimAfterFreeAdds(
  available: AvailablePlayer[],
  state: RosterState,
  cfg: WaiverConfig = DEFAULT_WAIVERS,
  crowdedByes: Set<number> = new Set(),
  maxAdds = 3,
): { claim: WaiverMove | null; landed: WaiverMove[] } {
  let moves = planWaivers(available, state, cfg, crowdedByes);
  const plain = bestClaim(moves);
  if (!plain) return { claim: null, landed: [] };
  if (!moves.some((m) => m.kind === "free-add" && contends(m, plain, state))) return { claim: plain, landed: [] };
  let pool = available;
  let st = state;
  const landed: WaiverMove[] = [];
  while (landed.length < maxAdds) {
    const add = moves.find((m) => m.kind === "free-add");
    if (!add) break;
    ({ available: pool, state: st } = landMove(pool, st, add, false));
    landed.push(add);
    moves = planWaivers(pool, st, cfg, crowdedByes);
  }
  const claim = bestClaim(moves);
  const fresh = new Set(landed.map((m) => m.add));
  if (claim && ((claim.drop && fresh.has(claim.drop)) || (claim.irStash && fresh.has(claim.irStash)))) return { claim: null, landed };
  return { claim, landed };
}
// #endregion

// #region upcoming-bye lookahead
//
// The week-8 hole (four starters: McCaffrey, Nico Collins, Etienne, Evans; about
// 10.7 points, the worst single-week hole in the league) could NOT be fixed on
// draft night: every free agent off that bye was worse than our worst week-8
// starter, and IR cannot park a healthy player. So it is a week-7 job, and the
// system has to remember it rather than rely on a human noticing. Each weekly run
// scans a lookahead and treats relieving a crowded STARTER bye as an objective.
//
// It counts STARTERS on the bye, not roster bodies: four bench players sharing a
// bye costs nothing, so a raw roster count would fire on weeks that do not hurt.
// The starters are our optimal ROS lineup, which is the honest proxy for "who we
// would field" that far out.

export interface ByeWeekLoad {
  week: number;
  count: number; // our optimal-lineup STARTERS on bye that week
  names: string[]; // those starters, for the report
}

// Our optimal-ROS starters that sit on `week`'s bye.
export function startersOnByeAt(roster: RailPlayer[], startingSlots: string[], week: number): ByeWeekLoad {
  const starters = solveLineup(roster.map(asLineup), startingSlots).starters;
  // asLineup carries name as playerId, so map back to the roster to read bye.
  const byeByName = new Map(roster.map((p) => [p.name, p.bye]));
  const names = starters.filter((s) => byeByName.get(s.name) === week).map((s) => s.name);
  return { week, count: names.length, names };
}

// Scan the next `byeLookaheadWeeks` for weeks where our starters-on-bye reaches
// the crowded threshold. Nearest crowded week first, because it is the one there
// is least time left to fix.
export function upcomingByeCrunch(
  roster: RailPlayer[],
  startingSlots: string[],
  fromWeek: number,
  cfg: WaiverConfig = DEFAULT_WAIVERS,
): ByeWeekLoad[] {
  const out: ByeWeekLoad[] = [];
  for (let w = fromWeek + 1; w <= fromWeek + cfg.byeLookaheadWeeks; w++) {
    const load = startersOnByeAt(roster, startingSlots, w);
    if (load.count >= cfg.crowdedByeAt) out.push(load);
  }
  return out.sort((a, b) => a.week - b.week);
}

// The set of crowded upcoming weeks, for the per-move bye tie-break.
export function crowdedByeWeeks(crunch: ByeWeekLoad[]): Set<number> {
  return new Set(crunch.map((c) => c.week));
}
// #endregion

// #region IR opportunity detection
//
// An IR slot is a costless roster expansion: when a rostered player picks up an
// IR-eligible designation we can park him on reserve and carry an extra active
// body for free. This is the one mechanism that can genuinely help a crowded bye
// if someone gets hurt in the weeks before it. It also protects the stash: an
// injured player projected back before the playoffs belongs on IR, kept cheaply,
// never dropped.
//
// IR-eligibility is LEAGUE-CONFIGURED. Our league sets reserve_slots: 2 (which is
// NOT visible in roster_positions, only in settings.reserve_slots, a live-API
// discovery on 2026-08-31) and allows OUT and SUS onto IR but not NA/DNR/DOUBTFUL
// via the reserve_allow_* flags. So the caller passes the real eligibility test
// rather than assuming a fixed status set.

export interface IrOpportunity {
  name: string;
  position: string;
  injuryStatus: string | undefined;
  isStash: boolean; // projected back before the playoffs: the rails keep him regardless
  reason: string;
}

// Rostered players who could move to a free IR slot right now, best stash first.
// Empty when there are no free IR slots (nothing to gain) or nobody is eligible.
export function irOpportunities(
  roster: RailPlayer[],
  openIrSlots: number,
  irEligible: (status?: string | null) => boolean = defaultIrEligible,
  currentStarters: string[] = [],
  stashLocked: ReadonlySet<string> | null,
): IrOpportunity[] {
  if (openIrSlots <= 0) return [];
  // Eligibility is the league's flags only. A stash who is Questionable is not
  // eligible however much we want to keep him; Sleeper refuses the write.
  const eligible = stashCandidates({ roster, irEligible, currentStarters, stashLocked }, { rails: DEFAULT_RAILS });
  return eligible.slice(0, openIrSlots).map((p) => ({
    name: p.name,
    position: p.position,
    injuryStatus: p.injuryStatus,
    isStash: !!p.returnsBeforePlayoffs,
    reason: p.returnsBeforePlayoffs
      ? `${p.name} is a playoff-return stash (${p.injuryStatus ?? "injured"}); IR keeps him and frees an active slot for a costless add`
      : `${p.name} is ${p.injuryStatus ?? "injured"} and IR-eligible; moving him to IR frees an active slot for a costless add`,
  }));
}
// #endregion

/** Transactions that dropped somebody and that we have not yet reacted to.
 *
 *  A drop anywhere in the league opens a waiver window on that player, and this
 *  league clears two days after the drop rather than weekly. Computing claims
 *  only on Tuesdays therefore missed anyone dropped mid-week entirely: they
 *  cleared and were gone before the next look. Pure so the awkward cases (an
 *  add with no drop, a repeat poll, a transaction with no id) are tested rather
 *  than discovered by a claim that never happened. */
export function unreactedDrops(
  txns: { transaction_id?: string; drops?: Record<string, number> | null }[],
  alreadyReacted: (id: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const tx of txns) {
    const id = tx.transaction_id;
    if (!id) continue;
    if (!tx.drops || Object.keys(tx.drops).length === 0) continue;
    if (alreadyReacted(id)) continue;
    out.push(id);
  }
  return out;
}
