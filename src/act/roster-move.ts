#!/usr/bin/env bun
// The ONLY way a hand-made roster move happens.
//
// On 2026-09-30 I recommended, and Filip approved, cutting Jacory
// Croskey-Merritt to activate Nico Collins, working from values I had read on
// Monday. By Wednesday he was the best running back on the bench and Tyjae
// Spears was the right cut. The numbers were two days old and nobody re-read
// them at the moment of the write. This script exists so that cannot happen
// again: it reads live values at the moment it runs, prints the whole picture,
// and refuses a cut that is not the cheapest legal one unless told, in
// writing, why.
//
//   bun run src/act/roster-move.ts drop     <name>                       # release a player
//   bun run src/act/roster-move.ts add      <name> [--drop <name>]       # free-agent add
//   bun run src/act/roster-move.ts claim    <name> [--drop <name>]       # waiver claim
//   bun run src/act/roster-move.ts activate <name> [--drop <name> | --stash <name>]  # off IR
//   bun run src/act/roster-move.ts stash    <name>                       # onto IR
//
// A full roster is not yet a cut: an active player who qualifies for IR takes
// the returning man's seat (--stash, one reserve write, nobody cut), and the
// tool refuses a --drop while such a man exists unless told why (the daemon's
// rule, reserve-reconcile.ts, 2026-10-12).
//
// Nothing is written without --write. A cut that is not the lowest-valued
// legal candidate needs --override "<reason>". Every write is recorded in the
// drop ledger as "manual" and in the activity log with the values it saw.

import { config } from "../config.ts";
import { sleeper } from "../sleeper/client.ts";
import { leagueRosters, weekSchedule } from "../sleeper/graphql.ts";
import { forcedCutNotBefore, fmtZoned, claimHoldUntil } from "./reserve-hold.ts";
import { tokenGql, myRosterView, addFreeAgent, submitWaiverClaim, dropPlayers, updateReserve, currentStarters, cancelWaiverClaim } from "../league/api.ts";
import { loadValues, liveStatusFromRosters, toRail, notPlaying, markSurplus, surplusNewcomer, DEPTH_CAP, type PlayerValue } from "../analysis/value.ts";
import { DEFAULT_RAILS, canDrop } from "../analysis/rails.ts";
import { SWAP_POSITIONS } from "../analysis/streaming.ts";
import { lostWeek, markLostWeek, loadLostWeekEvidence } from "../analysis/lost-week.ts";
import { handLegalCuts, secondDay, cutWorth, swapGain, swapMargins } from "./hand-cuts.ts";
import { recordValues, priorValues, type PriorValues } from "../analysis/value-history.ts";
import { bestLineup } from "../analysis/trade.ts";
import { loadWeekFacts } from "../analysis/week-projections.ts";
import { weekLineupGain, weekLockOf, stashCandidates } from "../analysis/waivers.ts";
import { irEligible, staleReserve, kickoffLockedNames } from "../sleeper/rules.ts";
import { byeWeek } from "../data/byes.ts";
import { healthHold, type Health } from "../analysis/health.ts";
import { loadHealthReads, readHealth, healthOf } from "../data/health-read.ts";
import { logEvent } from "../log.ts";
import { noteCancelRefused, stashRefusals } from "../league/claim-lock.ts";
import { pendingClaimPlayers, claimsToCancel, railsWithPendingDrops, heldReason, claimDropsOf, NO_PENDING, type HeldClaim } from "./pending-claims.ts";

const args = process.argv.slice(2);
const cmd = args[0] ?? "";
const WRITE = args.includes("--write");
const opt = (k: string): string | undefined => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const OVERRIDE = opt("override");
// Words up to the first flag are the target; the words after --drop (or
// --stash) up to the next flag are that name. Quoting is optional either way.
const rest = args.slice(1);
const firstFlag = rest.findIndex((a) => a.startsWith("--"));
const name = (firstFlag < 0 ? rest : rest.slice(0, firstFlag)).join(" ").trim();
const flagName = (flag: string): string | undefined => {
  const i = rest.indexOf(`--${flag}`);
  if (i < 0) return undefined;
  const n = rest.slice(i + 1).findIndex((a) => a.startsWith("--"));
  const words = rest.slice(i + 1, n < 0 ? rest.length : i + 1 + n);
  return words.length ? words.join(" ") : undefined;
};
const dropName = flagName("drop");
const stashName = flagName("stash");

if (!cmd || !name) {
  console.log("usage: roster-move.ts <drop|add|claim|activate|stash> <player name> [--drop <name> | --stash <name>] [--write] [--override <reason>]");
  process.exit(2);
}

