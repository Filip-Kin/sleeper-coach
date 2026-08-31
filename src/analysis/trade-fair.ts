// Two-sided trade valuation, and outgoing proposals a rival would plausibly take.
//
// WHY THIS EXISTS. src/analysis/trade.ts values an offer only from OUR side: it
// asks "does this improve our starting lineup by enough". Filip identified the
// exploit on 2026-08-30, and it is not a threshold-tuning problem:
//
//   "They will play dirty, they will try to give you shitty trades to see if
//    you'll take it. And if you don't take the really shitty ones, they'll just
//    turn the knob until they find what the minimum threshold is."
//
// He is right, and three properties made it cheap to exploit. Rejections are
// free and informative, so binary search finds the accept boundary in a handful
// of offers. evaluateTrade is deterministic, so there is no noise to average
// out. And most importantly it never asked how much the OTHER side gains, so a
// trade gaining us 26 points and gaining them 90 was accepted.
//
// The fix is structural rather than a bigger number, because a bigger number is
// just a boundary they binary-search to instead. Every rival roster is public
// (/league/<id>/rosters returns all eight with full player lists) and we have
// projections for everyone, so we can score BOTH sides. Filip's rule, verbatim:
// "Only accept trades that at minimum have equal value to both parties."
//
// That single rail kills the whole probing class, because a prober is by
// definition hunting for a trade that barely helps us while helping them a lot.
// Such a trade now fails regardless of where any threshold sits.
//
// THE INSIGHT THAT MAKES OUTGOING PROPOSALS POSSIBLE. Requiring our gain to be
// at least theirs does not mean nobody will ever accept. Positional surplus is
// ASYMMETRIC: we hold seven receivers and four running backs, so a manager thin
// at WR and deep at RB gains from the very trade we gain from, because each side
// converts a bench player into a starter. Both deltas are genuinely positive.
// That asymmetry, not generosity, is what makes a proposal acceptable.

import { bestLineup, evaluateTrade, STARTING_SLOTS, DEFAULT_TRADE_CONFIG, type TradeConfig, type TradeOffer, type TradePlayer, type TradeEvaluation, type TradeVerdict } from "./trade.ts";
import { canDrop } from "./rails.ts";

// Name matching MUST be identical to trade.ts and rails.ts, or the mirror side
// of a trade removes the wrong players. trade.ts keeps its `norm` private, so it
// is duplicated here verbatim rather than approximated with `.toLowerCase()`.
// The first cut of the mirror used bare toLowerCase(), which would have failed
// to match a received "A.J. Brown" against a roster "AJ Brown" and silently
// double-counted him on both sides.
function norm(n: string): string {
  return n.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
}

// #region live injury refusal
// Trade value rests on projections plus the hand-curated news dossier, which was
// last updated the night of the draft and which nobody will maintain weekly. By
// October a manager can offload a player whose projection has not caught up to
// his injury. So refuse anyone Sleeper currently flags as not playing,
// regardless of how good the projection still looks. Questionable is NOT here on
// purpose: Sleeper tagged 33 of the top 150 Questionable in late preseason, so
// treating it as disqualifying would refuse half the league.
const REFUSE_STATUSES = new Set(["out", "ir", "doubtful", "pup", "sus", "suspended", "na"]);

export function refusedForInjury(p: TradePlayer): string | null {
  const s = (p.injuryStatus ?? "").trim().toLowerCase();
  if (!s) return null;
  return REFUSE_STATUSES.has(s)
    ? `${p.name} is currently flagged ${p.injuryStatus} and would be acquired on a projection that has not caught up`
    : null;
}
// #endregion

