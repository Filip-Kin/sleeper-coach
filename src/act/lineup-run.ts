#!/usr/bin/env bun
// Compute and (optionally) set the optimal starting lineup for a week. This is
// the entry point the Thursday and Sunday lock timers invoke.
//
//   bun run src/act/lineup-run.ts               # dry run: compute + print, no write
//   bun run src/act/lineup-run.ts --live        # set the lineup and verify it by reading it back
//   bun run src/act/lineup-run.ts --week 3      # a specific week (default: the current NFL week)
//   bun run src/act/lineup-run.ts --live --refresh   # force-refresh caches first (inactive checks)
//
// Dry run touches only the read-only public API and writes nothing. --live sends
// the ordered starter ids with roster_update_starters over GraphQL and verifies
// the result by reading it back through the uncached GraphQL league_rosters
// (never the REST rosters API, which served a stale starters array for minutes
// on 2026-08-30). The kill switch (src/killswitch.ts) can freeze all writes
// with a single file on the volume.
//
// Lineups are pure upside and reversible until kickoff, so they automate first
// and without a shadow phase (per the in-season plan). The one expensive mistake
// - starting a player who is not playing - is prevented in the solver, which
// zeroes out anyone OUT/IR/on-bye/inactive before assigning a single slot.

import { config } from "../config.ts";
import { buildRosterView } from "../analysis/roster-view.ts";
import { sleeper } from "../sleeper/client.ts";
import { loadPlayers } from "../data/players.ts";
import { loadWeekProjections, byPlayerId } from "../analysis/week-projections.ts";
import { buildRosterWeek } from "../analysis/roster-week.ts";
import { startingSlots, availabilityOf } from "../analysis/lineup.ts";
import { assertWritesAllowed, freezeState, failureExitCode } from "../killswitch.ts";
import { tokenGql, updateStarters, currentStarters } from "../league/api.ts";
import { leagueRosters } from "../sleeper/graphql.ts";
import { staleReserve } from "../sleeper/rules.ts";
import { overlayRosterStatus, lockedPlayerIds, cachedTeamKickoffs, planLineup, liveQuestionable, loadReportedOut } from "./lineup-guard.ts";
import { logEvent } from "../log.ts";
import { sendAlert, sendAlertOnce } from "../alert.ts";

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}
function opt(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// #region pure
/** What to do with a plan that has holes. An unfillable slot (a bye week, a
 *  position with nobody healthy) used to refuse the WHOLE write and exit 1,
 *  so the nine fillable slots stayed wrong and the daemon alerted twice (once
 *  here, once for the non-zero exit). The hole is a fact about the roster,
 *  not a reason to leave the rest of the lineup unset: write the plan, say
 *  so once per week, exit 0. Pure, so the rule has a test. */
export function unfilledNotice(plan: { unfilled: string[]; changed: boolean }, season: string, week: number): { key: string; message: string } | null {
  if (!plan.unfilled.length) return null;
  return {
    key: `lineup-unfilled:${season}:${week}`,
    message: `Week ${week}: ${plan.unfilled.join(", ")} cannot be filled from the active roster. The rest of the lineup ${plan.changed ? "was written" : "is already set"}; fill the slot in Sleeper or add a player.`,
  };
}
// #endregion

// The write. GraphQL roster_update_starters (one request, ~60 ms), verified by
// an uncached league_rosters read-back. Verified live 2026-09-09: the mutation
// echoed the array and the read-back matched. The DOM fallback that used to sit
// behind this went with the browser; a failed write now alerts and exits
// non-zero, and the daemon's lineup guard retries on its own schedule.
async function writeStarters(ids: string[], leagueId: string, rosterId: number, week: number): Promise<void> {
  // Writes the roster array and the week's matchup leg; throws unless the
  // leg reads back as written (the leg is what scores, see api.ts).
  const back = await updateStarters(tokenGql(), ids, rosterId, leagueId, week);
  if (back.join(",") !== ids.join(",")) throw new Error(`read-back mismatch: site has ${back.join(",")}`);
}

async function main(): Promise<void> {
  const live = flag("live");
  const refresh = flag("refresh");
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

  const league = await sleeper.league(leagueId);
  const slots = startingSlots(league.roster_positions);

  // Membership only: which players are on our roster. This reads the rosters API
  // `players` array, which is safe - the stale-cache problem was specifically
  // the `starters` array, and the write is verified by a GraphQL read-back regardless.
  const rosters = await leagueRosters(leagueId);
  const mine = rosters.find((r) => r.roster_id === rosterId);
  if (!mine || !mine.players?.length) {
    throw new Error(`no roster ${rosterId} in league ${leagueId}, or it is empty`);
  }

  // --refresh used to force the 14 MB player dump for fresh injury statuses.
  // The rosters read above is GraphQL now and carries player_map, a live
  // injury_status per rostered player, so the dump is only names and
  // positions and the cached copy is fine. Projections are still refreshed.
  const [dump, weekProj] = await Promise.all([
    loadPlayers(),
    loadWeekProjections(season, week, league.scoring_settings, { forceRefresh: refresh }),
  ]);
  const players = overlayRosterStatus(dump, mine);
  const idx = byPlayerId(weekProj);
  // IR players are not startable, so they are not candidates. See lineup-guard.
  // Startable players come from the view's ACTIVE set; the solver applies its
  // own availability rules on top. IR is excluded structurally, not by a filter.
  const candidates = buildRosterWeek([...buildRosterView(mine).activeIds], players, idx, week);

  // Players whose game has already kicked off are PINNED where they are.
  // Without this the scheduled locks solve as though the whole roster were
  // still movable: a Thursday player who banked 20 points and picked up an
  // injury designation on Friday would be "benched" by the 11:00 Sunday lock,
  // either throwing his score away or having Sleeper reject the whole write and
  // leave the rest of the lineup unset. The 90-second guard has always pinned
  // them; the locks did not, which was the last asymmetry between the two
  // writers. planLineup also refuses to empty a slot the site has filled.
  const kickoffs = await cachedTeamKickoffs(week);
  const locked = lockedPlayerIds(candidates, kickoffs, Date.now());
  // Plan from the week's matchup leg, which is what the app shows and scores.
  const onSite = await currentStarters(tokenGql(), week, mine.starters ?? [], rosterId, leagueId);
  // Same plan the 90 s guard makes, late-game hedge included, or the two
  // writers would undo each other inside the hedge window.
  const now = Date.now();
  const plan = planLineup(onSite, candidates, slots, locked, undefined, { kickoffs, now, questionable: liveQuestionable(mine), reportedOut: await loadReportedOut(week, now), week });
  const byId = new Map(candidates.map((p) => [p.playerId, p]));
  const chosen = plan.ids.map((id) => byId.get(id) ?? null);
  const total = chosen.reduce((sum, p) => sum + (p?.points ?? 0), 0);
  const excluded = candidates
    .filter((p) => !plan.ids.includes(p.playerId))
    .map((p) => ({ player: p, reason: availabilityOf(p).reason }))
    .filter((e) => e.reason !== "");

  // Report, always.
  const froze = freezeState();
  console.log(`\nLineup for ${season} week ${week} — league ${leagueId}${leagueId === config.leagueId ? "" : " (override)"}`);
  console.log(`  mode: ${live ? "LIVE (will write)" : "dry run (no write)"}${froze.frozen ? `  [FROZEN: ${froze.reason}]` : ""}`);
  console.log(`  slots: ${slots.join(", ")}`);
  console.log("  starters:");
  chosen.forEach((p, i) => {
    const pin = p && locked.has(p.playerId) ? "  (locked, game started)" : "";
    console.log(`    ${slots[i]?.padEnd(5)} ${(p?.name ?? "(EMPTY)").padEnd(22)} ${p ? p.points.toFixed(1).padStart(6) : "     -"}${pin}`);
  });
  console.log(`  projected total: ${total.toFixed(1)}`);
  if (excluded.length) {
    console.log("  zeroed out (not playing):");
    for (const e of excluded) console.log(`    ${e.player.name}: ${e.reason}`);
  }
  if (plan.unfilled.length) {
    console.log(`  UNFILLED SLOTS: ${plan.unfilled.join(", ")} (not enough healthy bodies)`);
  }
  if (plan.hold) console.log(`  HELD: ${plan.hold}; nothing to write.`);
  else if (!plan.changed) console.log("  already set on the site; nothing to write.");

  logEvent("coach", "lineup-plan", `Week ${week} lineup, ${total.toFixed(1)} projected${live ? "" : " (dry run)"}`, {
    week, leagueId, total,
    starters: chosen.map((p, i) => ({ slot: slots[i] ?? "", name: p?.name ?? null, pts: p?.points ?? 0, locked: p ? locked.has(p.playerId) : false })),
    excluded: excluded.map((e) => ({ name: e.player.name, reason: e.reason })),
    unfilled: plan.unfilled,
    changed: plan.changed,
    hold: plan.hold ?? null,
  });

  if (!live) {
    console.log("\n(dry run — pass --live to set this lineup)");
    return;
  }

  // An unfillable slot is said once per week, and the rest of the plan is
  // still written below. See unfilledNotice.
  const hole = unfilledNotice(plan, season, week);
  if (hole) {
    logEvent("coach", "lineup-unfilled", hole.message, { week, leagueId, unfilled: plan.unfilled });
    await sendAlertOnce("Lineup has an unfillable slot", hole.message, { key: hole.key, withinMs: 7 * 24 * 3_600_000 });
  }

  // No numbers means no plan. Say so as a held lineup, not as a correct one.
  if (plan.hold) {
    console.log(`\nWeek ${week} lineup held: ${plan.hold}`);
    logEvent("coach", "lineup-held", `Week ${week} lineup not written: ${plan.hold}`, { week, leagueId, hold: plan.hold });
    return;
  }
  // Nothing to do beats a pointless mutation on a live roster.
  if (!plan.changed || !plan.swaps.length) {
    // No swaps with changed set is planLineup's same-men check missed: the
    // same belt the 90 s guard wears, since moving nobody is no write.
    console.log(`\nWeek ${week} lineup already correct; no write.`);
    logEvent("coach", "lineup-unchanged", `Week ${week} lineup already correct, no write.`, { week, leagueId });
    return;
  }

  // Sleeper refuses every lineup write while a man on IR no longer qualifies
  // (2026-10-14): held and said, not tried, failed and paged. The reserve
  // reconciler owns the move; its forced cut waits for his final report.
  const staleIr = staleReserve(buildRosterView(mine), league.settings);
  if (staleIr.length) {
    const who = staleIr.map((e) => `${e.name} (${e.injuryStatus ?? "healthy"})`).join(", ");
    console.log(`\nWeek ${week} lineup held: ${who} on injured reserve no longer qualifies; Sleeper refuses the write until he is moved.`);
    logEvent("coach", "lineup-held", `Week ${week} lineup not written: ${who} on injured reserve no longer qualifies, so Sleeper refuses the write until he is moved; the reserve reconciler owns that move.`, { week, leagueId, stale: staleIr.map((e) => e.playerId), ids: plan.ids, swaps: plan.swaps });
    return;
  }

  assertWritesAllowed(`set the week ${week} lineup`);
  const ids = plan.ids;
  try {
    await writeStarters(ids, leagueId, rosterId, week);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // A throw here means the write did not take as intended (or the read-back
    // disagreed). Change nothing further, log loudly, alert.
    logEvent("coach", "lineup-failed", `Week ${week} lineup write failed: ${msg}`, { week, leagueId, ids });
    await sendAlert("Lineup write failed", `Week ${week}, league ${leagueId}: ${msg}`);
    throw err;
  }
  const moved = plan.swaps.map((sw) => `${sw.slot}: ${sw.out} -> ${sw.in} (${sw.why})`).join("; ");
  console.log(`\nLINEUP SET and verified for week ${week} (league ${leagueId}).${moved ? ` Changes: ${moved}` : ""}`);
  logEvent("coach", "lineup-set", `Week ${week} lineup set and verified, ${total.toFixed(1)} projected.`, { week, leagueId, ids, swaps: plan.swaps });
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`lineup-run failed: ${err instanceof Error ? err.message : String(err)}`);
      // Before the write gate nothing changed on the site, and the scheduler
      // may run this again. After it, a plain failure.
      process.exit(failureExitCode());
    });
}
