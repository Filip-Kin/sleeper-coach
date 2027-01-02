#!/usr/bin/env bun
// Compute the week's waiver and free-agent moves and, with --live, make them.
//
//   bun run src/act/waiver-run.ts            SHADOW: decide and print, write nothing
//   bun run src/act/waiver-run.ts --live     make the moves
//
// Two facts shape this:
//
//  1. Rolling waiver PRIORITY, not FAAB. A successful claim sends us to the back
//     of the queue, so it is a real cost and at most ONE claim is ever submitted
//     per cycle: the single best one. Costless free-agent adds are preferred
//     wherever the player is not on waivers, because they cost nothing at all.
//  2. Every write goes through GraphQL (submit_waiver_claim,
//     league_create_transaction), not the browser. Claims used to be shadowed
//     unconditionally because the claim flow existed only as unverified
//     trades-page DOM work, which meant the coach could work out the right claim
//     and then not make it. That gap is closed.
//
// One transaction per pass, so a failure cannot leave a half-applied roster.

import { config } from "../config.ts";
import { leagueRosters, weekSchedule } from "../sleeper/graphql.ts";
import { rankByVor } from "../analysis/vor.ts";
import { buildRosterView, takenAcrossLeague } from "../analysis/roster-view.ts";
import { sleeper } from "../sleeper/client.ts";
import { loadPlayers } from "../data/players.ts";
import { tokenGql, addFreeAgent, submitWaiverClaim, pendingRosterDelta, applyRosterDelta, updateReserve, currentStarters as legStarters } from "../league/api.ts";
import { streamNeeds, planStream, SWAP_POSITIONS, type StreamPoolPlayer, type StreamDecision } from "../analysis/streaming.ts";
import { canDrop } from "../analysis/rails.ts";
import { chooseLegalForcedDrops } from "../analysis/reconcile-plan.ts";
import { keptStarters } from "../analysis/roster-fit.ts";
import { DEFAULT_FAIRNESS } from "../analysis/trade-fair.ts";
import { loadValues, liveStatusFromRosters, toRail, weeksLeft, markSurplus } from "../analysis/value.ts";
import { markLostWeek, loadReportedOutForCuts } from "../analysis/lost-week.ts";
import { recordValues, priorValues, type PriorValues } from "../analysis/value-history.ts";
import { DropIntentStore, decideIntent, type DropIntent } from "./drop-intent.ts";
import { DropRefused } from "../league/drop-ledger.ts";
import { loadWeekProjections, byPlayerId, startableThisWeek, weekPointsThisWeek } from "../analysis/week-projections.ts";
import { startingSlots } from "../analysis/lineup.ts";
import {
  planWaivers, bestClaim, claimAfterFreeAdds, landMove, upcomingByeCrunch, crowdedByeWeeks, irOpportunities, stashCandidates, claimFallbackAllowed, weekLockOf,
  DEFAULT_WAIVERS, type AvailablePlayer, type LandedMove, type RosterState,
} from "../analysis/waivers.ts";
import type { RailPlayer } from "../analysis/rails.ts";
import { byeWeek } from "../data/byes.ts";
import { healthHold } from "../analysis/health.ts";
import { loadHealthReads, readHealth, healthOf, claimsStillUnread, type HealthAsk, type HealthRead } from "../data/health-read.ts";
import { assertWritesAllowed, freezeState, failureExitCode } from "../killswitch.ts";
import { logEvent } from "../log.ts";
import { sendAlert } from "../alert.ts";
import { irEligible as ruleIrEligible, legsToScan, RESERVE_LOCKED_RE, reserveWritable, staleReserve, kickoffLockedNames, slateIdleByClock } from "../sleeper/rules.ts";
import { overlayRosterStatus } from "./lineup-guard.ts";
import { pendingClaimPlayers, withoutPendingAdds, railsWithPendingDrops, claimDropsOf, NO_PENDING } from "./pending-claims.ts";
import { droppedAtFromTransactions, waiverStateNow, recentWaiverInstants, nextWaiverRunAt } from "./waiver-status.ts";
import { claimLockedUntil, lockClaim, CLAIM_LOCKED_RE, noteStashRefused, stashRefusals } from "../league/claim-lock.ts";
import { fileClaim, moveCost } from "./claim-exec.ts";
import { heldToReport, isStashAdd, lookKey, loadPoolSeen, savePoolSeen, stashAddHold, stashAddsOnly, type StashAddFacts } from "./stash-add.ts";
import { buildHeldMoves, saveHeldMoves } from "./held-moves.ts";
import { weekGames } from "../blog/auto.ts";

const MAX_CANDIDATES = 40; // consider the top-40 available by ROS; the tail is noise