const gql = tokenGql();
const state = await sleeper.nflState();
const week = Math.max(1, state.week || 1);
const league = await sleeper.league(config.leagueId);
const rosters = await leagueRosters(config.leagueId);
const values = await loadValues(state.season || config.season, week, league.scoring_settings, liveStatusFromRosters(rosters), { forceRefresh: true });
// THE DAY CHECK's second day (waivers.ts): store today's table, read the earlier one.
let priorDay: PriorValues | null = null;
try {
  recordValues(values.values(), week);
} catch (e) {
  console.error("[value-history] record failed:", e instanceof Error ? e.message : String(e));
}
try {
  priorDay = priorValues();
} catch (e) {
  console.error("[value-history] read failed:", e instanceof Error ? e.message : String(e));
}
const view = await myRosterView();
// null: the leg could not be read. Nobody is then known to start, and this
// week's lineup gain of a swap is unknown (no slot is known locked or open).
const legRead = await currentStarters(gql, week, []).catch(() => null);
const starterIds = legRead ?? [];
const legKnown = starterIds.some((id) => id && id !== "0");
const starters = new Set(starterIds);
const pending = await pendingClaimPlayers(gql, week).catch(() => NO_PENDING);
const weekFacts = await loadWeekFacts(state.season || config.season, week, league.scoring_settings);
const startable = weekFacts.startable;
const SLOTS = league.roster_positions.filter((s) => s !== "BN" && s !== "IR");
const taken = new Set(rosters.flatMap((r) => r.players ?? []));