// #region two-sided valuation
export interface FairnessConfig extends TradeConfig {
  // A bye week carrying this many of our players or more is "crowded" and worth
  // relieving. Four of our starters share week 8, which costs about 10.7 points
  // in that week, so a move that thins it is worth more than its raw points.
  crowdedByeAt: number;
  // Points of credit for removing one player from a crowded bye. Deliberately
  // modest: a bye hits one week of seventeen, so it breaks ties between similar
  // trades rather than justifying a bad one.
  byeReliefPts: number;
  // How much better for us than for them the trade must be, in rest-of-season
  // points. 0 implements Filip's rule exactly: equal value is acceptable, them
  // gaining more is not. Positive values demand we win the trade outright.
  requireOurEdgePts: number;
  // OUTGOING PROPOSALS ONLY. The most a player may be worth to our starting
  // lineup and still count as tradeable surplus. Above this he is core and a
  // proposal will never ship him. See giveEligibleForProposal for why raw
  // projection (the drop rails' currency) is the wrong test here: Dak Prescott
  // is our #2 player by projection yet worth 0 to a one-QB lineup, and Mike
  // Evans is our #8 yet a 9.8-point FLEX piece on a crowded bye we want gone.
  surplusMaxLineupPts: number;
}

export const DEFAULT_FAIRNESS: FairnessConfig = {
  ...DEFAULT_TRADE_CONFIG,
  requireOurEdgePts: 0,
  crowdedByeAt: 3,
  // Raised from a pure tie-breaker to 5 so that relieving one crowded-bye
  // starter (Mike Evans off the week-8 pile-up) can, on its own, lift an
  // otherwise borderline proposal over the worth-surfacing floor. Still modest:
  // ~0.3 pts/week, so it never rescues a trade that loses real lineup value.
  byeReliefPts: 5,
  surplusMaxLineupPts: 15,
};

// How many of our players sit on each bye week.
export function byeLoad(roster: TradePlayer[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const p of roster) {
    if (typeof p.bye !== "number") continue;
    m.set(p.bye, (m.get(p.bye) ?? 0) + 1);
  }
  return m;
}

// Net players removed from CROWDED bye weeks by this swap. Positive means the
// trade relieves a pile-up; negative means it makes one worse.
export function byeRelief(offer: TradeOffer, roster: TradePlayer[], cfg: FairnessConfig = DEFAULT_FAIRNESS): number {
  const before = byeLoad(roster);
  let relief = 0;
  for (const g of offer.give) {
    if (typeof g.bye === "number" && (before.get(g.bye) ?? 0) >= cfg.crowdedByeAt) relief += 1;
  }
  for (const r of offer.receive) {
    if (typeof r.bye === "number" && (before.get(r.bye) ?? 0) >= cfg.crowdedByeAt) relief -= 1;
  }
  return relief;
}

export interface TwoSidedEvaluation extends TradeEvaluation {
  ourGain: number; // our starting-lineup delta
  theirGain: number; // the counterparty's starting-lineup delta
  edge: number; // ourGain - theirGain; must be >= requireOurEdgePts to accept
  fairnessBlocks: string[]; // non-empty forces a reject no matter how good ours looks
}

// Score an offer from BOTH sides. `theirRoster` is the counterparty's current
// roster; the same offer is applied in mirror to them (they receive what we
// give, and give what we receive).
export function evaluateTradeTwoSided(
  offer: TradeOffer,
  ourRoster: TradePlayer[],
  theirRoster: TradePlayer[],
  cfg: FairnessConfig = DEFAULT_FAIRNESS,
): TwoSidedEvaluation {
  // Our side, with all the existing rails, exactly as before.
  const ours = evaluateTrade(offer, ourRoster, cfg);

  const fairnessBlocks: string[] = [];

  // FAIL CLOSED when we cannot read the counterparty. The whole rule rests on
  // scoring BOTH sides; with no rival roster the "their gain" number is a fiction
  // and the equal-value test is meaningless. An unknown side is a reject, never a
  // silent accept: an adversary offering while their roster is briefly unreadable
  // must not slip through on a one-sided score.
  if (theirRoster.length === 0) {
    fairnessBlocks.push("we cannot read the counterparty's roster, so the other side's value is unknown; refusing rather than guessing");
  } else {
    // Every player we are told we receive must actually be on their roster as we
    // read it back. If not, the offer is malformed or references a player nobody
    // owns, and its value to us is a phantom we must not book. (Same spirit as the
    // rails refusing to give up a player who is not on our roster.)
    const theirHave = new Set(theirRoster.map((p) => norm(p.name)));
    for (const p of offer.receive) {
      if (!theirHave.has(norm(p.name))) {
        fairnessBlocks.push(`${p.name} is not on the counterparty's roster as read back, so this offer cannot be trusted`);
      }
    }
  }

  // Their side is the mirror image of the same swap: they lose what we receive
  // and gain what we give. Matched with the same `norm` as our side.
  const theirBefore = bestLineup(theirRoster).total;
  const theirNames = new Set(offer.receive.map((p) => norm(p.name)));
  const theirAfter = bestLineup([
    ...theirRoster.filter((p) => !theirNames.has(norm(p.name))),
    ...offer.give,
  ]).total;
  const theirGain = Math.round((theirAfter - theirBefore) * 10) / 10;
  const ourGain = ours.lineupDelta;
  const edge = Math.round((ourGain - theirGain) * 10) / 10;

  if (edge < cfg.requireOurEdgePts) {
    fairnessBlocks.push(
      `they gain ${theirGain} and we gain ${ourGain} (edge ${edge}), which fails the equal-value rule` +
        (cfg.requireOurEdgePts > 0 ? ` of +${cfg.requireOurEdgePts}` : ""),
    );
  }
  // An acquisition we cannot trust the projection on.
  for (const p of offer.receive) {
    const why = refusedForInjury(p);
    if (why) fairnessBlocks.push(why);
  }

  const reasons = [...ours.reasons, `their lineup ${theirBefore.toFixed(1)} -> ${theirAfter.toFixed(1)} (${theirGain >= 0 ? "+" : ""}${theirGain})`];
  let verdict: TradeVerdict = ours.verdict;
  if (fairnessBlocks.length) {
    verdict = "reject";
    reasons.unshift(...fairnessBlocks);
  }

  return { ...ours, verdict, reasons, ourGain, theirGain, edge, fairnessBlocks };
}
// #endregion