function flag(name: string): boolean { return process.argv.includes(`--${name}`); }
function opt(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface TransactionLike { drops?: Record<string, number> | null; created?: number; status_updated?: number }

async function main(): Promise<void> {
  const live = flag("live");
  // Claims and free adds are split because their FAIRNESS differs. A claim is
  // batch-processed at the league's clear time in priority order, so WHEN we
  // submit it changes nothing for anybody. A free-agent add is first come first
  // served and instant, which is the one place a bot is genuinely unfair to the
  // humans, so it runs on its own randomised schedule. See the free-agent job in
  // src/schedule.ts and Filip's condition recorded there.
  //
  // --stash-adds narrows the add side to one thing the daemon may do outside
  // that schedule (act/stash-react.ts): a free add into the seat OUR OWN man's
  // IR move opens, no drop, for a man the last daily pass already saw free
  // (act/stash-add.ts). Not a race: the trigger is our man's status, and the
  // pool is no newer than the last pass's. --daily-pass marks that pass, the
  // only run that records the pool; what it may write is unchanged.
  const stashOnly = flag("stash-adds");
  const dailyPass = flag("daily-pass");
  const doClaims = !flag("adds-only");
  const doAdds = !flag("claims-only");
  const leagueId = opt("league") ?? config.leagueId;
  // A league override MUST carry a roster override. Our roster_id is 3 in the
  // real league and 1 in the staging clone, so passing --league alone silently
  // plans for whatever team happens to hold id 3 in the target league. In
  // staging that is an orphan team, which is how this was found: a dry run
  // produced a lineup of players we do not own. Half a guard is worse than none,
  // because it reads as safe.
  const rosterOverride = opt("roster");
  if (opt("league") && !rosterOverride) {
    throw new Error(
      "--league requires --roster. Our roster_id differs per league (3 in the real " +
        "league, 1 in the staging clone), so a league override without a roster " +
        "override plans for a different team. Re-run with --roster <id>.",
    );
  }
  const rosterId = rosterOverride ? Number(rosterOverride) : config.rosterId;
  if (!Number.isFinite(rosterId) || rosterId <= 0) throw new Error(`--roster must be a positive number, got ${rosterOverride}`);

  const state = await sleeper.nflState();
  const week = Number(opt("week")) || state.week || 1;
  const season = state.season || config.season;

  const [league, rosters, players] = await Promise.all([
    sleeper.league(leagueId),
    leagueRosters(leagueId),
    loadPlayers(),
  ]);
  const slots = startingSlots(league.roster_positions);
  const mine = rosters.find((r) => r.roster_id === rosterId);
  if (!mine || !mine.players?.length) throw new Error(`no roster ${rosterId} in league ${leagueId}`);

  // Reflect trades we have already agreed to but that are still processing, so
  // we do not, say, claim a tight end off waivers while a traded-for tight end
  // sits in commish review. Failure here degrades to the current roster, never
  // blocks the run.
  const delta = await pendingRosterDelta(tokenGql(), week).catch(() => ({ incoming: [], outgoing: [] }));
  // Reserve is excluded from the ANALYSIS roster: an IR player is not startable
  // and must never appear in the drop table, because cutting him frees no
  // active slot and just loses the player. The capacity maths below subtracts
  // onReserve separately. reconcileRoster got this wrong on 2026-09-19 and cut
  // Nico Collins straight off IR.
  const view = buildRosterView(mine);
  // A man on IR who no longer qualifies makes the roster illegal, and
  // Sleeper refuses every add until he is moved ("Your roster is either
  // invalid or will be invalid after this move", 2026-09-19). The reserve
  // reconciler owns that move, and its forced cut waits for the man's final
  // injury report (reserve-hold.ts). This run plans and reports as usual
  // and writes nothing while it lasts.
  const staleIr = staleReserve(view, league.settings);
  // The analysis roster (drop table, lineup deltas) is the ACTIVE set. A man on
  // IR cannot be started and must never be a drop candidate.
  const myPlayerIds = applyRosterDelta([...view.activeIds], delta);
  if (delta.incoming.length || delta.outgoing.length) {
    console.log(`  in-flight trade: +${delta.incoming.length} incoming, -${delta.outgoing.length} outgoing already reflected in the roster`);
  }

  // THE value (value.ts): rest-of-season points from the raw weekly tables,
  // live injury status from the roster read, one stash rule. Every keep, drop,
  // add and claim below reads it and nothing else.
  const ros = await loadValues(season, week, league.scoring_settings, liveStatusFromRosters(rosters));
  // THE DAY CHECK's second day (waivers.ts, value-history.ts): store today's
  // table (the day's first reading stands) and read the most recent earlier
  // ET day. Only a run for the NFL week as it is now records: a --week
  // override plans on another week's table. A failure leaves `prior` null, so
  // every move that costs a man waits; it never fails the run.
  let prior: PriorValues | null = null;
  // The write and the read each have their own try: a busy database that
  // refuses the write must not hide history that is already stored.
  try {
    if (week === (state.week || week)) recordValues(ros.values(), week);
  } catch (e) {
    console.error("[value-history] record failed:", e instanceof Error ? e.message : String(e));
  }
  try {
    prior = priorValues();
  } catch (e) {
    console.error("[value-history] read failed:", e instanceof Error ? e.message : String(e));
    prior = null;
  }
  console.log(prior
    ? `  value history: prior day ${prior.day} (week ${prior.week}), ${prior.points.size} players`
    : "  value history: no earlier day stored; a swap that costs a man waits");
  /** His ONE value on the prior day; absent = not in that day's table. */
  const priorOf = (id: string): number | undefined => prior?.points.get(id);
  const liveStatus = overlayRosterStatus(players, mine);
  const roster: RailPlayer[] = markSurplus(myPlayerIds.map((id) => {
    const v = ros.get(id);
    const dump = liveStatus[id];
    const name = dump?.full_name ?? (dump ? `${dump.first_name} ${dump.last_name}`.trim() : v?.name ?? id);
    const position = dump?.position ?? v?.position ?? (/^[A-Z]{2,4}$/.test(id) ? "DEF" : "?");
    const team = dump?.team ?? v?.team ?? (/^[A-Z]{2,4}$/.test(id) ? id : undefined);
    const base: RailPlayer = v ? toRail(v, { priorPoints: priorOf(id) }) : { playerId: id, name, position, points: 0, priorPoints: priorOf(id) };
    return { ...base, name, position, onIr: false, injuryStatus: dump?.injury_status ?? base.injuryStatus, bye: byeWeek(team) ?? undefined };
  }));
  // Players spoken for by our own pending claims (R6): the adds leave the
  // candidate pool, the drops leave the drop table. The adds are planned
  // WITH as ours (RailPlayer.claimAdd: never a drop, a stash or a trade
  // give), so a second claim this cycle measures its gain against a roster
  // with the first one landed and cannot count the same seat twice.
  // Plus the legs we give in a live trade of ours (an open offer, or an
  // accepted trade in review): held off the drop table with the claim
  // drops, by the transaction, until it processes or dies (2026-11-09).
  const pending = await pendingClaimPlayers(tokenGql(), week, rosterId, leagueId).catch(() => NO_PENDING);
  if (pending.adds.length || pending.drops.length) {
    console.log(`  pending claims: +${pending.adds.length} add(s) held out of the pool, ${claimDropsOf(pending).length} drop(s) held off the table`);
  }
  for (const g of pending.tradeGives) {
    console.log(`  trade leg held: ${roster.find((p) => p.playerId === g.playerId)?.name ?? g.playerId} leaves in trade ${g.transactionId} (${g.status}); not a cut while it is live`);
  }
  for (const id of pending.adds) {
    if (roster.some((p) => p.playerId === id)) continue;
    const v = ros.get(id);
    const dump = players[id];
    const name = dump?.full_name ?? (dump ? `${dump.first_name} ${dump.last_name}`.trim() : v?.name ?? id);
    const position = dump?.position ?? v?.position ?? (/^[A-Z]{2,4}$/.test(id) ? "DEF" : "?");
    const team = dump?.team ?? v?.team ?? (/^[A-Z]{2,4}$/.test(id) ? id : undefined);
    const base: RailPlayer = v ? toRail(v, { priorPoints: priorOf(id) }) : { playerId: id, name, position, points: 0, priorPoints: priorOf(id) };
    roster.push({ ...base, name, position, onIr: false, claimAdd: true, injuryStatus: dump?.injury_status ?? base.injuryStatus, bye: byeWeek(team) ?? undefined });
  }
  const nameOf = new Map(roster.map((p) => [p.playerId ?? "", p.name]));
  // This week's starters as the site has them. Never dropped, never stashed,
  // before their games lock (R7). The lineup guard owns who starts.
  // The starters Sleeper will score this week are the matchup leg's, not the
  // roster array's (api.ts matchupLegStarters).
  const starterIds = await legStarters(tokenGql(), week, mine.starters ?? [], rosterId, leagueId).catch(() => mine.starters ?? []);
  const currentStarters = starterIds.map((id) => nameOf.get(id)).filter((n): n is string => !!n);

  const rails = railsWithPendingDrops(DEFAULT_WAIVERS.rails, roster, pending);
  const waiverCfg = { ...DEFAULT_WAIVERS, rails };

  // Available = fantasy players on no roster in the league. Rank by ROS, take the
  // top slice.
  // The global "taken" set is NOT adjusted by our pending trade: a player we are
  // trading away is still rostered by the team receiving him, and one we are
  // acquiring is still rostered (by them) until it processes. A trade frees
  // nobody to waivers. Only OUR roster view (above) reflects the delta.
  const rostered = takenAcrossLeague(rosters); // IR included: a stashed player is not a free agent
  const unrostered = withoutPendingAdds(Array.from(ros.values()).filter((p) => !rostered.has(p.playerId) && p.value > 0), pending.adds);

  // Rank by VALUE OVER REPLACEMENT, not raw points. Raw rest-of-season points
  // always put quarterbacks on top, because a starting QB outscores a starting
  // running back in every format. On 2026-09-19 that made every one of the 40
  // planned free adds a quarterback at +0 lineup value, behind Hurts and
  // Prescott, while the costless path happily took the top of that list. VOR
  // asks the question that matters instead: how far does this player clear the
  // guy anyone could pick up at his position. A third QB clears replacement by
  // almost nothing; a startable receiver clears it by a lot.
  const vorOf = new Map<string, number>();
  for (const r of rankByVor(
    unrostered.map((p) => ({
      playerId: p.playerId, name: p.name, position: p.position, team: p.team,
      points: p.value, ptsPpr: p.value, adp: 999, injuryStatus: p.injuryStatus, stats: {},
    })),
    league,
  )) vorOf.set(r.playerId, r.vor);

  const availableRos = unrostered
    .sort((a, b) => (vorOf.get(b.playerId) ?? 0) - (vorOf.get(a.playerId) ?? 0) || b.value - a.value)
    .slice(0, MAX_CANDIDATES);

  // On waivers, PER PLAYER (R5): dropped inside waiver_clear_days, or his team
  // has kicked off since the last Wednesday run. Drops are read from this leg
  // and the last (a Tuesday drop lives under last week's leg on Wednesday).
  // This decides whether a move is planned as a claim or a free add, and the
  // two are run by different jobs (--claims-only, --adds-only), so it has to
  // be right here: the write-time fallback below only helps a combined run.
  // Neither half may turn "could not read" into "free agent": a failed read
  // of the drops or of the schedule fails the run before any write, and the
  // scheduler runs it again. (Until 2026-10-06 a failed transactions read
  // made a player dropped an hour ago a free add, and the drop reaction then
  // marked that drop as handled.)
  const txns: TransactionLike[] = [];
  for (const l of legsToScan(week)) txns.push(...((await sleeper.transactions(leagueId, l)) as TransactionLike[]));
  const droppedAt = droppedAtFromTransactions(txns);
  const clearDays = (league.settings as { waiver_clear_days?: number }).waiver_clear_days ?? 2;
  const nowMs = Date.now();
  // Kickoffs of the NFL week as it is NOW and the one before, from the
  // schedule (waiver-status.ts): on a Tuesday it is last week's games that
  // hold a player on waivers. Never the --week planning override, and not
  // the pick'em cache, which knows one week.
  const { kickoffs, onBye } = await recentWaiverInstants(state.week || week, nowMs, (w) => weekSchedule(season, w));
  // free, waivers (a claim), or locked (neither, until the clear: a bye
  // team's man, or one Sleeper refused as past his claim time).
  const stateOf = (id: string, team: string | null | undefined) =>
    waiverStateNow({ playerId: id, team, droppedAt, kickoffs, onBye, now: nowMs, clearDays, lockedUntil: claimLockedUntil(id, nowMs) });
  const isOnWaivers = (id: string, team: string | null | undefined): boolean => stateOf(id, team) !== "free";
  const isLocked = (id: string, team: string | null | undefined): boolean => stateOf(id, team) === "locked";

  // Name -> player_id, for both the available pool and our own roster. The
  // analysis reasons in names, but every write needs an id: the GraphQL roster
  // mutations take player ids, not display names.
  const idByName = new Map<string, string>();
  for (const p of ros.values()) if (p.name) idByName.set(p.name, p.playerId);

  const available: AvailablePlayer[] = availableRos.map((p) => ({
    ...toRail(p, { priorPoints: priorOf(p.playerId) }),
    onWaivers: isOnWaivers(p.playerId, p.team),
    locked: isLocked(p.playerId, p.team),
    bye: byeWeek(p.team) ?? undefined, // so a candidate on a crowded bye is debited
  }));
  // THE HEALTH READ (waivers.ts, review of 2026-12-05): what the reporting
  // says about each newcomer, from the cache (6 h). A newcomer with no read
  // is unknown, and a move that costs a man for him waits for one below.
  const healthFile = await loadHealthReads();
  const unrosteredById = new Map(unrostered.map((p) => [p.playerId, p]));
  const statusOf = (id: string): string => (unrosteredById.get(id)?.injuryStatus ?? "").trim();
  const healthFor = (id: string) => healthOf(healthFile.reads[id], unrosteredById.get(id)?.injuryStatus, Date.now());
  const askFor = (id: string): HealthAsk => {
    const p = unrosteredById.get(id)!;
    return { playerId: id, name: p.name, team: p.team ?? "FA", position: p.position, status: statusOf(id) };
  };
  for (const p of available) if (p.playerId) p.health = healthFor(p.playerId);
  // One deadline for every health read of the run (the main round and the
  // stream's): 6 minutes from the first read's start, inside the 10-minute
  // job limit (spawn-job.ts). Each call gets the smaller of 4 minutes and
  // what is left; under 30 seconds left, no call: the man stays unread and
  // his move waits.
  const READ_BUDGET_MS = 6 * 60_000, READ_CALL_MS = 4 * 60_000, READ_MIN_MS = 30_000;
  let readDeadline: number | null = null;
  const readWithin = async (asks: HealthAsk[]): Promise<Record<string, HealthRead> | null> => {
    readDeadline ??= Date.now() + READ_BUDGET_MS;
    const left = readDeadline - Date.now();
    if (left < READ_MIN_MS) return null;
    return readHealth(asks, { timeoutMs: Math.min(READ_CALL_MS, left) });
  };

  // Roster capacity, from membership/reserve counts (not the stale starters array).
  const benchCap = league.roster_positions.filter((s) => s === "BN").length;
  // IR (reserve) capacity lives in settings.reserve_slots, NOT roster_positions.
  // Our league has reserve_slots: 2 and zero "IR" entries in roster_positions
  // (verified against the live API on 2026-08-31), so the old
  // roster_positions.filter(IR) read 0 and the IR-stash path never fired. Fall
  // back to the roster_positions count for any league that does list IR there.
  const irCap = league.settings.reserve_slots ?? league.roster_positions.filter((s) => s === "IR").length;
  const onReserve = view.reserve.length;
  // IR-eligibility is the league's reserve_allow_* flags, encoded once in
  // sleeper/rules.ts. Nothing else decides it.
  const irEligible = (status?: string | null): boolean => ruleIrEligible(status, league.settings);
  const openIrSlots = Math.max(0, irCap - onReserve);
  const activePlayers = view.active.length;
  // Slots already promised to our own pending waiver claims are NOT open. A
  // claim with no drop needs a free slot on Wednesday, and a free add made on
  // Sunday morning takes it, which quietly kills the claim.
  if (pending.slotsNeeded) console.log(`  holding ${pending.slotsNeeded} slot(s) for pending waiver claim(s)`);
  // THIS week's projection by name, for a one-week rental (waivers.ts
  // weekLineupGain): zero for a player on bye, not playing, or whose game
  // this week has kicked off. The week is the planning week; kickoffs are
  // only known for the week as it is now.
  const weekTable = byPlayerId(await loadWeekProjections(season, week, league.scoring_settings).catch(() => []));
  // A failed schedule read must not read as "nobody has kicked off" for the
  // starter a cut keeps (canFill below): with no schedule nobody fills a slot.
  let scheduleKnown = true;
  const thisWeekGames = week === (state.week || week) ? await weekSchedule(season, week).catch(() => { scheduleKnown = false; return []; }) : [];
  // A kicked-off team is zero for the POOL only: a starter of ours whose
  // game has begun is pinned in his slot by the guard, not an open seat
  // (week-projections.ts weekPointsThisWeek).
  const weekFacts = weekPointsThisWeek(weekTable, thisWeekGames, nowMs);
  // A defense's id is its team code (the roster build above reads it the same way).
  const teamOfId = (id: string): string | undefined => liveStatus[id]?.team ?? ros.get(id)?.team ?? (/^[A-Z]{2,4}$/.test(id) ? id : undefined);
  const teamOf = (p: RailPlayer): string | undefined => teamOfId(p.playerId ?? "");
  // Who of ours has lost his week from the one value (lost-week.ts): a swap
  // against him holds to the season projection. Marked in place, so the
  // stream and the plan read the same rows.
  const reportedOut = await loadReportedOutForCuts(week, nowMs);
  roster.splice(0, roster.length, ...markLostWeek(roster, { week, now: nowMs, table: weekTable, games: scheduleKnown ? thisWeekGames : null, reportedOut }));
  const weekPoints = new Map<string, number>();
  for (const p of roster) weekPoints.set(p.name, weekFacts.points(p, teamOf(p)));
  for (const p of availableRos) weekPoints.set(p.name, weekFacts.points(p, p.team, true));
  // Who can be moved INTO the lineup this week, for the starter a cut keeps
  // (roster-fit.ts keptStarters): plays, his game not begun, not the drop of
  // a pending claim. A starting rental with a better kicker or defense
  // behind him who can fill the slot is the cut, not the better body.
  const startable = startableThisWeek(weekTable, thisWeekGames, nowMs);
  const pendingDropIds = new Set<string>(pending.drops);
  const canFill = (body: RailPlayer, starter: RailPlayer): boolean => scheduleKnown && startable(body, starter) && !pendingDropIds.has(body.playerId ?? "");
  // Last in the rolling waiver order: a successful claim moves us nowhere,
  // so a claim costs nothing (waivers.ts).
  const waiverPosition = Number((mine.settings as { waiver_position?: number }).waiver_position ?? 0);
  const priorityFree = waiverPosition > 0 && waiverPosition >= rosters.length;
  if (priorityFree) console.log(`  waiver priority ${waiverPosition} of ${rosters.length}: last, so a claim costs nothing (at most one rung, if a rival ahead wins a claim first on Wednesday)`);
  // Players already on IR, for the return forecast (waivers.ts
  // returnsAcceptable): an add into their open seat is checked against
  // whoever the activation would cut when each comes back.
  const reserve: RailPlayer[] = view.reserve.map((e) => {
    const v = ros.get(e.playerId);
    const base: RailPlayer = v ? toRail(v, { priorPoints: priorOf(e.playerId) }) : { playerId: e.playerId, name: e.name, position: e.position, points: 0, priorPoints: priorOf(e.playerId) };
    return { ...base, name: e.name, position: e.position, onIr: true, injuryStatus: e.injuryStatus ?? base.injuryStatus, bye: byeWeek(e.team) ?? undefined };
  });
  // The men Sleeper will not move to IR now (rules.ts reserveLockedAtKickoff):
  // his own game this week has kicked off, from this week's schedule (read for
  // the NFL week as it is now; unreadable: nobody is locked by it and the
  // write decides), plus the men it already refused this NFL week (claim-lock.ts
  // noteStashRefused). One set for the run: a refused write adds to it.
  const nflWeek = state.week || week;
  const stashLockedNames = kickoffLockedNames(roster.map((p) => ({ name: p.name, team: teamOf(p) })), scheduleKnown ? thisWeekGames : null, nowMs);
  for (const id of stashRefusals(season, nflWeek)) { const n = nameOf.get(id); if (n) stashLockedNames.add(n); }
  if (stashLockedNames.size) console.log(`  no IR move this week for ${[...stashLockedNames].join(", ")}: his game has kicked off, or Sleeper refused it`);
  const rosterState: RosterState = {
    roster,
    reserve,
    openBenchSlots: Math.max(0, slots.length + benchCap - activePlayers - pending.slotsNeeded),
    openIrSlots,
    startingSlots: slots,
    irEligible,
    currentStarters,
    weeksLeft: weeksLeft(week),
    priorityFree,
    weekPoints,
    // The starters whose game has kicked off hold their slots in the week
    // solve, and a kicked-off bench body stays out (waivers.ts weekLineupGain).
    // Named from the planning roster and the live active roster both: a
    // played starter leaving in a trade under review is off the first and
    // still holds his slot on the leg.
    weekLock: weekLockOf(
      starterIds, slots.length,
      [...roster.map((p) => ({ playerId: p.playerId, name: p.name })), ...[...view.activeIds].filter((id) => !nameOf.has(id)).map((id) => ({ playerId: id, name: liveStatus[id]?.full_name ?? ros.get(id)?.name ?? id }))],
      (p) => weekFacts.begun(teamOfId(p.playerId ?? "")),
    ),
    canFill,
    prior: prior ? { day: prior.day, weeksLeft: prior.weeksLeft } : null,
    healthRead: true,
    stashLocked: stashLockedNames,
  };

  // Look ahead for a crowded STARTER bye we still have time to relieve (the
  // week-8 hole is a week-7 job), and feed the crowded weeks into the move
  // ranking so a relieving add edges ahead of an equal one that ignores it.
  const byeCrunch = upcomingByeCrunch(roster, slots, week, waiverCfg);
  const crowdedByes = crowdedByeWeeks(byeCrunch);
  const irOpps = irOpportunities(roster, openIrSlots, irEligible, currentStarters, stashLockedNames);

  let moves = planWaivers(available, rosterState, waiverCfg, crowdedByes);
  // One round: read the newcomers whose move waits only for a read (at most
  // three, in plan order), then plan again. Shadow runs read too: the read
  // is cached, so the live run and the 30-minute confirm reuse it. A man
  // still unread stays a wait.
  const readRound = async (ids: string[], again: boolean): Promise<void> => {
    const fresh = await readWithin(ids.map(askFor));
    Object.assign(healthFile.reads, fresh ?? {});
    for (const id of ids) {
      const h = healthFor(id);
      const man = available.find((p) => p.playerId === id)!;
      man.health = h;
      console.log(`  health read${again ? " (asked again)" : ""}: ${man.name}: ${h ? `${h.state} (${h.why})` : fresh === null ? "unread (no time left in this run)" : "unread"}`);
    }
    moves = planWaivers(available, rosterState, waiverCfg, crowdedByes);
  };
  const toRead = moves.filter((m) => m.needsHealth).slice(0, 3);
  const readIds = toRead.map((m) => available.find((p) => p.name === m.add)?.playerId).filter((id): id is string => !!id && unrosteredById.has(id));
  if (readIds.length) await readRound(readIds, false);
  // A run that files claims asks ONE more time for a man on waivers whose
  // read came back unusable (a low-confidence read is stored and decides
  // nothing; the ask itself is not cached, so this is a real ask), inside
  // the same time budget (readWithin). A claim cannot wait past the clear.
  // Only a run that can file: a shadow or adds-only run, or a confirm look,
  // does not double the research calls.
  if (live && doClaims) {
    const again = claimsStillUnread(moves, available).filter((id) => unrosteredById.has(id));
    if (again.length) await readRound(again, true);
  }
  // A claim not filed for want of a read is said once per man, live runs
  // only, so the watcher sees it (a shadow run is a look).
  if (live && doClaims) {
    for (const id of claimsStillUnread(moves, available)) {
      const man = available.find((p) => p.playerId === id)!;
      const r = healthFile.reads[id];
      const said = r ? `unknown (${r.confidence} confidence, practice ${r.practice}, report ${r.reportDate})` : "unread";
      console.log(`  claim ${man.name}: not filed, his health read is ${said}`);
      logEvent("coach", "waiver-claim-unread", `Claim for ${man.name} not filed: his health read is ${said} after a second ask. The next run asks again.`, { week, leagueId, add: man.name, read: said });
    }
  }
  // The claim is planned on the roster as the plan's free adds leave it
  // (claimAfterFreeAdds); the plain plan's claim is kept for the report.
  let plainClaim = bestClaim(moves);
  let claimPlan = claimAfterFreeAdds(available, rosterState, waiverCfg, crowdedByes);
  let claim = claimPlan.claim;
  let freeAdds = moves.filter((m) => m.kind === "free-add");
  const froze = freezeState();
  // After a move lands the plan is stale: the seat is taken, the stashed
  // man is on IR, the newcomer is ours. Apply it and plan again, so two
  // open seats get two pickups in one run (Filip, 2026-10-06: "two players
  // injured means we can pick up two players"). A claim's add is counted
  // as ours (claimAdd) and his seat held; a free add is simply ours.
  const applyLanded = (m: LandedMove, asClaim: boolean): void => {
    const next = landMove(available, rosterState, m, asClaim);
    available.splice(0, available.length, ...next.available);
    rosterState.roster.splice(0, rosterState.roster.length, ...next.state.roster);
    rosterState.reserve = next.state.reserve;
    rosterState.openIrSlots = next.state.openIrSlots;
    rosterState.openBenchSlots = next.state.openBenchSlots;
    replan();
  };
  // The plan again over the roster as it stands: after a move landed
  // (applyLanded), or after Sleeper refused a stash and the man was added to
  // stashLockedNames, which the planner reads through rosterState.stashLocked.
  const replan = (): void => {
    moves = planWaivers(available, rosterState, waiverCfg, crowdedByes);
    plainClaim = bestClaim(moves);
    claimPlan = claimAfterFreeAdds(available, rosterState, waiverCfg, crowdedByes);
    claim = claimPlan.claim;
    freeAdds = moves.filter((x) => x.kind === "free-add");
  };

  // STREAMING. Cover an upcoming week where a starting slot would otherwise be
  // EMPTY (our kicker or defense on bye, nobody behind them). Plan ahead: scan
  // this week and the next few, act on the earliest hole, because waivers clear
  // once a week and the week-6 kicker bye is a week-5 claim. Filip: "gets the
  // waiver on the best player in by the deadline." This is separate from the
  // upgrade logic above, which would skip a streamer since he does not beat our
  // rostered starter rest-of-season; the trigger here is an empty slot, not an
  // upgrade.
  const streamCfg = { ...DEFAULT_FAIRNESS, rails, upcomingWeeks: Array.from({ length: Math.max(1, 15 - week + 1) }, (_, i) => week + i) };
  // Streaming candidates come from the FULL unrostered pool, not `available`,
  // which is sliced to the top skill players by points and so contains no
  // kickers or defenses (they score far less), the very positions we stream.
  // Each candidate carries the NEED WEEK's projection and his bye (R4): a
  // rest-of-season number put a kicker on his own bye at the top of the list.
  const streamBase = unrostered.map((p) => ({ playerId: p.playerId, name: p.name, position: p.position, team: p.team, bye: byeWeek(p.team), value: p.value }));
  const needs = streamNeeds(roster, week, DEFAULT_WAIVERS.byeLookaheadWeeks ?? 3);
  let stream: { add: string; drop: string | null; position: string; forWeek: number; onWaivers: boolean; points: number; coveringFor: string[]; how: StreamDecision["how"]; reason: string } | null = null;
  // Needs the run is not acting on: a swap that is not due yet, or a slot
  // with no legal way to fill it. Reported, never passed over in silence:
  // before 2026-09-30 a need with no legal cut printed "no upcoming empty
  // starting slot".
  const streamNotes: StreamDecision[] = [];
  // May a rostered player leave at all: the never-drop list and the drop of
  // a pending claim say no; the protected top-N does not apply to a swap,
  // which replaces him at his own position.
  const leaveRails = { ...rails, protectTopN: 0 };
  // The starters a cut keeps this week (roster-fit.ts keptStarters): a
  // starting rental with a better kicker or defense behind him who can fill
  // the slot is not kept, so he is the streamer's spare in the need week
  // and never protected from the scarce-position cut.
  const kept = keptStarters(currentStarters, roster, canFill);
  // A stream that CUTS a skill man for a kicker is a cut for a newcomer: his
  // health is read like any other (waivers.ts THE HEALTH READ). Returns why
  // the filler is held, or null. Reads at most two men per run.
  let streamReads = 0;
  const streamHealthHold = async (d: StreamDecision): Promise<string | null> => {
    const cutMan = roster.find((p) => p.name === d.drop);
    const filler = [...unrosteredById.values()].find((p) => p.name === d.add);
    if (!cutMan || SWAP_POSITIONS.has(cutMan.position) || !filler || filler.position === "DEF") return null;
    let h = healthFor(filler.playerId);
    if (!h && streamReads < 2) {
      streamReads++;
      const fresh = await readWithin([askFor(filler.playerId)]);
      Object.assign(healthFile.reads, fresh ?? {});
      h = healthFor(filler.playerId);
      console.log(`  health read: ${filler.name}: ${h ? `${h.state} (${h.why})` : fresh === null ? "unread (no time left in this run)" : "unread"}`);
    }
    const hold = healthHold({ injuryStatus: filler.injuryStatus, health: h });
    return hold ? `${filler.name}: ${hold.kind === "over" ? `the reporting has his season over (${hold.why})` : hold.why}` : null;
  };
  for (const need of needs) {
    const table = byPlayerId(await loadWeekProjections(season, need.week, league.scoring_settings).catch(() => []));
    const pool: StreamPoolPlayer[] = streamBase
      .filter((p) => p.position === need.position)
      .map((p) => ({ ...p, weekPoints: table.get(p.playerId)?.impossible ? 0 : table.get(p.playerId)?.points ?? 0, onWaivers: isOnWaivers(p.playerId, p.team), locked: isLocked(p.playerId, p.team) }));
    // Kicker and defense: the covered player is swapped in his bye week
    // (streaming.ts planStream). A scarce position: the cheapest legal cut,
    // never the player being covered for (he returns) nor a kept starter (a
    // starting rental with a better body behind him is not kept);
    // chooseForcedDrops refuses to empty a mandatory slot or cut a stash.
    // No schedule, no decision: with this week's kickoffs unknown nobody
    // fills a slot, every starter is kept, and the swap due this week
    // would take the covered kicker while a spare rental starts. It waits
    // for a run that has the schedule; a body added Wednesday still plays
    // Sunday.
    if (!scheduleKnown && need.week === week && SWAP_POSITIONS.has(need.position)) {
      streamNotes.push({ need, how: "wait", add: null, drop: null, onWaivers: false, points: 0, reason: `this week's schedule could not be read, so whether a starting ${need.position} or DEF is the spare is unknown; the swap waits for a run that has it` });
      continue;
    }
    // The cycle's single claim is the planner's when it has one (a rental
    // or a lineup gain for THIS week): a stream for a later week does not
    // claim over it (streaming.ts planStream claimTaken). The claim is read
    // from the plan, not from whether this run files claims: an adds-only
    // run reports the wait the claim run will see.
    // A cut for a filler whose health is in doubt or unread is a wait: the
    // filler leaves the pool and the same need is planned again (three tries).
    const out = new Set<string>();
    let d!: StreamDecision;
    let held = false;
    for (let tries = 0; tries < 3; tries++) {
      d = planStream({
        need, week, openBenchSlots: rosterState.openBenchSlots, pool: pool.filter((p) => !out.has(p.playerId)), roster,
        mayLeave: (n) => canDrop(n, roster, leaveRails).allowed,
        forcedDrop: () => chooseLegalForcedDrops(view, roster, 1, streamCfg, rails, [...need.coveringFor, ...kept])[0]?.name ?? null,
        currentStarters, kept, priorityFree, claimTaken: !!claim,
      });
      held = false;
      if (d.how !== "cut" || !d.add) break;
      const why = await streamHealthHold(d);
      if (!why) break;
      held = true;
      streamNotes.push({ need, how: "wait", add: null, drop: null, onWaivers: false, points: 0, reason: `wait for his health to settle: no cut of ${d.drop} for ${why}` });
      const filler = pool.find((p) => p.name === d.add);
      if (filler) out.add(filler.playerId);
    }
    if (held) continue;
    if (!d.add || d.how === "wait" || d.how === "stuck") { streamNotes.push(d); continue; }
    // The reason travels with the pick: it names the ranking and, for a
    // cut, the season value given up (streaming.ts), for the review.
    stream = { add: d.add, drop: d.drop, position: need.position, forWeek: need.week, onWaivers: d.onWaivers, points: d.points, coveringFor: need.coveringFor, how: d.how, reason: d.reason };
    break; // earliest actionable need only
  }

  // Report.
  console.log(`\nWaivers for ${season} week ${week} — league ${leagueId}${leagueId === config.leagueId ? "" : " (override)"}`);
  console.log(`  mode: ${live ? `LIVE (${[doAdds ? (stashOnly ? "stash adds only" : "free adds") : null, doClaims ? "one waiver claim" : null].filter(Boolean).join(" + ")})` : "SHADOW (no write)"}${froze.frozen ? `  [FROZEN: ${froze.reason}]` : ""}`);
  console.log(`  open slots: bench ${rosterState.openBenchSlots}, IR ${rosterState.openIrSlots}`);
  if (!moves.length) console.log("  no rails-legal upgrades available this week.");
  for (const m of moves.slice(0, 12)) {
    const drop = m.drop ? ` / drop ${m.drop}` : "";
    const bye = m.byeCredit ? ` {bye ${m.byeCredit > 0 ? "+" : ""}${m.byeCredit}}` : "";
    // A free agent into an open slot is judged on what the body is worth to
    // the team (depthPts), not against a bench player he is not replacing.
    const worth = m.rental ? `this week +${m.weekGainPts}` : m.kind === "free-add" && !m.drop && m.depthPts > 0 ? `team +${m.depthPts}` : `bench ${m.benchGainPts >= 0 ? "+" : ""}${m.benchGainPts} ROS`;
    console.log(`  [${m.kind}] ${m.add} (${m.position}, lineup +${m.gainPts}, ${worth})${drop}${bye} — ${m.reason}`);
  }
  if (plainClaim && plainClaim.add !== claim?.add && claimPlan.landed.length) {
    const seat = plainClaim.drop ? `drop ${plainClaim.drop}` : plainClaim.irStash ? `${plainClaim.irStash} to IR` : "open slot";
    console.log(`  claim ${plainClaim.add} (${seat}): waits, free add ${claimPlan.landed.map((m) => m.add).join(", ")} first${claim ? `; claim after them: ${claim.add}` : ""}`);
  }
  console.log(`  single best claim: ${claim ? `${claim.add} (lineup +${claim.gainPts}, bench +${claim.benchGainPts} ROS${claim.drop ? `, drop ${claim.drop}` : claim.irStash ? `, ${claim.irStash} to IR first` : ""})` : "none worth a priority burn"}`);

  // Say what it is WATCHING, not only what it did. Filip had to ask repeatedly on
  // draft night what the engine was about to do; a run that declines to act must
  // still show the standing objectives are alive, not silently forgotten.
  console.log("\n  watching:");
  if (byeCrunch.length) {
    for (const b of byeCrunch) {
      console.log(`    week ${b.week} bye: ${b.count} of our starters off (${b.names.join(", ")}) — relieving it is an objective for this week's adds`);
    }
    // The best available body that would PLAY through the nearest crowded bye.
    const nearest = byeCrunch[0]!.week;
    const relief = available
      .filter((p) => p.bye !== nearest)
      .sort((a, b) => b.points - a.points)[0];
    console.log(`    best week-${nearest} relief candidate available: ${relief ? `${relief.name} (${relief.position}, ${relief.points} ROS)` : `none in the top ${MAX_CANDIDATES}`}`);
  } else {
    console.log(`    no crowded starter bye in the next ${DEFAULT_WAIVERS.byeLookaheadWeeks} weeks.`);
  }
  if (irOpps.length) {
    for (const o of irOpps) console.log(`    IR opportunity: ${o.reason}`);
  } else if (openIrSlots > 0) {
    console.log(`    ${openIrSlots} IR slot(s) free, but no rostered player is IR-eligible right now.`);
  } else {
    console.log("    no free IR slots.");
  }
  const topCandidate = available[0];
  console.log(`    best available overall: ${topCandidate ? `${topCandidate.name} (${topCandidate.position}, ${topCandidate.points} ROS, VOR ${Math.round(vorOf.get(idByName.get(topCandidate.name) ?? "") ?? 0)})` : "none"}`);
  if (stream) {
    console.log(`    STREAM: week ${stream.forWeek} would leave ${stream.position} empty (${stream.coveringFor.join(", ")} out); grab ${stream.add} now${stream.drop ? `, drop ${stream.drop}` : ""} [${stream.how}, ${stream.onWaivers ? "claim" : "free add"}]: ${stream.reason}`);
  }
  for (const n of streamNotes) console.log(`    stream ${n.how === "stuck" ? "STUCK" : "waiting"} (week ${n.need.week} ${n.need.position}): ${n.reason}`);
  if (!stream && !streamNotes.length) console.log("    no upcoming empty starting slot to stream for.");

  // The off-pass limit (act/stash-add.ts): which of the plan's stash adds
  // the pool record keeps out, and why. The report above and the event below
  // keep the full plan; only the add loop walks the narrowed list.
  const poolFacts: StashAddFacts | null = stashOnly ? { poolSeen: loadPoolSeen(), idOf: (name) => idByName.get(name), droppedAt, now: nowMs } : null;
  if (poolFacts && doAdds) {
    const held = freeAdds.filter(isStashAdd).flatMap((m) => { const why = stashAddHold(m, poolFacts); return why ? [{ m, why }] : []; });
    for (const { m, why } of held) console.log(`    stash add held: ${m.add} (${m.irStash} to IR): ${why}`);
    // An event only when that leaves the run nothing to write.
    const best = heldToReport(freeAdds, poolFacts);
    if (live && best) logEvent("coach", "stash-add-held", `Stash add of ${best.move.add} left for the free-agent run: ${best.why}.`, { week, leagueId, add: best.move.add, stash: best.move.irStash, reason: best.why });
  }
  /** The free adds this run may write, read again after every replan. */
  const writableAdds = () => (poolFacts ? stashAddsOnly(freeAdds, poolFacts) : freeAdds);
  const addKind = stashOnly ? "stash-add" : "add";

  logEvent("coach", live ? "waiver-run" : "waiver-shadow", `Week ${week} waivers: ${freeAdds.length} free adds, ${claim ? "1 claim" : "no claim"}${live ? "" : " (shadow)"}${byeCrunch.length ? `; watching week ${byeCrunch.map((b) => b.week).join("/")} bye` : ""}${irOpps.length ? `; ${irOpps.length} IR opportunity` : ""}`, {
    week, leagueId, shadow: !live,
    mode: stashOnly ? "stash-adds" : doAdds && doClaims ? "all" : doAdds ? "adds" : "claims",
    freeAdds: freeAdds.map((m) => ({ add: m.add, drop: m.drop, stash: m.irStash, gain: m.gainPts, benchGain: m.benchGainPts, depth: m.depthPts, rental: m.rental, weekGain: m.weekGainPts })),
    claim: claim ? { add: claim.add, drop: claim.drop, stash: claim.irStash, gain: claim.gainPts, benchGain: claim.benchGainPts, rental: claim.rental, weekGain: claim.weekGainPts } : null,
    priorityFree,
    byeCrunch: byeCrunch.map((b) => ({ week: b.week, starters: b.count, names: b.names })),
    irOpportunities: irOpps.map((o) => ({ name: o.name, status: o.injuryStatus, isStash: o.isStash })),
    stream: stream ? { add: stream.add, drop: stream.drop, position: stream.position, forWeek: stream.forWeek, how: stream.how, via: stream.onWaivers ? "claim" : "free-add", reason: stream.reason } : null,
    streamNotes: streamNotes.map((n) => ({ week: n.need.week, position: n.need.position, how: n.how, reason: n.reason })),
  });
  // A starting slot that will be empty with no legal way to fill it is for
  // the review to see, from the live runs only (a shadow run is a look).
  if (live) {
    for (const n of streamNotes.filter((x) => x.how === "stuck")) {
      logEvent("coach", "waiver-stream-stuck", n.reason, { week, forWeek: n.need.week, position: n.need.position, coveringFor: n.need.coveringFor });
    }
    // A swap due THIS week that is still waiting (every candidate on
    // waivers) is an empty slot on Sunday if it never clears. Logged each
    // live run so the review can see how long it has waited.
    for (const n of streamNotes.filter((x) => x.how === "wait" && x.need.week === week)) {
      logEvent("coach", "waiver-stream-waiting", n.reason, { week, forWeek: n.need.week, position: n.need.position, coveringFor: n.need.coveringFor });
    }
  }

  // Surface a live IR opportunity: it is a costless roster expansion and the one
  // move that can genuinely help a crowded bye, but the IR-move DOM flow is not
  // built or staging-verified yet, so it is alerted for manual action rather than
  // issued blind (the same discipline as waiver claims and trades).
  // No "IR opportunity, do it in Sleeper" alert any more: the coach performs
  // the IR move itself when a slot is needed, and alerts only if Sleeper
  // refuses. The old alert also fired on every dry run, which is how a
  // read-only check spammed Filip's phone on 2026-09-20.

  // No "recommended" pushes: the bot files its own claims and streams. What it
  // did is in the activity log; what it could not do raises a failure event.

  if (!live) {
    console.log("\n(shadow — pass --live to perform the free-agent adds and submit the single best claim)");
    return;
  }
  // The pool this daily pass saw, for the off-pass stash add (stash-add.ts).
  // A failed write costs only that add: the old record ages out.
  if (dailyPass) {
    try {
      savePoolSeen({ at: nowMs, week, ids: unrostered.filter((p) => stateOf(p.playerId, p.team) === "free").map((p) => p.playerId) });
    } catch (e) {
      console.error("[free-pool] record failed:", e instanceof Error ? e.message : String(e));
    }
  }
  if (staleIr.length) {
    const who = staleIr.map((e) => `${e.name} (${e.injuryStatus ?? "healthy"})`).join(", ");
    console.log(`\n  held: ${who} on injured reserve no longer qualifies; Sleeper refuses every add until he is moved, and the reserve reconciler owns that move (a stash or a free seat at its second look; a cut waits for his final injury report unless it blocks a better move, held-moves.ts).`);
    // What it could have written, for the reconciler's hold and for the run
    // once the block lifts (held-moves.ts). Kept with no move too, so a
    // second look can say "no longer planned". Only our own roster's, on the
    // week as it is now.
    const held = buildHeldMoves({
      at: Date.now(), season, week, stale: staleIr.map((e) => e.playerId), doAdds, stashOnly, doClaims,
      add: writableAdds()[0], stream, currentStarters, weekPoints,
      idOf: (name) => idByName.get(name), teamOf: teamOfId, games: thisWeekGames,
    });
    if (leagueId === config.leagueId && rosterId === config.rosterId && week === (state.week || week)) {
      try { saveHeldMoves(held); } catch (e) { console.error("[held-moves] record failed:", e instanceof Error ? e.message : String(e)); }
    }
    logEvent("coach", "waiver-held", `Week ${week} waiver moves held: ${who} on injured reserve no longer qualifies, so Sleeper refuses every add until he is moved; the reserve reconciler owns that move (a stash or a free seat at its second look; a cut waits for his final injury report unless it blocks a better move, held-moves.ts).`, {
      week, leagueId, stale: staleIr.map((e) => e.playerId),
      stream: stream ? { add: stream.add, drop: stream.drop, forWeek: stream.forWeek } : null,
      freeAdds: freeAdds.map((m) => ({ add: m.add, drop: m.drop })), claim: claim ? { add: claim.add, drop: claim.drop } : null,
      held: held.moves, kinds: held.kinds,
    });
    return;
  }

  // --live: perform the moves for real.
  //
  // Claims used to be shadowed here no matter what, because the claim flow had
  // only ever existed as unverified trades-page DOM work, so the coach could
  // work out the right claim and then not make it. submit_waiver_claim is a
  // plain GraphQL mutation, so that gap is closed and a claim is submitted like
  // any other move. Still at most ONE per cycle: this league runs rolling
  // priority, not FAAB, so a successful claim costs our place in the queue.
  assertWritesAllowed(`perform week ${week} waiver moves`);
  const gql = tokenGql();
  const resolve = (name: string): string => {
    const id = idByName.get(name);
    if (!id) throw new Error(`no player id for "${name}"; refusing to guess on a roster write`);
    return id;
  };

  // TWO LOOKS before any move that costs a player (a drop or an IR stash). The
  // first live run records the exact move; a later run, at least 30 minutes on,
  // must plan the same move from fresh data before it is written. A move into
  // an open slot costs nobody and goes at once. (drop-intent.ts; the schedule
  // runs each job twice for this.) Filip, 2026-09-30: no rushing.
  const intents = new DropIntentStore();
  const nowMs2 = Date.now();
  // The records this run took at "go", by key: a breaker cooldown on the
  // write puts the record back as it was (deferred below).
  const taken = new Map<string, DropIntent>();
  // `writable` false = the write cannot go out now (IR locked): a first look
  // is still recorded, a due one is left standing.
  const confirmed = (kind: string, add: string, cost: string | null, writable = true): boolean => {
    if (!cost) return true;
    const prefix = `waiver:${kind}:${add}:`;
    const own = `${prefix}${cost}`;
    intents.settle(prefix, own, nowMs2);
    const key = lookKey(kind, add, cost, (k) => intents.get(k) !== null);
    const gate = decideIntent(intents.get(key), nowMs2);
    if (gate.action === "go" && writable) { taken.set(own, { ...intents.get(key)!, key: own }); intents.delete(key); return true; }
    if (gate.action === "record") {
      intents.put({ key: own, firstSeen: nowMs2, note: `${kind} ${add} costing ${cost}` });
      console.log(`  ${kind} ${add} (costs ${cost}): recorded, confirming on the next run`);
      logEvent("coach", "waiver-intent", `Would ${kind} ${add} costing ${cost}; confirming on a later run.`, { week, leagueId, kind, add, cost });
    } else {
      console.log(`  ${kind} ${add} (costs ${cost}): ${gate.action === "go" ? "confirmed, waiting for IR to unlock" : "waiting for the confirmation window"}`);
    }
    return false;
  };
  // The breaker's cooldown is a hold, not a changed decision: the two looks
  // stand and the record goes back with its retry instant, so the daemon's
  // confirm loop runs this move again (adds-capable, from the recorded kind)
  // at that instant instead of at the next day's slot. On 2026-10-16 the
  // Strange add was confirmed at 12:53, deferred until 13:23 and forgotten;
  // every later run was claims-only and roster 6 added him at 15:54. The
  // daily-limit refusal (freeze) is a human matter and keeps no record.
  const deferred = (kind: string, add: string, cost: string | null, err: DropRefused): number | null => {
    const retryAt = err.verdict.retryAt;
    if (!cost || err.verdict.freeze || !retryAt) return null;
    const key = `waiver:${kind}:${add}:${cost}`;
    intents.defer(taken.get(key) ?? { key, firstSeen: nowMs2, note: `${kind} ${add} costing ${cost}` }, retryAt);
    return retryAt;
  };

  // Sleeper's "The time to claim this player has passed": he is locked
  // until the clear, like a bye team's man (rules.ts waiverState). Its
  // answer, not a failed job: no alert, exit 0, and the lock keeps every
  // run until Wednesday (react, confirm, Tuesday's submit) from filing him
  // again. Reichard, 2026-10-16: six refusals in three days.
  const claimLocked = (kind: string, add: string, msg: string): boolean => {
    if (!CLAIM_LOCKED_RE.test(msg)) return false;
    const until = nextWaiverRunAt(nowMs2);
    lockClaim(resolve(add), until, msg, nowMs2);
    console.log(`  ${kind} ${add}: Sleeper refused the claim as past its time; locked until the clear at ${new Date(until).toISOString()}`);
    logEvent("coach", "waiver-claim-locked", `${kind} ${add}: Sleeper refused the claim as past its time; he is neither addable nor claimable until the clear at ${new Date(until).toISOString()}. The Wednesday run plans him afresh.`, { week, leagueId, kind, add, until, error: msg });
    return true;
  };

  // Streaming first: it covers a slot that would otherwise score zero, which is
  // worth more than any marginal ROS upgrade. A stream claim takes the single
  // per-cycle claim; a stream free-add costs no priority. A stream claim for
  // a LATER week never reaches here while the planner has a claim: planStream
  // (claimTaken) made it a wait, so no stream intent is recorded for it and
  // the confirm loop has nothing to fire; the claim loop below gets the claim.
  let claimUsed = false;
  // Only a run that can perform the stream may confirm it. confirmed()
  // consumes the recorded intent when it says go, so a claims-only run
  // confirming a free add (or the reverse) used the intent up and wrote
  // nothing.
  // A stream's free add is no stash add: it stays with the free-agent run.
  if (stream && !(stream.onWaivers ? doClaims : doAdds && !stashOnly)) {
    console.log(`  stream ${stream.add}: left for the ${stream.onWaivers ? "claim" : "free-agent"} run`);
    stream = null;
  }
  if (stream && !confirmed("stream", stream.add, stream.drop)) stream = null;
  if (stream) {
    try {
      if (stream.onWaivers && doClaims) {
        const res = await submitWaiverClaim(gql, resolve(stream.add), stream.drop ? resolve(stream.drop) : null);
        claimUsed = true;
        console.log(`  streamed (claim) ${stream.add} for week ${stream.forWeek}${stream.drop ? ` (dropping ${stream.drop})` : ""} [${res.status}]`);
        logEvent("coach", "waiver-stream", `Claimed ${stream.add} to cover week ${stream.forWeek} ${stream.position}${stream.drop ? `, dropping ${stream.drop}` : ""}.`, { week, forWeek: stream.forWeek, add: stream.add, drop: stream.drop, position: stream.position, via: "claim", reason: stream.reason, transaction_id: res.transactionId, status: res.status });
      } else if (!stream.onWaivers && doAdds) {
        const res = await addFreeAgent(gql, resolve(stream.add), stream.drop ? resolve(stream.drop) : null);
        console.log(`  streamed (free add) ${stream.add} for week ${stream.forWeek}${stream.drop ? ` (dropping ${stream.drop})` : ""} [${res.status}]`);
        logEvent("coach", "waiver-stream", `Added ${stream.add} to cover week ${stream.forWeek} ${stream.position}${stream.drop ? `, dropping ${stream.drop}` : ""}.`, { week, forWeek: stream.forWeek, add: stream.add, drop: stream.drop, position: stream.position, via: "free-add", reason: stream.reason, transaction_id: res.transactionId, status: res.status });
      }
      intents.settle("waiver:", "", nowMs2);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DropRefused) {
        const retryAt = deferred("stream", stream.add, stream.drop, err);
        logEvent("coach", "waiver-stream-deferred", `Stream ${stream.add} deferred by the breaker: ${err.verdict.reason}`, { week, add: stream.add, drop: stream.drop, retryAt });
      } else if (claimLocked("stream", stream.add, msg)) {
        // Locked until the clear; the next run streams the next free body or waits.
      } else {
        logEvent("coach", "waiver-stream-failed", `Stream ${stream.add} failed: ${msg}`, { week, add: stream.add });
        if (live) await sendAlert("Stream pickup failed", `Week ${stream.forWeek}: ${stream.add} — ${msg}`);
      }
    }
  }

  // An "ir-stash" add goes into the slot an injured player vacates, so the IR
  // move has to happen FIRST and has to be confirmed. Submitting the add on its
  // own is what produced "Your roster is either invalid or will be invalid
  // after this move" on 2026-09-19: the planner had picked the path, but
  // nothing ever performed it, and the alert told Filip to do it by hand.
  // Sleeper's lock refusal ("wait until this week's games are complete")
  // with a game in progress applies to every candidate equally, so it ends IR
  // moves for this run: trying it once per candidate produced five failures
  // and five alerts in one second. The same words with no game in progress
  // are about that one man (his own game has kicked off, rules.ts
  // reserveLockedAtKickoff, Daniels 2026-12-07): he is noted for the week and
  // the run plans again without him. Any OTHER refusal is about that one
  // player (R3), so the next best candidate gets one try.
  const stashRanked = stashCandidates({ roster, irEligible, currentStarters, stashLocked: stashLockedNames }, waiverCfg).map((p) => p.name);
  let stashLocked = false;
  // The man whose move to IR Sleeper refused as locked with no game in
  // progress, until a caller has planned again without him.
  let stashRefusedLocked: string | null = null;
  const stashRefusedNames = new Set<string>();
  let retried = false;
  const stashOnce = async (name: string): Promise<boolean> => {
    const id = resolve(name);
    const mine = (await leagueRosters(leagueId)).find((r) => r.roster_id === rosterId);
    const current = mine?.reserve ?? [];
    if (current.includes(id)) return true; // already there
    const back = await updateReserve(gql, [...current, id], rosterId, leagueId);
    if (!back.includes(id)) throw new Error(`read-back has ${JSON.stringify(back)}`);
    stashedThisRun = id;
    console.log(`  moved ${name} to IR, freeing an active slot`);
    logEvent("coach", "ir-stash", `Moved ${name} to injured reserve, freeing an active slot.`, { week, leagueId, player: name, reserve: back });
    return true;
  };
  // Sleeper refuses reserve writes while a game is in progress. Asked once,
  // before the first write, so a routine Sunday is one "deferred" line and
  // not a refused write logged as a failure. A failed read is not a lock:
  // the write decides.
  let lockChecked = false;
  // The slate was read and showed no game in progress, by status and by the
  // clock (rules.ts slateIdleByClock; startTime is ms, as Date.now): a
  // refusal as locked is then about the man, not the slate.
  let slateIdle = false;
  const reserveOpen = async (): Promise<boolean> => {
    if (!lockChecked) {
      lockChecked = true;
      const games = await weekGames(nflWeek).catch(() => []); // the NFL week as it is now, not the --week planning week
      slateIdle = reserveWritable(games) && slateIdleByClock(games, Date.now());
      if (games.length && !reserveWritable(games)) {
        stashLocked = true;
        console.log("  IR is locked while this week's games are in progress; IR moves wait for a later run");
        logEvent("coach", "ir-stash-deferred", "IR moves wait: Sleeper locks reserve while a game is in progress.", { week, leagueId });
      }
    }
    return !stashLocked;
  };
  // The id this run moved to IR, so a refused add or claim can put him back.
  let stashedThisRun: string | null = null;
  const undoStash = async (why: string): Promise<void> => {
    const id = stashedThisRun;
    if (!id) return;
    try {
      const mine = (await leagueRosters(leagueId)).find((r) => r.roster_id === rosterId);
      if (!mine) throw new Error("our roster is not in the live read");
      // Only into a slot that is really empty. If the add landed after all
      // (an error after the write), putting him back makes seventeen active
      // and the over-cap path cuts somebody.
      const fresh = buildRosterView(mine);
      const held = (await pendingClaimPlayers(gql, week, rosterId, leagueId).catch(() => ({ adds: [], drops: [], slotsNeeded: 1 }))).slotsNeeded;
      if (!fresh.reserveIds.has(id)) { stashedThisRun = null; return; }
      if (fresh.active.length + held >= slots.length + benchCap) throw new Error(`no empty active slot (${fresh.active.length} active, ${held} held)`);
      const back = await updateReserve(gql, (mine.reserve ?? []).filter((x) => x !== id), rosterId, leagueId);
      if (back.includes(id)) throw new Error(`read-back has ${JSON.stringify(back)}`);
      stashedThisRun = null;
      console.log(`  moved ${nameOf.get(id) ?? id} back off IR (${why})`);
      logEvent("coach", "ir-unstash", `Moved ${nameOf.get(id) ?? id} back to the active roster: ${why}.`, { week, leagueId, player: id, reserve: back });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // He stays on IR with his slot empty; the next run plans into it.
      console.error(`  could not move ${nameOf.get(id) ?? id} back off IR: ${msg}`);
      logEvent("coach", "ir-unstash-failed", `Could not move ${nameOf.get(id) ?? id} back off IR (${why}): ${msg}`, { week, leagueId, player: id });
    }
  };
  // `allowNext` false = exactly this player or nobody (a claim's two looks
  // confirmed him by name).
  const stashToIr = async (name: string, allowNext = true): Promise<boolean> => {
    if (!(await reserveOpen())) return false;
    if (stashLocked || stashRefusedNames.has(name) || stashLockedNames.has(name)) return false;
    try {
      return await stashOnce(name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (RESERVE_LOCKED_RE.test(msg) && slateIdle) {
        // Routine, not an incident: no game is in progress, so Sleeper is
        // refusing this man (his own game has kicked off; it lifts when the
        // NFL week rolls over). Note it for the week, and the caller plans
        // again over the same roster without him (replan). Once per man.
        console.error(`  could not move ${name} to IR: ${msg}`);
        noteStashRefused(resolve(name), season, nflWeek, msg, Date.now());
        stashLockedNames.add(name);
        stashRefusedLocked = name;
        logEvent("coach", "ir-stash-locked", `Sleeper refused ${name}'s move to IR as locked with no game in progress; his game this week has kicked off, so no IR move for him until the week is complete. The run plans again without him.`, { week, nflWeek, leagueId, player: name, error: msg });
        return false;
      }
      console.error(`  could not move ${name} to IR: ${msg}`);
      logEvent("coach", "ir-stash-failed", `Could not move ${name} to IR: ${msg}`, { week, leagueId, player: name });
      if (RESERVE_LOCKED_RE.test(msg)) {
        // A game is in progress, or the slate could not be read: the lock
        // ends with the game (rules.ts reserveWritable), and a later run
        // plans it again.
        stashLocked = true;
        return false;
      }
      stashRefusedNames.add(name);
      if (live) await sendAlert("IR move failed", `Week ${week}: ${name} could not be moved to IR. ${msg}`);
      const next = stashRanked.find((n) => n !== name && !stashRefusedNames.has(n) && !stashLockedNames.has(n));
      if (allowNext && next && !retried) {
        retried = true;
        console.log(`  trying the next IR candidate: ${next}`);
        return stashToIr(next);
      }
      return false;
    }
  };

  // Only the BEST current move is ever written, and only when it is the same
  // move a previous run recorded (two looks). A lesser move is not written
  // just because its own record aged: the second look must agree with the
  // first about what the best move is.
  // Up to three moves a run, each from a fresh plan over the roster as the
  // last one left it; a move that needs its second look ends the run.
  adds: for (let round = 0; round < 3 && doAdds && writableAdds()[0]; round++) {
    const m = writableAdds()[0]!;
    // Asked before the look is taken, as fileClaim does (claim-exec.ts): a
    // locked reserve must not use up the two looks.
    const open = m.dropPath !== "ir-stash" || (await reserveOpen());
    if (!confirmed(addKind, m.add, moveCost(m), open) || !open) break;
    try {
      if (m.dropPath === "ir-stash" && m.irStash && !(await stashToIr(m.irStash))) {
        // No slot was freed, so the add cannot land. Not an error: a failed
        // IR move is not a failed waiver run. When Sleeper refused this one
        // man, the plan has other paths: plan again without him (he is out of
        // the stash candidates now) and carry on with the best move, which
        // takes its own two looks. Each man is refused once a run, so this
        // ends; the round is not spent.
        if (stashRefusedLocked) {
          console.log(`  ${m.irStash} cannot go to IR (his game has kicked off); planning again without him`);
          stashRefusedLocked = null;
          replan();
          round--;
          continue;
        }
        break;
      }
      let res: { transactionId: string; status: string };
      let via: "free-add" | "claim" = "free-add";
      try {
        res = await addFreeAgent(gql, resolve(m.add), m.drop ? resolve(m.drop) : null);
        stashedThisRun = null; // the add landed in his slot: nothing to undo from here on
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // From Sunday kickoff until the waiver run clears, every unrostered
        // player is on waivers and Sleeper refuses free adds. The onWaivers
        // heuristic (dropped this week) cannot know that, so the answer is
        // to take Sleeper's word for it and file the same move as a claim.
        // Before 2026-09-22 this threw, the whole job exited 1, and two
        // alerts went out for a routine Tuesday.
        if (!/on waivers/i.test(msg)) throw err;
        if (!doClaims || claimUsed || stashOnly) {
          // An adds-only run has no business filing claims; the Tuesday claim
          // job owns that. Everyone else in the list is on waivers too.
          console.log(`  ${m.add} is on waivers; free adds are closed until the waiver run clears. Left for the claim job.`);
          logEvent("coach", "waiver-window", `Free adds closed (waiver window); ${m.add} left for the claim job.`, { week, leagueId, add: m.add });
          await undoStash(`${m.add} is on waivers and was not added`);
          break adds;
        }
        // A claim costs our waiver position, so the move must be one the
        // planner would have claimed had it known he was on waivers. A bench
        // swap of a point a week, or a depth body into an open slot, waits
        // for him to clear.
        const incoming = available.find((p) => p.name === m.add);
        if (!incoming || !claimFallbackAllowed(m, incoming, rosterState, waiverCfg, crowdedByes)) {
          console.log(`  ${m.add} is on waivers and not worth a claim; waiting for him to clear.`);
          logEvent("coach", "waiver-window", `${m.add} is on waivers; the move is not worth our waiver position, waiting for him to clear.`, { week, leagueId, add: m.add, drop: m.drop });
          await undoStash(`${m.add} is on waivers and was not added`);
          break adds;
        }
        res = await submitWaiverClaim(gql, resolve(m.add), m.drop ? resolve(m.drop) : null);
        stashedThisRun = null; // the claim holds his slot
        via = "claim";
        claimUsed = true;
      }
      console.log(`  ${via === "claim" ? "claimed (was on waivers)" : "added"} ${m.add}${m.drop ? ` (dropping ${m.drop})` : ""} [${res.status}]${m.rental ? " (one-week rental)" : ""}`);
      logEvent("coach", via === "claim" ? "waiver-claim" : "waiver-add", `${via === "claim" ? "Claimed" : "Added free agent"} ${m.add}${m.drop ? `, dropping ${m.drop}` : m.irStash ? `, ${m.irStash} moved to IR` : ""}${m.rental ? ` (one-week rental, +${m.weekGainPts} this week)` : ""}.`, {
        week, leagueId, add: m.add, drop: m.drop, stash: m.irStash, rental: m.rental, weekGain: m.weekGainPts, transaction_id: res.transactionId, status: res.status, via,
      });
      // Every other recorded waiver intent is stale now: the next move is
      // planned afresh over the roster as this one left it.
      intents.settle("waiver:", "", nowMs2);
      applyLanded(m, via === "claim");
      stashedThisRun = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DropRefused) {
        // The breaker decided; the record goes back with its retry instant
        // and the confirming run after the cooldown tries again.
        const retryAt = deferred(addKind, m.add, moveCost(m), err);
        console.log(`  ${m.add}: drop deferred by the breaker (${err.verdict.reason})`);
        logEvent("coach", "waiver-add-deferred", `Free-agent add ${m.add} deferred by the breaker: ${err.verdict.reason}`, { week, leagueId, add: m.add, drop: m.drop, retryAt });
        break;
      }
      if (claimLocked("add", m.add, msg)) {
        // The on-waivers fallback filed a claim and Sleeper will not take
        // one for him: locked until the clear, nothing more this run.
        await undoStash(`${m.add} is locked until the waiver clear and was not added`);
        break;
      }
      logEvent("coach", "waiver-add-failed", `Free-agent add ${m.add} failed: ${msg}`, { week, leagueId, add: m.add });
      await undoStash(`the add of ${m.add} failed`);
      if (live) await sendAlert("Free-agent add failed", `Week ${week}: ${m.add} — ${msg}`);
      throw err;
    }
  }

  // Claims, up to three a run on the same terms: after one is filed the
  // plan is made again with that add counted as ours and his seat held.
  for (let round = 0; round < 3 && claim && doClaims && !claimUsed; round++) {
    const cur = claim;
    try {
      // A claim through an IR slot parks the injured player first, and that
      // costs a look like any drop (claim-exec.ts). Before 2026-10-02 such a
      // claim was filed with no drop into a full roster.
      const out = await fileClaim(cur, {
        stashReady: () => reserveOpen(),
        confirmed,
        stash: (name) => stashToIr(name, false),
        submit: (add, drop) => submitWaiverClaim(gql, resolve(add), drop ? resolve(drop) : null),
        undoStash: () => undoStash(`the claim for ${cur.add} was refused`),
      });
      if (out.status === "held") {
        const refused = stashRefusedLocked;
        const why = stashLocked ? "IR is locked while a game is in progress"
          : refused ? `${refused}'s game this week has kicked off, so Sleeper will not move him to IR until the week is complete`
          : `${cur.irStash ?? "nobody"} could not be moved to IR`;
        console.log(`  claim ${cur.add}: not filed (${why})`);
        logEvent("coach", "waiver-claim-held", `Claim for ${cur.add} not filed: ${why}. ${refused ? "The run plans the claim again without him." : "The next waiver run plans it again."}`, { week, leagueId, add: cur.add, stash: cur.irStash });
        if (refused) {
          // The claim is planned again over the same roster without him; the
          // new best claim takes its own two looks.
          stashRefusedLocked = null;
          replan();
          round--;
          continue;
        }
        break;
      } else if (out.status === "filed") {
        const cost = cur.drop ? ` (dropping ${cur.drop})` : cur.irStash ? ` (${cur.irStash} moved to IR, no drop)` : "";
        console.log(`  claimed ${cur.add}${cost} [${out.submitStatus}]${cur.rental ? " (one-week rental)" : ""}`);
        logEvent("coach", "waiver-claim", `Submitted waiver claim for ${cur.add}${cur.drop ? `, dropping ${cur.drop}` : cur.irStash ? `, ${cur.irStash} moved to IR` : ""} (${cur.rental ? `one-week rental, +${cur.weekGainPts} this week` : `lineup +${cur.gainPts}, bench +${cur.benchGainPts} ROS`}).`, {
          week, leagueId, add: cur.add, drop: cur.drop, stash: cur.irStash, gainPts: cur.gainPts, benchGainPts: cur.benchGainPts, rental: cur.rental, weekGain: cur.weekGainPts,
          transaction_id: out.transactionId, status: out.submitStatus,
        });
        intents.settle("waiver:", "", nowMs2);
        applyLanded(cur, true);
        stashedThisRun = null;
      } else {
        break; // waiting on its second look
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DropRefused) {
        const retryAt = deferred("claim", cur.add, moveCost(cur), err);
        logEvent("coach", "waiver-claim-deferred", `Waiver claim ${cur.add} deferred by the breaker: ${err.verdict.reason}`, { week, leagueId, add: cur.add, drop: cur.drop, retryAt });
        return;
      }
      if (claimLocked("claim", cur.add, msg)) break; // fileClaim already undid any stash
      logEvent("coach", "waiver-claim-failed", `Waiver claim ${cur.add} failed: ${msg}`, { week, leagueId, add: cur.add });
      if (live) await sendAlert("Waiver claim failed", `Week ${week}: ${cur.add} — ${msg}`);
      throw err;
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`waiver-run failed: ${err instanceof Error ? err.message : String(err)}`);
    // Before the write gate nothing changed on the site, and the scheduler
    // may run this again. After it, a plain failure.
    process.exit(failureExitCode());
  });