const byName = (n: string): PlayerValue | undefined => {
  const q = n.toLowerCase();
  const exact = [...values.values()].find((v) => v.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = [...values.values()].filter((v) => v.name.toLowerCase().includes(q));
  if (partial.length > 1) { console.error(`"${n}" matches ${partial.map((v) => v.name).join(", ")}; be exact`); process.exit(2); }
  return partial[0];
};
const fmt = (v: PlayerValue | undefined, id: string): string => v
  ? `${v.name.padEnd(24)} ${v.position.padEnd(3)} ${String(v.valueAvg).padStart(5)}/wk  ROS ${String(Math.round(v.value)).padStart(4)}  season ${String(Math.round(v.seasonPoints)).padStart(4)} (${v.position}${v.seasonRank})  ${v.injuryStatus ?? "healthy"}${v.stash ? "  STASH" : ""}${v.suspect ? "  FLOOR (impossible row left out)" : ""}`
  : `${id.padEnd(24)} (no value)`;

// The picture, live.
const lostEvidence = await loadLostWeekEvidence(state.season || config.season, week, league.scoring_settings);
const rail = markLostWeek(markSurplus(view.active.map((e) => { const v = values.get(e.playerId); return v ? toRail(v, { bye: byeWeek(v.team) ?? undefined }) : { playerId: e.playerId, name: e.name, position: e.position, points: 0 }; })), lostEvidence);
// Every committed man (pending-claims.ts): the drop of a pending claim and
// each leg we give in a live trade of ours (an open offer, or an accepted
// trade in review). Neither is a cut, a stash, or a body who fills a slot.
const pendingDrops: string[] = pending.drops;
const heldRails = railsWithPendingDrops(DEFAULT_RAILS, rail, pending);
// Who may leave (hand-cuts.ts handLegalCuts): the cut order less the rails,
// a committed man and the starters this week's cut keeps
// (roster-fit.ts keptStarters: a kicker or defense with a better body
// behind him who can take the slot is not kept, and for an add a starting
// back, receiver or tight end the target beats at his own position and can
// replace this week is a legal cut for him, the engine's same-position
// upgrade). Plus the stream's swap: a starting kicker or defense on bye or
// ruled out THIS week, nobody rostered to fill his slot, is the drop for a
// target at his position who plays it (`covered`, streaming.ts planStream's
// need-week swap, 2026-10-27).
const newcomer = (cmd === "add" || cmd === "claim") && name ? values.get(byName(name)?.playerId ?? "") : undefined;
const { cuts: legalCuts, covered } = handLegalCuts({ week, roster: rail, starters: rail.filter((p) => starters.has(p.playerId!)).map((p) => p.name), pendingDrops, canFill: startable, newcomer: newcomer ? toRail(newcomer) : undefined });
const isCovered = (p: PlayerValue): boolean => covered.some((c) => c.playerId === p.playerId);
// Who could go to IR instead of a cut (the daemon's filter, waivers.ts
// stashCandidates): IR-eligible under the league's flags, not a starter this
// week (a starter whose own tag qualifies for IR is benched by the guard as
// soon as writes are legal, so he counts as a bench man), not a pending
// claim's drop; longest absence first.
//
// Minus the men Sleeper will not move to IR now (rules.ts
// reserveLockedAtKickoff: his own game this week has kicked off, which lifts
// when the week is complete; or it refused him this week, claim-lock.ts).
// The schedule unreadable: nobody is locked by kickoff.
const slateNow = await weekSchedule(state.season || config.season, week).catch(() => null);
const stashLockedNames = kickoffLockedNames(rail.map((p) => ({ name: p.name, team: values.get(p.playerId ?? "")?.team })), slateNow, Date.now());
const kickoffLocked = new Set(stashLockedNames);
const refusedIds = new Set(stashRefusals(state.season || config.season, week));
for (const p of rail) if (p.playerId && refusedIds.has(p.playerId)) stashLockedNames.add(p.name);
const stashLockWhy = (n: string): string => kickoffLocked.has(n)
  ? `${n}'s game this week has kicked off: Sleeper will not move him to IR until the week is complete`
  : `Sleeper refused ${n}'s move to IR this week: it will not take him until the week is complete`;
const stashPool = (stashLocked: ReadonlySet<string> | null) => stashCandidates(
  { roster: rail, irEligible: (st) => irEligible(st, league.settings), currentStarters: rail.filter((p) => starters.has(p.playerId!) && !irEligible(p.injuryStatus, league.settings)).map((p) => p.name), stashLocked },
  { rails: heldRails },
);
const stashable = stashPool(stashLockedNames);
// Men who would be stashable but for the lock alone.
const lockedButQualifying = stashLockedNames.size ? stashPool(null).filter((p) => stashLockedNames.has(p.name)) : [];
const tradeGiveOf = (id: string) => pending.tradeGives.find((g) => g.playerId === id);
console.log(`\nWeek ${week}. Active ${view.active.length}/${league.roster_positions.length}, IR ${view.reserve.map((e) => e.name).join(", ") || "empty"}. Pending claims: +${pending.adds.length} / -${claimDropsOf(pending).length}. Trade legs held: ${pending.tradeGives.length}.`);
console.log("\nOUR ROSTER (live values; * = starts this week; cut order among legal cuts shown)");
for (const e of [...view.active].sort((a, b) => (values.get(b.playerId)?.value ?? 0) - (values.get(a.playerId)?.value ?? 0))) {
  const idx = legalCuts.findIndex((p) => p.playerId === e.playerId);
  const give = tradeGiveOf(e.playerId);
  console.log(`  ${starters.has(e.playerId) ? "*" : " "} ${fmt(values.get(e.playerId), e.playerId)}${idx >= 0 ? `   cut #${idx + 1}` : ""}${give ? `   HELD: trade ${give.transactionId} (${give.status})` : ""}`);
}
for (const e of view.reserve) console.log(`  IR ${fmt(values.get(e.playerId), e.playerId)}`);

const target = byName(name);
if (!target) { console.error(`\nno player named "${name}" in the value table`); process.exit(2); }
console.log(`\nTARGET  ${fmt(target, target.playerId)}`);
if (target.suspect) console.log(`his value is a floor: ${target.suspect}; that week is left out of it`);
const drop = dropName ? byName(dropName) : undefined;
if (dropName && !drop) { console.error(`no player named "${dropName}"`); process.exit(2); }
const stash = stashName ? byName(stashName) : undefined;
if (stashName && !stash) { console.error(`no player named "${stashName}"`); process.exit(2); }
if (stash && cmd !== "activate") { console.error("--stash is for `activate` only"); process.exit(2); }
if (stash && drop) { console.error("--stash or --drop, not both: the stash makes the seat"); process.exit(2); }

// The cut check: whoever leaves must be the cheapest legal cut, or say why not.
// A swap at the target's own position by a target who would NOT start in
// the rest-of-season lineup is the engine's bench upgrade (waivers.ts
// evalPaths: the cheapest same-position body goes, whatever a cheaper body
// at another position is worth), so the order is among that position's
// legal cuts. A target who starts costs the cheapest cut overall, as the
// engine charges him. A kicker or defense swap replaces the man at his
// own position whether or not the target starts (streaming.ts planStream:
// the spare or the covered man leaves, never the cheapest cut overall), so
// at the swap positions the order is the position's.
function checkCut(leaving: PlayerValue, target?: PlayerValue): void {
  const slots = league.roster_positions.filter((s) => s !== "BN" && s !== "IR");
  const targetStarts = !!target && bestLineup([...rail, toRail(target)], slots).starters.some((s) => s.player?.playerId === target.playerId);
  const samePosition = !!target && target.position === leaving.position && (!targetStarts || SWAP_POSITIONS.has(leaving.position));
  const order = samePosition ? legalCuts.filter((p) => p.position === leaving.position) : legalCuts;
  const rank = order.findIndex((p) => p.playerId === leaving.playerId);
  if (rank < 0) {
    // An empty order is the same refusal: the reason stays in writing, so
    // --override still works (a kicker swap with no week table, say). The
    // rails' own reason when they have one (a committed man names the
    // claim or the trade that holds him).
    const verdict = canDrop(leaving.name, rail, heldRails);
    const why = heldReason(leaving.playerId, pending) ?? (verdict.allowed ? "a kept starter this week or a protected stash" : verdict.reason);
    console.error(`\n${leaving.name} is not a legal cut: ${why}${order.length ? "" : `; no legal cut exists${samePosition ? ` at ${leaving.position}` : ""}`}.`);
    if (!OVERRIDE) process.exit(2);
    console.error(`override given: ${OVERRIDE}`);
  } else if (rank > 0) {
    const cheapest = order[0]!;
    console.error(`\n${leaving.name} is cut #${rank + 1}; the cheapest legal cut is ${cheapest.name} (${Math.round(cheapest.points)} ROS vs ${Math.round(rail.find((p) => p.playerId === leaving.playerId)?.points ?? leaving.value)}).`);
    if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
    console.error(`override given: ${OVERRIDE}`);
  } else {
    console.log(`\n${leaving.name} is the cheapest legal cut.`);
  }
}

const cap = league.roster_positions.length;
switch (cmd) {
  case "drop": {
    if (!view.ownedIds.has(target.playerId)) { console.error("not ours"); process.exit(2); }
    checkCut(target);
    if (!WRITE) { console.log("\n(dry) would drop him. Add --write."); break; }
    const r = await dropPlayers(gql, [target.playerId], config.rosterId, config.leagueId, "manual");
    logEvent("coach", "manual-move", `Manual drop of ${target.name}.`, { drop: target.playerId, values: { drop: target }, override: OVERRIDE ?? null, status: r.status });
    console.log(`dropped [${r.status}]`);
    break;
  }
  case "add":
  case "claim": {
    if (taken.has(target.playerId)) { console.error("he is on a roster"); process.exit(2); }
    const full = view.active.length + pending.slotsNeeded >= cap;
    if (full && !drop) { console.error(`roster full (${view.active.length} + ${pending.slotsNeeded} held); name a --drop. Cheapest legal cut: ${legalCuts[0]?.name}`); process.exit(2); }
    // The depth cap on the roster as it stands after the move (waivers.ts
    // asAfterMove, the planner's own rule): a newcomer beyond the cap at his
    // position is worth zero, so no cut buys him.
    const afterMove = [...rail.filter((p) => p.playerId !== drop?.playerId), toRail(target)];
    if (surplusNewcomer(afterMove, toRail(target))) {
      console.error(`\n${target.name} would be the ${(DEPTH_CAP[target.position] ?? 0) + 1}rd ${target.position} after this move (beyond the depth cap of ${DEPTH_CAP[target.position]}): worth zero.`);
      if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
      console.error(`override given: ${OVERRIDE}`);
    }
    if (drop) {
      checkCut(drop, target);
      // What the drop man is worth to the swap: zero when the depth cap makes
      // him surplus (hand-cuts.ts cutWorth), the raw table otherwise.
      const dropWorth = cutWorth({ row: rail.find((p) => p.playerId === drop.playerId), value: drop.value, seasonPoints: drop.seasonPoints, prior: priorDay?.points.get(drop.playerId) });
      const gainWk = swapGain({ targetValue: target.value, weeksLeft: target.weeksLeft, worth: dropWorth });
      const dropWk = dropWorth.surplus ? `${Math.round((dropWorth.points / target.weeksLeft) * 10) / 10}/wk (surplus: beyond the depth cap of ${DEPTH_CAP[drop.position]} at ${drop.position}, worth zero)` : `${drop.valueAvg}/wk`;
      console.log(`swap value: ${target.name} ${target.valueAvg}/wk for ${drop.name} ${dropWk} = ${gainWk >= 0 ? "+" : ""}${gainWk}/wk`);
      // The day check (waivers.ts THE DAY CHECK): the same margin on the most
      // recent earlier stored day's value. Never at a kicker or defense, never
      // the stream's cover swap.
      const day = secondDay({
        target: target.name, drop: drop.name, targetPrior: priorDay?.points.get(target.playerId), dropPrior: dropWorth.prior,
        prior: priorDay ? { day: priorDay.day, weeksLeft: priorDay.weeksLeft } : null,
        exempt: isCovered(drop) || SWAP_POSITIONS.has(drop.position),
      });
      console.log(day.line);
      // The stable check (waivers.ts verdict): a target who is not playing
      // now carries a rest-of-season feed built on an assumed return, so the
      // swap must hold on the full-season projection too, by the same bar.
      // An unlisted drop (season 0) is unknown, not zero: the check fails (waivers.ts lineupDelta).
      // The same check on the cut (waivers.ts verdict, 2026-10-31): a drop
      // who has lost his week from the one value (lost-week.ts: Harvey for
      // Coleman, 10-30; Evans for Allen, 01-01) means the swap must hold on
      // the season too. Never a kicker or defense: his swap is the stream's.
      // The health read (waivers.ts THE HEALTH READ): a newcomer with a
      // designation, a missed practice or an injury in his last game is held
      // like one not playing; a season-over or unread newcomer is refused.
      // Never for the stream's cover swap, a kicker or defense cut, or a
      // defense newcomer. The read is a CLI wait, so it reads him at once.
      const healthBound = !isCovered(drop) && !SWAP_POSITIONS.has(drop.position) && target.position !== "DEF";
      let health: Health | undefined;
      if (healthBound) {
        const cached = await loadHealthReads();
        const ask = { playerId: target.playerId, name: target.name, team: target.team, position: target.position, status: (target.injuryStatus ?? "").trim() };
        health = healthOf(cached.reads[target.playerId], target.injuryStatus, Date.now());
        if (!health) health = healthOf((await readHealth([ask]))[target.playerId], target.injuryStatus, Date.now());
      }
      const hold = healthBound ? healthHold({ injuryStatus: target.injuryStatus, health }) : null;
      console.log(`health: ${!healthBound ? "not bound (a stream cover swap, a kicker or defense cut, or a defense newcomer)" : hold ? `${hold.kind}: ${hold.why}` : `clear (${health!.why})`}`);
      const unstableSide = notPlaying(target.injuryStatus) ? `${target.name} is ${target.injuryStatus} (the feed assumes his return)`
        : hold?.kind === "doubt" ? `${target.name}'s health is in doubt (${hold.why}) and the feed has not sized it`
        : lostWeek(rail.find((p) => p.playerId === drop.playerId) ?? toRail(drop));
      const { seasonWk, stableFails } = swapMargins({ targetValue: target.value, targetSeason: target.seasonPoints, weeksLeft: target.weeksLeft, worth: dropWorth, unstable: unstableSide !== null });
      if (unstableSide) console.log(`stable check: ${unstableSide}; season ${Math.round(target.seasonPoints)} vs ${Math.round(dropWorth.seasonPoints)} = ${seasonWk >= 0 ? "+" : ""}${seasonWk}/wk over the season`);
      // The week wait (waivers.ts verdict): a swap that lowers this week's
      // lineup by cutting a man who plays for us this week waits for the week.
      const weekPoints = new Map<string, number>();
      for (const p of rail) weekPoints.set(p.name, weekFacts.points(p, weekFacts.teamOf(p.playerId ?? "")));
      weekPoints.set(target.name, weekFacts.points({ playerId: target.playerId, injuryStatus: target.injuryStatus }, target.team, true));
      // Starters whose game has kicked off hold their slots (waivers.ts
      // weekLineupGain); the team is the week table's, else the value's.
      const teamNow = (id: string): string | null => weekFacts.teamOf(id) ?? values.get(id)?.team ?? null;
      const weekGain = legKnown ? weekLineupGain({ ...toRail(target), onWaivers: false }, drop.name, { roster: rail, openBenchSlots: 0, openIrSlots: 0, startingSlots: SLOTS, weekPoints, weekLock: weekLockOf(starterIds, SLOTS.length, rail, (p) => weekFacts.begun(teamNow(p.playerId ?? ""))) }) : 0;
      const playsThisWeek = (weekPoints.get(drop.name) ?? 0) > 0;
      console.log(legKnown
        ? `this week: lineup ${weekGain >= 0 ? "+" : ""}${weekGain} with the swap${weekFacts.known ? "" : " (no week table: taken as 0)"}${playsThisWeek ? `; ${drop.name} plays this week (${weekPoints.get(drop.name)})` : ""}`
        : `this week: the lineup on the site could not be read, so the swap's effect on the week is unknown${playsThisWeek ? `; ${drop.name} plays this week (${weekPoints.get(drop.name)})` : ""}`);
      // The stream's swap (streaming.ts planStream): the slot starts nobody
      // without him, so the add bar does not apply; the newcomer is judged
      // on the week, not the season, and the covered man is the drop.
      const cover = isCovered(drop);
      if (cover) {
        // The engine's own pick for the slot (planStream's swap): the best
        // rest-of-season value among the free men at the position who play
        // this week. A worse hand pick is said, never refused.
        const enginePick = [...values.values()].filter((v) => v.position === target.position && !taken.has(v.playerId) && startable(toRail(v), toRail(drop))).sort((a, b) => b.value - a.value || b.valueAvg - a.valueAvg)[0];
        console.log(`stream cover: ${drop.name} is off in week ${week}; ${target.name} plays it and takes his slot (${weekPoints.get(target.name)} this week); the add bar does not apply${enginePick && enginePick.playerId !== target.playerId ? `; the engine's pick is ${enginePick.name} (${Math.round(enginePick.value)} ROS vs ${Math.round(target.value)})` : ""}`);
      }
      if (gainWk < 1 && !cover && !OVERRIDE) { console.error("under 1.0 points per week: not a swap worth a drop. --override to insist."); process.exit(2); }
      if (day.refusal && !OVERRIDE) { console.error(day.refusal); process.exit(2); }
      if (hold && hold.kind !== "doubt" && !OVERRIDE) { console.error(hold.kind === "over" ? `the reporting has ${target.name}'s season over (${hold.why}): no cut for him. --override to insist.` : `${target.name}'s health could not be read: no cut for a newcomer nobody has read. Run it again, or --override to insist.`); process.exit(2); }
      if (stableFails && !OVERRIDE) { console.error(`${unstableSide}, and the swap is under 1.0 points per week on the season projection: a cut is for the season; the Tuesday re-rate carries the injury's real length. --override to insist.`); process.exit(2); }
      // An add only: a claim's drop lands at the clear, after the week for the weekly run, and the engine never holds one.
      // No numbers, no decision: with the leg unread the week's cost of cutting a man who plays is unknown.
      if (cmd === "add" && !legKnown && playsThisWeek && !OVERRIDE) { console.error(`the lineup on the site could not be read and ${drop.name} plays this week: whether the swap lowers the week is unknown. Run it again, or --override to insist.`); process.exit(2); }
      if (cmd === "add" && weekGain < 0 && playsThisWeek && !OVERRIDE) { console.error(`lowers this week's lineup while ${drop.name} plays for us: wait for the week, the drop costs it nothing once it is over. --override to insist.`); process.exit(2); }
    }
    if (!WRITE) { console.log(`\n(dry) would ${cmd} him${drop ? ` dropping ${drop.name}` : ""}. Add --write.`); break; }
    let r: { transactionId: string; status: string };
    try {
      r = cmd === "add"
        ? await addFreeAgent(gql, target.playerId, drop?.playerId ?? null, config.rosterId, config.leagueId, "manual")
        : await submitWaiverClaim(gql, target.playerId, drop?.playerId ?? null, config.rosterId, config.leagueId, "manual");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/on waivers/i.test(msg)) { console.error("Sleeper: he is on waivers. Re-run with `claim`."); process.exit(2); }
      throw err;
    }
    logEvent("coach", "manual-move", `Manual ${cmd}: ${target.name}${drop ? `, dropping ${drop.name}` : ""}.`, { cmd, add: target.playerId, drop: drop?.playerId ?? null, values: { add: target, drop }, override: OVERRIDE ?? null, status: r.status, transactionId: r.transactionId });
    console.log(`${cmd} [${r.status}] ${r.transactionId}`);
    break;
  }
  case "activate": {
    if (!view.reserveIds.has(target.playerId)) { console.error("not on our IR"); process.exit(2); }
    const stale = staleReserve(view, league.settings).some((e) => e.playerId === target.playerId);
    console.log(stale ? "he is no longer IR-eligible (must move)" : "he is still IR-eligible");
    // Same rule as the daemon (reserve-reconcile.ts, 2026-10-07): a seat held
    // for a pending no-drop claim is still a seat for him; the claims left
    // without one are cancelled, cheapest first, never traded for a cut.
    const full = view.active.length >= cap;
    const held: HeldClaim[] = pending.claims.filter((c) => c.seats > 0).map((c) => ({
      ...c, value: Math.max(0, ...c.adds.map((id) => values.get(id)?.value ?? 0)), names: c.adds.map((id) => values.get(id)?.name ?? id),
    }));
    const cancel = claimsToCancel(held, full ? 0 : cap - view.active.length - 1);
    const seatBy = stashable.length ? `IR-eligible for his seat: ${stashable.map((p) => `${p.name} (${p.injuryStatus})`).join(", ")}; use --stash "<name>"` : "nobody on the bench is IR-eligible";
    if (full) {
      if (!drop && !stash) { console.error(`roster full; name a --stash or a --drop. ${seatBy}. Cheapest legal cut: ${legalCuts[0]?.name}${legalCuts[0] && target.value < legalCuts[0].points ? ` (he is worth less than that himself: release him instead)` : ""}`); process.exit(2); }
      if (stash) {
        // The daemon's seat rule: the same filter, so a hand stash is one the
        // engine would make. A man it would not stash needs the reason in writing.
        if (!view.activeIds.has(stash.playerId)) { console.error(`${stash.name} is not on our active roster`); process.exit(2); }
        if (!irEligible(stash.injuryStatus, league.settings)) { console.error(`${stash.name} is ${stash.injuryStatus ?? "healthy"}: not IR-eligible in this league`); process.exit(2); }
        if (stashLockedNames.has(stash.name)) {
          console.error(`\n${stashLockWhy(stash.name)}.`);
          if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
          console.error(`override given: ${OVERRIDE}`);
        } else if (!stashable.some((p) => p.playerId === stash.playerId)) {
          console.error(`\n${stash.name} is IR-eligible but the engine would not stash him (a starter this week, a pending claim's drop, a live trade's leg, or never-drop). ${seatBy}.`);
          if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
          console.error(`override given: ${OVERRIDE}`);
        } else if (stashable[0]!.playerId !== stash.playerId) {
          console.log(`\n${stash.name} is a stash; the engine would stash ${stashable[0]!.name} first (longest absence first).`);
        }
        console.log(`\n${stash.name} (${stash.injuryStatus}) takes the IR seat; nobody is cut.`);
      } else {
        if (stashable.length && !OVERRIDE) { console.error(`\na cut is not needed: ${seatBy}. --override to cut ${drop!.name} anyway.`); process.exit(2); }
        if (stashable.length) console.error(`override given: ${OVERRIDE}`);
        // The engine holds here (reserve-reconcile.ts planReserveActivation): the only men who qualify for IR are locked out by their own kickoff.
        // Only when the man coming off IR has no game left this week (his team has kicked off or has none); with his game ahead the final-report hold below decides. The schedule unread: no refusal.
        const returnerTeam = view.reserve.find((e) => e.playerId === target.playerId)?.team ?? null;
        const returnerKickoff = slateNow ? forcedCutNotBefore(returnerTeam, slateNow)?.kickoff ?? null : undefined;
        const returnerDone = returnerKickoff !== undefined && (returnerKickoff === null || returnerKickoff <= Date.now());
        if (!stashable.length && lockedButQualifying.length && returnerDone) {
          const many = lockedButQualifying.length > 1;
          console.error(`\n${lockedButQualifying.map((p) => `${p.name} (${p.injuryStatus ?? "injured"})`).join(", ")} ${many ? "qualify" : "qualifies"} for injured reserve, but ${many ? "their games" : "his game"} this week ${many ? "have" : "has"} kicked off and Sleeper takes ${many ? "them" : "him"} when the week is complete; the engine holds and cuts nobody.`);
          if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
          console.error(`override given: ${OVERRIDE}`);
        }
        checkCut(drop!);
        // The engine's hold (reserve-hold.ts, 2026-10-14): a forced cut is
        // not made before the man's final injury report. A hand cut ahead
        // of it needs the reason in writing.
        const slate = await weekSchedule(state.season || config.season, week).catch(() => null);
        const team = view.reserve.find((e) => e.playerId === target.playerId)?.team ?? null;
        const hold = slate ? forcedCutNotBefore(team, slate) : null;
        if (!slate) {
          console.error(`\nthis week's schedule could not be read, so when his final injury report is due is unknown; the engine waits for a read that has it.`);
          if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
          console.error(`override given: ${OVERRIDE}`);
        } else if (hold && Date.now() < hold.until) {
          console.error(`\nthe cut for his seat waits for his final injury report: not before ${fmtZoned(hold.until)} (Out again on it means IR-eligible and nobody cut).`);
          if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
          console.error(`override given: ${OVERRIDE}`);
        }
      }
    } else if (drop || stash) { console.error(`a seat is free (${view.active.length} active${pending.slotsNeeded ? `, ${pending.slotsNeeded} held by pending claims` : ""}); no --drop or --stash for an activation`); process.exit(2); }
    // The engine waits here (reserve-reconcile.ts planReserveActivation,
    // 2026-12-09): a claim that would lose its seat to him processes within
    // minutes at the Wednesday clear, and Sleeper refuses a cancel that late.
    // He is activated after the claim, or at the deadline. The slate unread
    // counts as a wait: the engine waits for a read.
    if (pending.unread) console.error("warning: the pending claims could not be fully read; a claim may hold the seat and is not listed");
    if (!full && cancel.length) {
      const until = claimHoldUntil(slateNow, [...view.active, ...view.reserve].map((e) => e.team), Date.now());
      if (Date.now() < until) {
        console.error(`\nthe engine holds: the seat is held for the pending claim for ${cancel.map((c) => `${c.names.join(" + ")} (transaction ${c.transactionId})`).join("; ")}; it waits for the claim to process, until ${fmtZoned(until)} at the latest${slateNow ? "" : " (this week's schedule could not be read)"}, and then he is activated and a claim still pending is cancelled.`);
        if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
        console.error(`override given: ${OVERRIDE}`);
      }
    }
    // Past the refusal, so a refused run never says a claim was cancelled.
    for (const c of cancel) console.log(`the pending claim for ${c.names.join(" + ")} (${Math.round(c.value)} ROS) has no seat once he is active: cancelled`);
    const reserveAfter = [...view.reserve.map((e) => e.playerId).filter((id) => id !== target.playerId), ...(stash ? [stash.playerId] : [])];
    if (!WRITE) { console.log(`\n(dry) would ${full ? (stash ? `move ${stash.name} to IR and ` : `drop ${drop!.name} and `) : ""}activate him${cancel.length ? ` and cancel ${cancel.length} claim(s)` : ""}; IR would be [${reserveAfter.join(", ")}]. Add --write.`); break; }
    if (full && drop) await dropPlayers(gql, [drop.playerId], config.rosterId, config.leagueId, "manual");
    const back = await updateReserve(gql, reserveAfter);
    if (stash && !back.includes(stash.playerId)) { console.error(`Sleeper echoed IR [${back.join(", ")}] without ${stash.name}; check the roster`); }
    logEvent("coach", "manual-move", `Manual activation of ${target.name}${drop ? `, dropping ${drop.name}` : ""}${stash ? `, ${stash.name} to IR in his place` : ""}.`, { activate: target.playerId, drop: drop?.playerId ?? null, stash: stash?.playerId ?? null, reserve: back, override: OVERRIDE ?? null, cancel: cancel.map((c) => c.transactionId) });
    console.log(`activated; IR now [${back.join(", ")}]`);
    for (const c of cancel) {
      try {
        const status = await cancelWaiverClaim(gql, c.transactionId, c.leg);
        logEvent("coach", "claim-cancelled", `Waiver claim for ${c.names.join(" + ")} cancelled: no seat once ${target.name} is off injured reserve.`, { transactionId: c.transactionId, leg: c.leg, adds: c.adds, value: c.value, status, player: target.playerId });
        console.log(`cancelled claim ${c.transactionId} [${status}]`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const known = noteCancelRefused(c.transactionId, c.adds, msg);
        logEvent("coach", "claim-cancel-failed", `Could not cancel the waiver claim for ${c.names.join(" + ")}: ${msg}. It has no seat; if it is still pending it fails at processing.`, { transactionId: c.transactionId, leg: c.leg, adds: c.adds, player: target.playerId, preClear: known });
        console.error(`cancel of claim ${c.transactionId} failed: ${msg} (it has no seat and fails at processing on its own)`);
      }
    }
    break;
  }
  case "stash": {
    if (!view.activeIds.has(target.playerId)) { console.error("not on our active roster"); process.exit(2); }
    if (!irEligible(target.injuryStatus, league.settings)) { console.error(`${target.injuryStatus ?? "healthy"} is not IR-eligible in this league`); process.exit(2); }
    if (stashLockedNames.has(target.name)) {
      console.error(`\n${stashLockWhy(target.name)}.`);
      if (!OVERRIDE) { console.error("refusing without --override \"<reason>\""); process.exit(2); }
      console.error(`override given: ${OVERRIDE}`);
    }
    if (view.reserve.length >= (league.settings.reserve_slots ?? 0)) {
      const stale = staleReserve(view, league.settings).map((e) => e.name);
      console.error(`IR is full (${view.reserve.map((e) => e.name).join(", ")})${stale.length ? `; ${stale.join(", ")} must come off` : ""}. To put him in for a man coming off IR, one write: activate "<name>" --stash "${target.name}"`);
      process.exit(2);
    }
    if (!WRITE) { console.log("\n(dry) would move him to IR. Add --write."); break; }
    const back = await updateReserve(gql, [...view.reserve.map((e) => e.playerId), target.playerId]);
    logEvent("coach", "manual-move", `Manual IR stash of ${target.name}.`, { stash: target.playerId, reserve: back });
    console.log(`stashed; IR now [${back.join(", ")}]`);
    break;
  }
  default:
    console.error(`unknown command ${cmd}`); process.exit(2);
}
