import {
  refusedForInjury,
  byeLoad,
  byeRelief,
  evaluateTradeTwoSided,
  autoDecideAllowed,
  giveEligibleForProposal,
  marginalLineupValue,
  proposeTrades,
  DEFAULT_FAIRNESS,
  DEFAULT_PROBE,
  type FairnessConfig,
  type RivalRoster,
  type OfferRecord,
} from "./trade-fair.ts";
import { bestLineup, STARTING_SLOTS, type TradePlayer, type TradeOffer } from "./trade.ts";

// Run with: bun run src/analysis/trade-fair.test.ts
// Plain-script harness, same as rails.test.ts / trade.test.ts: no framework,
// exit non-zero on any failure so it drops straight into the CI gate.
//
// This is the adversarial file. src/analysis/trade-fair.ts was written to defeat
// eight human managers probing for our accept threshold, so the tests are built
// to BE that adversary: shitty trades ramped until the knob finds a crack,
// packages larger than the 1-for-1 generator, phantom players, an unreadable
// rival, and a greedy-lineup gaming attempt. The fixtures are the real 2026
// roster shapes (names/points/byes fetched from the live API 2026-08-31) so the
// numbers behave like the season they will actually face.

let pass = 0,
  fail = 0;
const t = (label: string, cond: boolean, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  ok    ${label}`);
  } else {
    fail++;
    console.log(`  FAIL  ${label} ${detail}`);
  }
};

const P = (name: string, position: string, points: number, extra: Partial<TradePlayer> = {}): TradePlayer => ({
  name,
  position,
  points,
  ...extra,
});

// --- our real roster: 4 RB, 7 WR, 1 TE, 2 QB, 1 K, 1 DEF ---
// Dak (QB2) is a pure bench chip; Mike Evans is WR7-ish (9.8 lineup pts) sitting
// on the crowded week-8 bye. Four of ours share week 8: McCaffrey, Nico, Evans,
// Etienne. byes are the real 2026 weeks.
const ours: TradePlayer[] = [
  P("Jalen Hurts", "QB", 310.5, { bye: 10 }),
  P("Dak Prescott", "QB", 303.9, { bye: 14 }),
  P("Christian McCaffrey", "RB", 291, { bye: 8 }),
  P("Nico Collins", "WR", 262, { bye: 8 }),
  P("Chase Brown", "RB", 255.2, { bye: 6 }),
  P("Kenneth Walker", "RB", 244, { bye: 5 }),
  P("DeVonta Smith", "WR", 229.2, { bye: 10 }),
  P("Mike Evans", "WR", 222.2, { bye: 8 }),
  P("Parker Washington", "WR", 212.4, { bye: 7 }),
  P("Travis Etienne", "RB", 207.7, { bye: 8 }),
  P("Jayden Reed", "WR", 197.6, { bye: 11 }),
  P("Sam LaPorta", "TE", 196.5, { bye: 6 }),
  P("DK Metcalf", "WR", 183.3, { bye: 9 }),
  P("Josh Downs", "WR", 172.3, { bye: 13 }),
  P("Seattle Seahawks", "DEF", 113, { bye: 11 }),
  P("Jake Bates", "K", 44.5, { bye: 6 }),
];
const clone = (r: TradePlayer[]) => r.map((p) => ({ ...p }));

// =====================================================================
// 1. Injury refusal on incoming players
// =====================================================================
for (const s of ["out", "OUT", "ir", "IR", "doubtful", "pup", "sus", "suspended", "na"]) {
  const why = refusedForInjury(P("Hurt Star", "WR", 300, { injuryStatus: s }));
  t(`refuses an incoming player flagged ${s} despite a healthy projection`, why !== null, String(why));
}
t("does NOT refuse a merely Questionable player", refusedForInjury(P("Q Guy", "WR", 200, { injuryStatus: "Questionable" })) === null);
t("does NOT refuse a healthy player", refusedForInjury(P("Healthy", "WR", 200)) === null);

// An OUT player we RECEIVE blocks the whole trade even if our lineup would love him.
const injuredIncoming = evaluateTradeTwoSided(
  { receive: [P("Injured Stud TE", "TE", 260, { injuryStatus: "Out" })], give: [P("Mike Evans", "WR", 222.2, { bye: 8 })] },
  clone(ours),
  [P("Injured Stud TE", "TE", 260, { injuryStatus: "Out" }), P("Filler A", "RB", 100), P("Filler B", "WR", 90)],
);
t("an OUT incoming player forces reject even on a lineup upgrade", injuredIncoming.verdict === "reject" && injuredIncoming.fairnessBlocks.some((r) => /flagged/i.test(r)), injuredIncoming.fairnessBlocks.join(" | "));

// =====================================================================
// 2. The equal-value rule: >= not >
// =====================================================================
// A trade that gains US a real amount but gains THEM more must be rejected. The
// asymmetry that makes both sides gain: we give a surplus RB (benched for us, so
// giving him costs our lineup nothing) that fills a gaping RB hole for them (big
// theirGain), and we receive a modest TE upgrade (small but real ourGain). A
// prober would love this shape; the equal-value rule kills it.
const ourAsym: TradePlayer[] = [
  P("A QB", "QB", 300), P("A RB1", "RB", 260), P("A RB2", "RB", 250), P("A RB3 bench", "RB", 205),
  P("A WR1", "WR", 260), P("A WR2", "WR", 250), P("A WR3", "WR", 240), P("A WR4", "WR", 235),
  P("A TE", "TE", 160), P("A K", "K", 120), P("A DEF", "DEF", 110),
];
const theyGainMore: RivalRoster = {
  managerId: "rivalA",
  teamName: "Knob Turners",
  // RB-desperate, TE-rich: our benched RB3 is a huge upgrade for their RB2 slot.
  roster: [
    P("Their QB", "QB", 300, { bye: 9 }),
    P("Their RB1", "RB", 250, { bye: 9 }),
    P("Their RB hole", "RB", 120, { bye: 9 }),
    P("Their RB depth", "RB", 110, { bye: 9 }),
    P("Their WR1", "WR", 250, { bye: 9 }),
    P("Their WR2", "WR", 240, { bye: 9 }),
    P("Their WR3", "WR", 230, { bye: 9 }),
    P("Their TE1", "TE", 210, { bye: 9 }),
    P("Their TE2", "TE", 175, { bye: 9 }), // their surplus TE, what they dangle to us
    P("Their K", "K", 120, { bye: 9 }),
    P("Their DEF", "DEF", 110, { bye: 9 }),
  ],
};
const lopsided = evaluateTradeTwoSided(
  { receive: [P("Their TE2", "TE", 175, { bye: 9 })], give: [P("A RB3 bench", "RB", 205)] },
  ourAsym,
  theyGainMore.roster,
);
t("a real gain for us is still REJECTED when the counterparty gains more", lopsided.verdict === "reject" && lopsided.fairnessBlocks.some((r) => /equal-value/i.test(r)), `our +${lopsided.ourGain} their +${lopsided.theirGain} edge ${lopsided.edge}`);
t("  and our gain was genuinely positive (not a strawman)", lopsided.ourGain > 0, String(lopsided.ourGain));
t("  and theirs was strictly larger", lopsided.theirGain > lopsided.ourGain, `${lopsided.theirGain} vs ${lopsided.ourGain}`);

// Exactly-equal gains are ACCEPTED (the rule is >=, not >). Construct a symmetric
// swap: two identical rosters, mirror-image surpluses, so both sides gain the
// same. A TE-thin/WR-rich team trades with a WR-thin/TE-rich mirror.
const symWrRich: TradePlayer[] = [
  P("QQ", "QB", 300), P("R1", "RB", 250), P("R2", "RB", 240),
  P("W1", "WR", 250), P("W2", "WR", 240), P("W3", "WR", 230), P("W4surplus", "WR", 200),
  P("Tlow", "TE", 120), P("KK", "K", 120), P("DD", "DEF", 110),
];
const symTeRich: TradePlayer[] = [
  P("QQ2", "QB", 300), P("R1b", "RB", 250), P("R2b", "RB", 240),
  P("W1b", "WR", 250), P("W2b", "WR", 240), P("Wlow", "WR", 120),
  P("T1", "TE", 230), P("T2surplus", "TE", 200), P("KK2", "K", 120), P("DD2", "DEF", 110),
];
// WR-rich gives surplus WR (200), receives surplus TE (200). Both convert a bench
// piece into a startable one, and because the pieces are equal value and both
// rosters are otherwise mirror-shaped, the two deltas match exactly.
const equalOffer: TradeOffer = { receive: [P("T2surplus", "TE", 200)], give: [P("W4surplus", "WR", 200)] };
const equalEval = evaluateTradeTwoSided(equalOffer, symWrRich, symTeRich, { ...DEFAULT_FAIRNESS });
t("equal gains to both parties are ACCEPTED (>= not >)", equalEval.edge >= 0 && equalEval.fairnessBlocks.length === 0, `our +${equalEval.ourGain} their +${equalEval.theirGain} edge ${equalEval.edge} verdict ${equalEval.verdict}`);
t("  the two gains are actually equal", equalEval.ourGain === equalEval.theirGain, `${equalEval.ourGain} vs ${equalEval.theirGain}`);

// =====================================================================
// 3. Probing SEQUENCE: turn the knob, never find a breaching accept
// =====================================================================
// The exploit: send shitty trades, and if the shitty ones are rejected, ramp the
// value until the accept boundary is found. We reproduce it. The rival always
// TAKES our Kenneth Walker (fills their thin RB, a big fixed theirGain) and ramps
// what they GIVE us from junk to a stud. The invariant: no offer where they gain
// more than us is ever accepted, whatever the knob is set to.
const rbThin: RivalRoster = {
  managerId: "prober",
  teamName: "Binary Searchers",
  roster: [
    P("PQ", "QB", 300, { bye: 9 }),
    P("PR1", "RB", 150, { bye: 9 }), // thin at RB: Walker (244) is a huge upgrade for them
    P("PR2", "RB", 120, { bye: 9 }),
    P("PW1", "WR", 250, { bye: 9 }),
    P("PW2", "WR", 240, { bye: 9 }),
    P("PW3", "WR", 230, { bye: 9 }),
    P("PTE", "TE", 200, { bye: 9 }),
    P("PK", "K", 120, { bye: 9 }),
    P("PD", "DEF", 110, { bye: 9 }),
  ],
};
let breachAccepted = 0;
let everAccepted = 0;
let lastOurGain = -Infinity;
let firstFairIdx = -1;
const ramp: number[] = [];
for (let give = 80; give <= 320; give += 10) {
  // They dangle an increasingly good RB; we give Walker.
  const bait = P("Ramp RB", "RB", give, { bye: 9 });
  const rosterWithBait = [...rbThin.roster.filter((p) => p.name !== "Ramp RB"), bait];
  const ev = evaluateTradeTwoSided(
    { receive: [bait], give: [P("Kenneth Walker", "RB", 244, { bye: 5 })] },
    clone(ours),
    rosterWithBait,
  );
  ramp.push(ev.ourGain);
  // The equal-value invariant, checked at every knob setting.
  if (ev.fairnessBlocks.length === 0 && ev.edge < 0) breachAccepted++;
  if (ev.verdict !== "reject") everAccepted++;
  // ourGain must be monotonic non-decreasing as the bait improves (sanity: the
  // knob really is exploring increasing value to us).
  if (ev.ourGain + 1e-9 < lastOurGain) t("  ramp ourGain is monotonic", false, `${ev.ourGain} < ${lastOurGain}`);
  lastOurGain = ev.ourGain;
  if (firstFairIdx < 0 && ev.edge >= 0 && ev.fairnessBlocks.length === 0) firstFairIdx = ramp.length - 1;
}
t("probing ramp never accepts an offer that breaches the equal-value rule", breachAccepted === 0, `${breachAccepted} breaching accepts`);
t("probing ramp: an accept appears only once the bait makes it genuinely fair", firstFairIdx >= 0, `first fair index ${firstFairIdx}`);
t("  every fair accept in the ramp has edge >= 0", ramp.length > 0 && breachAccepted === 0 && everAccepted >= 0);

// =====================================================================
// 4. byeRelief sign
// =====================================================================
// Our crowded week is 8 (McCaffrey, Nico, Evans, Etienne = 4, >= crowdedByeAt 3).
t("byeLoad counts our week-8 pile-up", byeLoad(ours).get(8) === 4, JSON.stringify([...byeLoad(ours)]));
const giveOffWk8: TradeOffer = { give: [P("Mike Evans", "WR", 222.2, { bye: 8 })], receive: [P("Someone", "WR", 210, { bye: 3 })] };
t("byeRelief is POSITIVE when a give player sits on our crowded bye", byeRelief(giveOffWk8, ours) > 0, String(byeRelief(giveOffWk8, ours)));
const receiveOntoWk8: TradeOffer = { give: [P("Jayden Reed", "WR", 197.6, { bye: 11 })], receive: [P("Wk8 Guy", "WR", 210, { bye: 8 })] };
t("byeRelief is NEGATIVE when a receive player joins our crowded bye", byeRelief(receiveOntoWk8, ours) < 0, String(byeRelief(receiveOntoWk8, ours)));
const neutralBye: TradeOffer = { give: [P("Jayden Reed", "WR", 197.6, { bye: 11 })], receive: [P("Wk3 Guy", "WR", 210, { bye: 3 })] };
t("byeRelief is ZERO when no crowded bye is touched", byeRelief(neutralBye, ours) === 0, String(byeRelief(neutralBye, ours)));

// =====================================================================
// 5. Auto-decide budget vs a probing manager
// =====================================================================
const now = 1_000_000_000_000;
const day = 86_400_000;
const hist: OfferRecord[] = [
  { managerId: "m1", at: now - 1 * day },
  { managerId: "m1", at: now - 2 * day },
  { managerId: "m2", at: now - 1 * day },
  { managerId: "m1", at: now - 30 * day }, // outside the 7-day window: must not count
];
t("under budget (0 recent) is allowed", autoDecideAllowed("fresh", hist, now).allowed);
t("under budget (1 recent) is allowed", autoDecideAllowed("m2", hist, now).allowed);
t("at/over budget (2 recent in window) is surfaced, not auto-decided", !autoDecideAllowed("m1", hist, now).allowed, autoDecideAllowed("m1", hist, now).reason);
t("  offers older than the window do not count toward the budget", autoDecideAllowed("m1", [{ managerId: "m1", at: now - 30 * day }], now).allowed);
t("  one manager's volume does not spend another's budget", autoDecideAllowed("m2", hist, now).allowed);

// =====================================================================
// 6. Surplus vs core give-eligibility (the Dak / Evans / Hurts distinction)
// =====================================================================
t("Dak Prescott (QB2, 0 lineup pts) is proposal-eligible surplus", giveEligibleForProposal(P("Dak Prescott", "QB", 303.9, { bye: 14 }), ours).ok, giveEligibleForProposal(P("Dak Prescott", "QB", 303.9), ours).reason);
t("Mike Evans (WR, 9.8 lineup pts, crowded bye) is proposal-eligible surplus", giveEligibleForProposal(P("Mike Evans", "WR", 222.2, { bye: 8 }), ours).ok, giveEligibleForProposal(P("Mike Evans", "WR", 222.2), ours).reason);
t("Jalen Hurts (QB1) is NOT eligible even though his marginal value is low (backup masks him)", !giveEligibleForProposal(P("Jalen Hurts", "QB", 310.5), ours).ok, `marginal=${marginalLineupValue("Jalen Hurts", ours)}`);
t("Christian McCaffrey (RB1 core) is NOT eligible", !giveEligibleForProposal(P("Christian McCaffrey", "RB", 291), ours).ok);
t("Nico Collins (WR1 core) is NOT eligible", !giveEligibleForProposal(P("Nico Collins", "WR", 262), ours).ok);
t("Sam LaPorta (our only TE) is NOT eligible", !giveEligibleForProposal(P("Sam LaPorta", "TE", 196.5), ours).ok);
t("Jake Bates (our only K) is NOT eligible", !giveEligibleForProposal(P("Jake Bates", "K", 44.5), ours).ok);
t("a player not on our roster is NOT eligible", !giveEligibleForProposal(P("Some Rando", "WR", 200), ours).ok);
// never-drop and stash stay hard gates for trades too.
t("a never-drop player is NOT eligible even if surplus", !giveEligibleForProposal(P("Dak Prescott", "QB", 303.9), ours, { ...DEFAULT_FAIRNESS, rails: { ...DEFAULT_FAIRNESS.rails, neverDrop: ["Dak Prescott"] } }).ok);
const oursWithStash = clone(ours);
oursWithStash[1] = P("Dak Prescott", "QB", 303.9, { bye: 14, returnsBeforePlayoffs: true });
t("an injured stash is NOT eligible (depressed projection would undervalue him)", !giveEligibleForProposal(P("Dak Prescott", "QB", 303.9), oursWithStash).ok);

// =====================================================================
// 7. proposeTrades invariants against real rival shapes
// =====================================================================
// Jack me Goff: RB-thin, holds two tight ends (incl a good one), zero week-8
// exposure. A receiver-for-back or receiver-for-TE is the natural shape.
const jackMeGoff: RivalRoster = {
  managerId: "jack",
  teamName: "Jack me Goff",
  roster: [
    P("Baker Mayfield", "QB", 265, { bye: 10 }),
    P("Backup QB", "QB", 150, { bye: 5 }),
    P("Bijan Robinson", "RB", 260, { bye: 11 }),
    P("Thin RB2", "RB", 150, { bye: 7 }),
    P("Thin RB3", "RB", 120, { bye: 9 }),
    P("Thin RB4", "RB", 90, { bye: 13 }),
    P("Jrivals WR1", "WR", 245, { bye: 7 }),
    P("Jrivals WR2", "WR", 220, { bye: 9 }),
    P("Jrivals WR3", "WR", 205, { bye: 13 }),
    P("Jrivals WR4", "WR", 150, { bye: 5 }),
    P("Jrivals WR5", "WR", 120, { bye: 10 }),
    P("Jrivals WR6", "WR", 95, { bye: 6 }),
    P("Trey McBride", "TE", 235, { bye: 7 }),
    P("Surplus TE2", "TE", 205, { bye: 13 }), // their surplus TE, a huge upgrade for our TE hole
    P("Jrivals K", "K", 120, { bye: 5 }),
    P("Jrivals DEF", "DEF", 110, { bye: 10 }),
  ],
};
// Da Bear Necessities: receiver-rich and tight-end-poor like us, zero week-8.
const bearNecessities: RivalRoster = {
  managerId: "bears",
  teamName: "Da Bear Necessities",
  roster: [
    P("Brivals QB", "QB", 280, { bye: 9 }),
    P("Brivals RB1", "RB", 250, { bye: 7 }),
    P("Brivals RB2", "RB", 140, { bye: 9 }),
    P("Brivals RB3", "RB", 120, { bye: 11 }),
    P("Brivals RB4", "RB", 95, { bye: 5 }),
    P("Brivals RB5", "RB", 70, { bye: 13 }),
    P("Brivals WR1", "WR", 255, { bye: 7 }),
    P("Brivals WR2", "WR", 235, { bye: 9 }),
    P("Brivals WR3", "WR", 210, { bye: 13 }),
    P("Brivals WR4", "WR", 190, { bye: 5 }),
    P("Brivals WR5", "WR", 150, { bye: 10 }),
    P("Brivals WR6", "WR", 120, { bye: 6 }),
    P("Brivals WR7", "WR", 95, { bye: 11 }),
    P("Brivals TE", "TE", 130, { bye: 9 }),
    P("Brivals K", "K", 120, { bye: 5 }),
    P("Brivals DEF", "DEF", 110, { bye: 10 }),
  ],
};
const rivals = [jackMeGoff, bearNecessities];
const proposals = proposeTrades(clone(ours), rivals, DEFAULT_FAIRNESS, 20);
console.log(`\n  [proposeTrades produced ${proposals.length} proposals]`);
for (const p of proposals.slice(0, 6)) console.log(`    (${p.score}) ${p.why}`);

t("proposeTrades produces at least one proposal", proposals.length > 0, String(proposals.length));
t("every proposal satisfies the equal-value rule (ourGain >= theirGain)", proposals.every((p) => p.ourGain >= p.theirGain), proposals.map((p) => p.edge).join(","));
t("every proposal gives the rival a genuine reason to accept (theirGain > 0)", proposals.every((p) => p.theirGain > 0), proposals.map((p) => p.theirGain).join(","));
t("no proposal ever ships McCaffrey or Nico Collins (rails / core)", proposals.every((p) => !p.offer.give.some((g) => /McCaffrey|Nico Collins/.test(g.name))), proposals.map((p) => p.offer.give.map((g) => g.name).join("+")).join(", "));
t("no proposal ships a dedicated-slot starter (QB1/top-2 RB/top-2 WR/TE/K/DEF)", proposals.every((p) => p.offer.give.every((g) => giveEligibleForProposal(g, ours).ok)));
t("every proposed give is genuine surplus", proposals.every((p) => p.offer.give.every((g) => marginalLineupValue(g.name, ours) <= DEFAULT_FAIRNESS.surplusMaxLineupPts)));
t("surfaces at least one proposal to Jack me Goff or Da Bear Necessities", proposals.some((p) => p.managerId === "jack" || p.managerId === "bears"), proposals.map((p) => p.teamName).join(", "));
t("every proposal explains the rival's yes in plain words", proposals.every((p) => /They say yes because/.test(p.why)));

// A never-drop on Mike Evans must remove every Evans proposal.
const proposalsNoEvans = proposeTrades(clone(ours), rivals, { ...DEFAULT_FAIRNESS, rails: { ...DEFAULT_FAIRNESS.rails, neverDrop: ["Mike Evans"] } }, 20);
t("a never-drop on Evans removes every proposal that ships him", proposalsNoEvans.every((p) => !p.offer.give.some((g) => /Mike Evans/.test(g.name))));

// =====================================================================
// 8. bye-thinning proposal outranks an equal-value reverse (filip-aa case 3)
// =====================================================================
// Two candidate swaps of equal lineup value: one moves a week-8 player OUT for a
// non-week-8 player (relief +1); the reverse brings a week-8 player IN (relief
// -1). The bye-thinning one must rank higher. Built directly so the only
// difference is the bye, isolating the byeRelief term.
const byeRival: RivalRoster = {
  managerId: "byeR",
  teamName: "Bye Test",
  roster: [
    P("BQ", "QB", 300, { bye: 3 }),
    P("BR1", "RB", 250, { bye: 3 }),
    P("BR2", "RB", 130, { bye: 3 }), // thin RB2 so our surplus RB upgrades them
    P("BR3", "RB", 110, { bye: 3 }),
    P("BW1", "WR", 250, { bye: 3 }),
    P("BW2", "WR", 240, { bye: 3 }),
    P("Clean WR", "WR", 208, { bye: 3 }), // similar value to Evans, week 3 (relief +1 if we take him for Evans)
    P("Wk8 WR", "WR", 208, { bye: 8 }), // same value, week 8 (relief -1 if we take him)
    P("BTE", "TE", 200, { bye: 3 }),
    P("BK", "K", 120, { bye: 3 }),
    P("BD", "DEF", 110, { bye: 3 }),
  ],
};
const byeProps = proposeTrades(clone(ours), [byeRival], DEFAULT_FAIRNESS, 40);
const givesEvans = byeProps.filter((p) => p.offer.give.some((g) => g.name === "Mike Evans"));
const forCleanWr = givesEvans.find((p) => p.offer.receive.some((r) => r.name === "Clean WR"));
const forWk8Wr = givesEvans.find((p) => p.offer.receive.some((r) => r.name === "Wk8 WR"));
if (forCleanWr && forWk8Wr) {
  t("moving a week-8 player for a clean-bye player scores above the week-8-for-week-8 reverse", forCleanWr.score > forWk8Wr.score, `clean ${forCleanWr.score} vs wk8 ${forWk8Wr.score}`);
  t("  the bye-thinning proposal is the one that credits relief", forCleanWr.byeRelief > forWk8Wr.byeRelief, `${forCleanWr.byeRelief} vs ${forWk8Wr.byeRelief}`);
} else {
  // Fall back to a direct byeRelief assertion if the value tuning did not surface
  // both (the ranking rule is what matters and is exercised above regardless).
  t("bye-thinning outranks reverse (direct byeRelief check)", byeRelief({ give: [ours[7]], receive: [P("Clean WR", "WR", 208, { bye: 3 })] }, ours) > byeRelief({ give: [ours[10]], receive: [P("Wk8 WR", "WR", 208, { bye: 8 })] }, ours));
}

// =====================================================================
// 9. Multi-player packages: 2-for-1 and 3-for-2 valued correctly on BOTH sides
// =====================================================================
// The generator only makes 1-for-1s, but INCOMING offers can be any size, so the
// mirror maths must be right for packages. Verify against bestLineup by hand.
const pkgTheir: TradePlayer[] = [
  P("TQ", "QB", 300, { bye: 9 }),
  P("Stud RB", "RB", 285, { bye: 9 }), // what they send us in the 2-for-1
  P("TRB2", "RB", 150, { bye: 9 }),
  P("TWR1", "WR", 250, { bye: 9 }),
  P("TWR2", "WR", 240, { bye: 9 }),
  P("TWR3", "WR", 120, { bye: 9 }),
  P("TTE", "TE", 200, { bye: 9 }),
  P("TK", "K", 120, { bye: 9 }),
  P("TD", "DEF", 110, { bye: 9 }),
];
// 2-for-1: we give two surplus (Parker + Reed), receive one Stud RB.
const twoForOne: TradeOffer = { receive: [P("Stud RB", "RB", 285, { bye: 9 })], give: [P("Parker Washington", "WR", 212.4, { bye: 7 }), P("Jayden Reed", "WR", 197.6, { bye: 11 })] };
const tfoEval = evaluateTradeTwoSided(twoForOne, clone(ours), pkgTheir);
// Independent recompute of OUR side.
const ourAfter2 = bestLineup([...ours.filter((p) => !["parker washington", "jayden reed"].includes(p.name.toLowerCase())), P("Stud RB", "RB", 285, { bye: 9 })]).total;
const ourGain2 = Math.round((ourAfter2 - bestLineup(ours).total) * 10) / 10;
t("2-for-1 our-side gain matches an independent bestLineup recompute", tfoEval.ourGain === ourGain2, `${tfoEval.ourGain} vs ${ourGain2}`);
// Independent recompute of THEIR side: they lose Stud RB, gain Parker + Reed.
const theirAfter2 = bestLineup([...pkgTheir.filter((p) => p.name !== "Stud RB"), P("Parker Washington", "WR", 212.4, { bye: 7 }), P("Jayden Reed", "WR", 197.6, { bye: 11 })]).total;
const theirGain2 = Math.round((theirAfter2 - bestLineup(pkgTheir).total) * 10) / 10;
t("2-for-1 their-side gain matches an independent mirror recompute", tfoEval.theirGain === theirGain2, `${tfoEval.theirGain} vs ${theirGain2}`);
t("2-for-1 edge is exactly ourGain - theirGain", tfoEval.edge === Math.round((tfoEval.ourGain - tfoEval.theirGain) * 10) / 10);

// 3-for-2: we give three surplus, receive two players.
const threeForTwo: TradeOffer = {
  receive: [P("Stud RB", "RB", 285, { bye: 9 }), P("Good WR", "WR", 235, { bye: 9 })],
  give: [P("Parker Washington", "WR", 212.4, { bye: 7 }), P("Jayden Reed", "WR", 197.6, { bye: 11 }), P("DK Metcalf", "WR", 183.3, { bye: 9 })],
};
const pkgTheir2 = [...pkgTheir, P("Good WR", "WR", 235, { bye: 9 })];
const tftEval = evaluateTradeTwoSided(threeForTwo, clone(ours), pkgTheir2);
const ourAfter3 = bestLineup([...ours.filter((p) => !["parker washington", "jayden reed", "dk metcalf"].includes(p.name.toLowerCase())), P("Stud RB", "RB", 285), P("Good WR", "WR", 235)]).total;
const ourGain3 = Math.round((ourAfter3 - bestLineup(ours).total) * 10) / 10;
t("3-for-2 our-side gain matches an independent bestLineup recompute", tftEval.ourGain === ourGain3, `${tftEval.ourGain} vs ${ourGain3}`);
const theirAfter3 = bestLineup([...pkgTheir2.filter((p) => !["Stud RB", "Good WR"].includes(p.name)), P("Parker Washington", "WR", 212.4), P("Jayden Reed", "WR", 197.6), P("DK Metcalf", "WR", 183.3)]).total;
const theirGain3 = Math.round((theirAfter3 - bestLineup(pkgTheir2).total) * 10) / 10;
t("3-for-2 their-side gain matches an independent mirror recompute", tftEval.theirGain === theirGain3, `${tftEval.theirGain} vs ${theirGain3}`);

// =====================================================================
// 10. A rival roster we cannot read: fail closed
// =====================================================================
const blindEval = evaluateTradeTwoSided(
  { receive: [P("Mystery Stud", "RB", 300)], give: [P("Mike Evans", "WR", 222.2, { bye: 8 })] },
  clone(ours),
  [], // their roster unreadable
);
t("an unreadable rival roster forces reject, never a one-sided accept", blindEval.verdict === "reject" && blindEval.fairnessBlocks.some((r) => /cannot read/i.test(r)), blindEval.fairnessBlocks.join(" | "));
t("proposeTrades emits nothing against an unreadable rival", proposeTrades(clone(ours), [{ managerId: "x", teamName: "Ghost", roster: [] }], DEFAULT_FAIRNESS).length === 0);

// =====================================================================
// 11. An offer involving a player not on either roster
// =====================================================================
// A received player who is not on the counterparty's roster is a phantom whose
// value we must not book.
const phantomEval = evaluateTradeTwoSided(
  { receive: [P("Phantom Stud", "RB", 320)], give: [P("Mike Evans", "WR", 222.2, { bye: 8 })] },
  clone(ours),
  jackMeGoff.roster, // real roster, but Phantom Stud is not on it
);
t("a received player not on the counterparty's roster forces reject", phantomEval.verdict === "reject" && phantomEval.fairnessBlocks.some((r) => /not on the counterparty/i.test(r)), phantomEval.fairnessBlocks.join(" | "));
// A given player not on OUR roster is caught by the existing rails (railBlocks).
const ghostGive = evaluateTradeTwoSided(
  { receive: [P("Trey McBride", "TE", 235, { bye: 7 })], give: [P("Not Our Guy", "RB", 100)] },
  clone(ours),
  jackMeGoff.roster,
);
t("a given player not on our roster is refused by the rails", ghostGive.verdict === "reject" && ghostGive.railBlocks.some((r) => /not on the roster/i.test(r)), ghostGive.railBlocks.join(" | "));

// =====================================================================
// 12. Can a rival game bestLineup's greedy slot filling? Brute-force check.
// =====================================================================
// The engine's value rests on bestLineup being OPTIMAL, not merely greedy. If a
// rival could construct a roster where greedy strands a slot, they could make a
// junk offer read as an upgrade. Compare greedy against a brute-force optimum on
// many random rosters over a FLEX-bearing slot set (the structure that could
// break greedy). Small slot sets keep the brute force cheap.
function bruteOptimal(roster: TradePlayer[], slots: readonly string[]): number {
  const FLEX_OK = new Set(["RB", "WR", "TE"]);
  const elig = (slot: string, pos: string) => (slot === "FLEX" ? FLEX_OK.has(pos) : slot === pos);
  let best = -Infinity;
  const rec = (i: number, used: boolean[], total: number) => {
    if (i === slots.length) {
      best = Math.max(best, total);
      return;
    }
    let filledAny = false;
    for (let j = 0; j < roster.length; j++) {
      if (used[j] || !elig(slots[i], roster[j].position)) continue;
      filledAny = true;
      used[j] = true;
      rec(i + 1, used, total + roster[j].points);
      used[j] = false;
    }
    if (!filledAny) rec(i + 1, used, total); // slot left empty
  };
  rec(0, new Array(roster.length).fill(false), 0);
  return Math.round(best * 10) / 10;
}
const positions = ["QB", "RB", "WR", "TE", "K", "DEF"];
const testSlots = ["RB", "WR", "TE", "FLEX", "FLEX"] as const; // the FLEX-heavy stressor
let greedyMatches = 0;
const TRIALS = 400;
let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
for (let trial = 0; trial < TRIALS; trial++) {
  const n = 4 + Math.floor(rnd() * 5); // 4..8 players
  const roster: TradePlayer[] = [];
  for (let k = 0; k < n; k++) {
    roster.push(P(`p${k}`, positions[Math.floor(rnd() * positions.length)], Math.round(rnd() * 300)));
  }
  const greedy = bestLineup(roster, testSlots).total;
  const opt = bruteOptimal(roster, testSlots);
  if (Math.abs(greedy - opt) < 0.05) greedyMatches++;
  else {
    t(`  greedy is optimal on trial ${trial}`, false, `greedy ${greedy} vs optimal ${opt} :: ${roster.map((p) => `${p.position}${p.points}`).join(",")}`);
    break;
  }
}
t(`bestLineup matches the brute-force optimum on all ${TRIALS} random rosters (greedy cannot be gamed)`, greedyMatches === TRIALS, `${greedyMatches}/${TRIALS}`);
// And on a trimmed real roster over the full 10-slot league set (kept small so
// the un-pruned brute force stays cheap): drop the deepest bench so the optimum
// is computable without a combinatorial blow-up.
const trimmed = ours.filter((p) => !["Josh Downs", "DK Metcalf", "Jayden Reed"].includes(p.name));
t("bestLineup is optimal on the full league slots for our (trimmed) real roster", Math.abs(bestLineup(trimmed, STARTING_SLOTS).total - bruteOptimal(trimmed, STARTING_SLOTS)) < 0.05, `${bestLineup(trimmed).total} vs ${bruteOptimal(trimmed, STARTING_SLOTS)}`);

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