// #region probing defence
export interface OfferRecord {
  managerId: string;
  at: number; // epoch ms
}

export interface ProbeConfig {
  // Offers from one manager inside the window that are still auto-decided.
  // Beyond this, everything from them is surfaced for a human instead. Probing
  // needs volume, so a budget defeats the binary search directly.
  autoDecideBudget: number;
  windowMs: number;
}

export const DEFAULT_PROBE: ProbeConfig = {
  autoDecideBudget: 2,
  windowMs: 7 * 24 * 60 * 60 * 1000, // one week
};

// Should this manager's offer still be auto-decided, or has their own volume
// marked them out as probing? Repeated offers are the detection signal: a
// manager hunting for our threshold has to send several, and honest managers
// rarely do.
export function autoDecideAllowed(
  managerId: string,
  history: OfferRecord[],
  now: number,
  cfg: ProbeConfig = DEFAULT_PROBE,
): { allowed: boolean; reason: string } {
  const recent = history.filter((r) => r.managerId === managerId && now - r.at <= cfg.windowMs);
  if (recent.length >= cfg.autoDecideBudget) {
    return {
      allowed: false,
      reason: `${managerId} has sent ${recent.length} offers in the last ${Math.round(cfg.windowMs / 86400000)} days, at or over the auto-decide budget of ${cfg.autoDecideBudget}; treating further offers as threshold probing and surfacing them`,
    };
  }
  return { allowed: true, reason: `${managerId} has sent ${recent.length} offers in the window, under the budget` };
}
// #endregion

// #region outgoing proposals
export interface RivalRoster {
  managerId: string;
  teamName: string;
  roster: TradePlayer[];
}

export interface Proposal {
  managerId: string;
  teamName: string;
  offer: TradeOffer; // from OUR perspective: receive / give
  ourGain: number;
  theirGain: number;
  edge: number;
  byeRelief: number; // players taken off a crowded bye; negative makes one worse
  score: number; // ourGain plus bye credit, the ranking key
  why: string;
}

// How many of our best players a single starting lineup would drop if this
// player vanished, backfilled from our own bench. This is the trade-relevant
// worth of a player: a benched QB2 or an eighth WR scores 0 (someone equal
// replaces him), our only TE scores his whole projection (nothing replaces him).
export function marginalLineupValue(name: string, roster: TradePlayer[], slots: readonly string[] = STARTING_SLOTS): number {
  const withHim = bestLineup(roster, slots).total;
  const withoutHim = bestLineup(roster.filter((p) => norm(p.name) !== norm(name)), slots).total;
  return Math.round((withHim - withoutHim) * 10) / 10;
}

