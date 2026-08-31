#!/usr/bin/env bun
// Rank the outgoing trades worth sending, and print the reasoning. READ-ONLY:
// this fetches rosters and projections and prints; it never proposes a trade to
// Sleeper. It exists so Filip can ask "what should we offer, and why" on demand
// and see both sides of every suggestion.
//
//   bun run src/act/trade-propose.ts                       # real league, read-only
//   bun run src/act/trade-propose.ts --limit 15
//   bun run src/act/trade-propose.ts --league <id> --roster <id>
//
// Every proposal obeys Filip's rule that we gain at least as much as the rival
// (ourGain >= theirGain) and gives the rival a genuine reason to say yes
// (theirGain > 0). The engine will not ship a dedicated-slot starter (our QB1,
// top-2 RB, top-2 WR, only TE, K or DEF); it moves genuine surplus, which for our
// 4RB/7WR/1TE/2QB shape means the bench QB (Dak Prescott) and the seventh-ish
// receivers, and it credits thinning our crowded week-8 bye. See
// src/analysis/trade-fair.ts for the why behind each rail.

import { config } from "../config.ts";
import { loadTradeRosters } from "../analysis/trade-live.ts";
import { proposeTrades, byeLoad, DEFAULT_FAIRNESS } from "../analysis/trade-fair.ts";

function opt(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const leagueId = opt("league") ?? config.leagueId;
  // A league override MUST carry a roster override: our roster_id is 3 in the
  // real league and 1 in the staging clone, so --league alone would silently
  // read whichever team happens to hold id 3 in the target league. Same guard as
  // waiver-run.ts, and the same bug it was written to stop.
  const rosterOverride = opt("roster");
  if (opt("league") && !rosterOverride) {
    throw new Error(
      "--league requires --roster. Our roster_id differs per league (3 real, 1 staging), " +
        "so a league override without a roster override reads a different team. Re-run with --roster <id>.",
    );
  }
  const rosterId = rosterOverride ? Number(rosterOverride) : config.rosterId;
  if (!Number.isFinite(rosterId) || rosterId <= 0) throw new Error(`--roster must be a positive number, got ${rosterOverride}`);
  const limit = Number(opt("limit")) || 12;

  const { ourRoster, rivals } = await loadTradeRosters(leagueId, rosterId);
  const proposals = proposeTrades(ourRoster, rivals, DEFAULT_FAIRNESS, limit);

  // Show the crowded byes so the relief credit in the ranking is legible.
  const load = byeLoad(ourRoster);
  const crowded = [...load.entries()].filter(([, n]) => n >= DEFAULT_FAIRNESS.crowdedByeAt).sort((a, b) => a[0] - b[0]);

  console.log(`\nOutgoing trade proposals — league ${leagueId}${leagueId === config.leagueId ? "" : " (override)"}, our roster ${rosterId}`);
  console.log("  READ-ONLY: nothing is sent to Sleeper. Ranked best-for-us first, bye relief included.");
  console.log(`  our shape: ${shape(ourRoster)}`);
  if (crowded.length) console.log(`  crowded byes (>=${DEFAULT_FAIRNESS.crowdedByeAt}): ${crowded.map(([w, n]) => `week ${w} (${n})`).join(", ")}`);
  console.log(`  rule: accept/offer only if ourGain >= theirGain, and theirGain > 0.\n`);

  if (!proposals.length) {
    console.log("  No proposal clears the equal-value rule against any rival right now.");
    console.log("  That is the rule working, not a failure: every rival-favourable shape we could");
    console.log("  send would hand them more than it gains us. Re-run as rosters change.\n");
    return;
  }

  proposals.forEach((p, i) => {
    const give = p.offer.give.map((g) => `${g.name} (${g.position}${typeof g.bye === "number" ? `, bye ${g.bye}` : ""})`).join(" + ");
    const get = p.offer.receive.map((r) => `${r.name} (${r.position}${typeof r.bye === "number" ? `, bye ${r.bye}` : ""})`).join(" + ");
    const byeNote = p.byeRelief > 0 ? `takes ${p.byeRelief} off a crowded bye` : p.byeRelief < 0 ? `adds ${-p.byeRelief} to a crowded bye` : "no bye effect";
    console.log(`  ${i + 1}. To ${p.teamName}: send ${give}  ->  get ${get}`);
    console.log(`       our lineup +${p.ourGain}   their lineup +${p.theirGain}   edge ${p.edge}   bye: ${byeNote}   [score ${p.score}]`);
    console.log(`       why: ${p.why}`);
  });
  console.log("");
}

function shape(roster: { position: string }[]): string {
  const c = new Map<string, number>();
  for (const p of roster) c.set(p.position, (c.get(p.position) ?? 0) + 1);
  return ["QB", "RB", "WR", "TE", "K", "DEF"].map((pos) => `${c.get(pos) ?? 0} ${pos}`).join(", ");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`trade-propose failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