// Starting slots dedicated to exactly one position (FLEX is shared and counts
// for none). QB->1, RB->2, WR->2, TE->1, K->1, DEF->1 in this league.
function dedicatedSlotsFor(position: string, slots: readonly string[] = STARTING_SLOTS): number {
  return slots.filter((s) => s === position).length;
}

// May we OFFER this player in an outgoing proposal? This is deliberately NOT the
// drop rails. The rails protect the top-N by raw projection because a waiver drop
// returns nothing, so raw value is all that is at stake. A trade returns value,
// and the equal-value rule already guarantees we come out level, so the only
// thing a proposal must never do is strip a piece we cannot replace.
//
// Raw projection gets that exactly backwards for a deep roster. Dak Prescott is
// our #2 by projection but a one-QB lineup starts Hurts and Dak rots on the
// bench: shipping Dak costs our lineup nothing, and he is the obvious chip. Mike
// Evans is our #8 by projection but a 9.8-point FLEX receiver behind six others,
// and he sits on the crowded week-8 bye we most want to thin. Both are surplus;
// the rails would wrongly freeze both because they rank high on a number that
// ignores position depth.
//
// So the test is two lineup-based gates, not raw rank:
//   1. He must be positional surplus: below our top-D at his position, where D is
//      the count of starting slots ONLY that position can fill. This always keeps
//      our QB1, top-2 RB, top-2 WR and only TE, whatever a proposal offers. It is
//      what stops a strong backup (Dak) making our starter (Hurts, marginal 6.6)
//      look tradeable: Hurts is our #1 QB and a dedicated-slot starter, so he is
//      never offered even though his marginal value is low.
//   2. He must be worth little to our actual lineup (marginalLineupValue at or
//      under surplusMaxLineupPts), which keeps a high-value FLEX piece (our RB3)
//      from being shipped for a lateral.
// never-drop and the injured-stash flag stay HARD gates regardless, because both
// are cases the projection is wrong about: a stash is hurt now, so his depressed
// number would let a trade undervalue him.
export function giveEligibleForProposal(
  player: TradePlayer,
  roster: TradePlayer[],
  cfg: FairnessConfig = DEFAULT_FAIRNESS,
  slots: readonly string[] = STARTING_SLOTS,
): { ok: boolean; reason: string } {
  const present = roster.find((p) => norm(p.name) === norm(player.name));
  if (!present) return { ok: false, reason: `"${player.name}" is not on our roster as read back` };
  if (cfg.rails.neverDrop.some((n) => norm(n) === norm(present.name))) {
    return { ok: false, reason: `"${present.name}" is on the never-drop list` };
  }
  if (present.returnsBeforePlayoffs) {
    return { ok: false, reason: `"${present.name}" is an injured stash due back before the playoffs; his depressed projection would undervalue him in a trade` };
  }
  const dedicated = dedicatedSlotsFor(present.position, slots);
  const samePos = roster.filter((p) => p.position === present.position).sort((a, b) => b.points - a.points);
  const rankAtPos = samePos.findIndex((p) => norm(p.name) === norm(present.name)) + 1;
  if (rankAtPos > 0 && rankAtPos <= dedicated) {
    return { ok: false, reason: `"${present.name}" is our #${rankAtPos} ${present.position}, a dedicated-slot starter; a proposal never ships one` };
  }
  const marg = marginalLineupValue(present.name, roster, slots);
  if (marg > cfg.surplusMaxLineupPts) {
    return { ok: false, reason: `"${present.name}" is worth ${marg} starting-lineup points to us, above the ${cfg.surplusMaxLineupPts}pt surplus line; he is core, not surplus` };
  }
  return { ok: true, reason: `"${present.name}" is surplus (our #${rankAtPos} ${present.position}, ${marg} lineup pts), so a fair return is a genuine upgrade` };
}

// Which of the rival's starting slots the player we send would fill, so the
// proposal can say in plain words why they would accept. Filip's complaint about
// the draft dashboard was that he could not see what it intended to do, so a
// proposal that gives away a real asset has to explain the other side's yes.
function rivalYesReason(offer: TradeOffer, theirRoster: TradePlayer[], theirGain: number): string {
  const after = bestLineup([...theirRoster.filter((p) => !new Set(offer.receive.map((r) => norm(r.name))).has(norm(p.name))), ...offer.give]);
  const givenNames = new Set(offer.give.map((g) => norm(g.name)));
  const slotsFilled = after.starters.filter((s) => s.player && givenNames.has(norm(s.player.name)));
  if (slotsFilled.length) {
    const where = slotsFilled.map((s) => (s.slot === "FLEX" ? "their FLEX" : `their ${s.slot}`)).join(" and ");
    return `it upgrades ${where} (their lineup +${theirGain})`;
  }
  return `their lineup +${theirGain}`;
}

// Generate proposals worth sending: ones the rival would plausibly accept
// because their lineup genuinely improves, that still satisfy Filip's rule that
// we gain at least as much. Only one-for-one swaps are generated; multi-player
// packages explode combinatorially and are much harder for a human to sanity
// check, which matters for something that gives away real assets.
export function proposeTrades(
  ourRoster: TradePlayer[],
  rivals: RivalRoster[],
  cfg: FairnessConfig = DEFAULT_FAIRNESS,
  limit = 10,
): Proposal[] {
  const out: Proposal[] = [];
  // Our give-side eligibility is the same for every rival, so decide it once.
  const givable = ourRoster.filter((g) => giveEligibleForProposal(g, ourRoster, cfg).ok);
  for (const rival of rivals) {
    // A rival roster we cannot read yields no proposals rather than a guess; the
    // two-sided score would be a fiction (see evaluateTradeTwoSided).
    if (!rival.roster || rival.roster.length === 0) continue;
    for (const give of givable) {
      for (const receive of rival.roster) {
        if (refusedForInjury(receive)) continue;
        const offer: TradeOffer = { receive: [receive], give: [give] };
        const ev = evaluateTradeTwoSided(offer, ourRoster, rival.roster, cfg);
        // fairnessBlocks (equal-value, injury, unreadable roster) are fatal.
        // railBlocks are NOT consulted here on purpose: give-side eligibility is
        // owned entirely by giveEligibleForProposal above, which deliberately
        // relaxes the raw-projection drop rail for surplus pieces the rail would
        // wrongly freeze. Every other rail (never-drop, stash) is already honoured
        // there, so a surviving railBlock is only the top-N one we mean to ignore.
        if (ev.fairnessBlocks.length) continue;
        // edge >= 0 and theirGain > 0 together force ourGain >= theirGain > 0, so
        // every emitted proposal wins or ties for us and gives them a reason to
        // say yes. Filter the ones with nothing in it for them.
        if (ev.theirGain <= 0) continue;
        const relief = byeRelief(offer, ourRoster, cfg);
        // Worth surfacing: a real lineup gain, OR a smaller gain that also thins
        // a crowded bye. The bye credit can lift a borderline-but-real proposal
        // over the floor, which is exactly the Mike-Evans-off-week-8 case, but it
        // can never manufacture a proposal out of a wash (ourGain is already > 0).
        if (ev.ourGain + relief * cfg.byeReliefPts < cfg.rejectBelowPts) continue;
        out.push({
          managerId: rival.managerId,
          teamName: rival.teamName,
          offer,
          ourGain: ev.ourGain,
          theirGain: ev.theirGain,
          edge: ev.edge,
          byeRelief: relief,
          score: Math.round((ev.ourGain + relief * cfg.byeReliefPts) * 10) / 10,
          why:
            `we get ${receive.name} (${receive.position}) for ${give.name} (${give.position}): ` +
            `our lineup +${ev.ourGain}, theirs +${ev.theirGain}` +
            (relief > 0 ? `, and it takes ${relief} off our crowded week-${offer.give.find((g) => typeof g.bye === "number")?.bye ?? "?"} bye` : relief < 0 ? `, but it adds ${-relief} to a crowded bye` : "") +
            `. They say yes because ${rivalYesReason(offer, rival.roster, ev.theirGain)}.`,
        });
      }
    }
  }
  // Best for us first (bye relief folded into the score), then by how attractive
  // it is to them, since among equally good trades for us the one they are
  // likeliest to accept is the one worth sending.
  out.sort((a, b) => b.score - a.score || b.theirGain - a.theirGain);
  return out.slice(0, limit);
}
// #endregion
