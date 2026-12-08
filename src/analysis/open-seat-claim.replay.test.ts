// Replay of Tue 2026-12-08 09:22 ET, the shadow run after the hand stash of
// Jayden Daniels. At 09:18, with Daniels still active (16 of 16), the plan was
// "claim Zach Charbonnet: worth a priority burn: bench upgrade +16.4 ROS
// (4.1/week) - stash Jayden Daniels (Out) on IR (no drop; on his return Travis
// Etienne Jr. goes)". At 09:22, with Daniels on IR and the seat open, the same
// claim read "do NOT claim (only +0 ROS to the lineup, under the 15pt claim
// bar)". The roster economics were identical: no cut today, Etienne goes when
// Daniels returns. A seat that costs a man later is a deferred swap for a
// claim as it already is for a free add (waivers.ts verdict).
//
// League as captured 2026-12-08 09:29 (incidents/league-2026-12-08.json, week
// 14): Daniels on reserve, 15 active, Charbonnet our pending hand claim; here
// Charbonnet is on waivers and not ours. Today's values are the capture's
// (Charbonnet 12.9/wk, Etienne 8.8/wk); the earlier day (12-07, 5 weeks left)
// is coach.db value_history (Charbonnet 13.6/wk, Etienne 11.2/wk). Health read
// for Charbonnet: clear. Claim bar 2.0/week; priority is not free (6 of 8).
import { describe, expect, test } from "bun:test";
import { planWaivers, bestClaim, DEFAULT_WAIVERS, type AvailablePlayer, type RosterState } from "./waivers.ts";
import { openFixture } from "./incidents/fixture.ts";
import raw from "./incidents/league-2026-12-08.json";
import { weeksLeft, markSurplus } from "./value.ts";
import type { RailPlayer } from "./rails.ts";

const { LEAGUE, idOf, tradePlayer, ourRoster, availableAt } = openFixture(raw);
const SLOTS = LEAGUE.rosterPositions.filter((s) => s !== "BN" && s !== "IR");
const mine = ourRoster();
const WEEK = 14;
const irEligible = (s?: string | null): boolean => ["IR", "PUP", "OUT", "SUS", "COV"].includes((s ?? "").trim().toUpperCase());
const weeks = weeksLeft(WEEK);
const DANIELS = "Jayden Daniels";

/** Rest-of-season value on 2026-12-07 (week 13, 5 weeks left), coach.db value_history. */
const PRIOR: Record<string, number> = {
  "Jayden Daniels": 92.8,
  "Patrick Mahomes": 100.7,
  "Jonah Coleman": 75.6,
  "Christian McCaffrey": 102.2,
  "Travis Etienne Jr.": 56.2,
  "Kenneth Walker III": 105.4,
  "Chase Brown": 60,
  "Ladd McConkey": 59.1,
  "Caleb Douglas": 52.7,
  "Mike Evans": 80.5,
  "Stefon Diggs": 63.2,
  "DeVonta Smith": 72.6,
  "Nico Collins": 76.1,
  "Sam LaPorta": 63.2,
  "Evan McPherson": 42.2,
  "Pittsburgh Steelers": 33.3,
  "Zach Charbonnet": 67.8,
  "Fernando Mendoza": 69.2,
  "Geno Smith": 66.8,
  "Bo Nix": 84.1,
  "Cam Ward": 80.5,
  "Sam Darnold": 81,
  "J.J. McCarthy": 76.6,
  "Justin Herbert": 74.3,
  "Baker Mayfield": 76.4,
  "Anthony Richardson Sr.": 59.5,
  "Shedeur Sanders": 71.3,
  "Dak Prescott": 72.9,
  "Tommy DeVito": 67.1,
  "RJ Harvey": 47,
  "Samaje Perine": 44.7,
  "Rico Dowdle": 44.1,
  "Jacory Croskey-Merritt": 45.7,
  "Dylan Sampson": 40.9,
  "Audric Estime": 21.2,
  "Justice Hill": 29.9,
  "Tyrone Tracy Jr.": 30,
  "Jeremiyah Love": 24.7,
  "Keaton Mitchell": 28.1,
  "Mike Washington Jr.": 23,
  "Jaylen Waddle": 57.6,
  "Omar Cooper Jr.": 41.1,
  "Jordan Addison": 48.4,
  "Khalil Shakir": 49.2,
  "Tre Tucker": 38.8,
  "DK Metcalf": 45.2,
  "Jakobi Meyers": 47.5,
  "Jordyn Tyson": 46.1,
  "Josh Downs": 44.1,
  "Pat Bryant": 42.1,
  "Devaughn Vele": 43.3,
  "Elic Ayomanor": 41.2,
  "Chig Okonkwo": 47.4,
  "Darren Waller": 40.6,
  "Mark Andrews": 33.2,
  "Dalton Schultz": 40.6,
  "Mike Gesicki": 39.9,
  "Hunter Henry": 39.9,
  "Pat Freiermuth": 37.9,
  "Gunnar Helm": 37.4,
  "Juwan Johnson": 37.9,
  "AJ Barner": 36.8,
  "Colby Parkinson": 32.1,
  "Greg Dulcich": 32.1,
};
const withPrior = <T extends RailPlayer>(p: T, over: Partial<RailPlayer> = {}): T => {
  const v = PRIOR[p.name];
  if (v === undefined) throw new Error(`no value history for ${p.name}`);
  return { ...p, priorPoints: v, ...over };
};
const activeNames = (withDaniels: boolean): string[] => mine.players.map((id) => LEAGUE.players[id]!.name).filter((n) => withDaniels || n !== DANIELS);
const rosterOf = (withDaniels: boolean): RailPlayer[] => markSurplus(mine.players.filter((id) => withDaniels || LEAGUE.players[id]!.name !== DANIELS).map((id) => withPrior(tradePlayer(id, { onIr: false }))));
const daniels = (): RailPlayer => withPrior(tradePlayer(idOf(DANIELS), { onIr: true }));
/** `daniels`: where he is: "reserve" (15 active, one open seat), "active" (the 09:18 state, 16 active), "gone" (no one on reserve, no return due). */
function stateFor(where: "reserve" | "active" | "gone", over: Partial<RosterState> = {}): RosterState {
  return {
    roster: rosterOf(where === "active"), reserve: where === "reserve" ? [daniels()] : [],
    openBenchSlots: where === "active" ? 0 : 1, openIrSlots: where === "reserve" ? 1 : 2, startingSlots: SLOTS, irEligible,
    currentStarters: mine.starters.map((id) => LEAGUE.players[id]!.name), weeksLeft: weeks, priorityFree: false,
    prior: { day: "2026-12-07", weeksLeft: weeksLeft(13) }, healthRead: true, ...over,
  };
}
const cand = (name: string, extra: Partial<AvailablePlayer> = {}): AvailablePlayer => ({ ...withPrior(tradePlayer(idOf(name))), onWaivers: false, ...extra });
const pool = (charbonnet: Partial<AvailablePlayer> = {}): AvailablePlayer[] => [
  cand("Zach Charbonnet", { onWaivers: true, health: { state: "clear", why: "no practice held yet, no injury reported" }, ...charbonnet }),
  ...["QB", "RB", "WR", "TE"].flatMap((pos) => availableAt(pos)).map((p) => cand(p.name, { onWaivers: p.name === "Zach Charbonnet" })),
].filter((p, i, a) => a.findIndex((q) => q.name === p.name) === i);
const forCharbonnet = (moves: ReturnType<typeof planWaivers>) => moves.find((m) => m.add === "Zach Charbonnet")!;
const brief = (m: { kind: string; drop: string | null; dropPath: string; irStash: string | null }): string[] => [m.kind, m.drop ?? "-", m.dropPath, m.irStash ?? "-"];

describe("a claim into an open seat that costs a man later is a bench claim (2026-12-08)", () => {
  test("the state: 15 active, Daniels on reserve, Charbonnet on waivers with a clear read and the day's numbers", () => {
    expect(stateFor("reserve").roster.length).toBe(15);
    expect(stateFor("reserve").reserve!.map((p) => p.name)).toEqual([DANIELS]);
    expect(stateFor("active").roster.length).toBe(16);
    const c = pool().find((p) => p.name === "Zach Charbonnet")!;
    expect([c.points, c.priorPoints, c.onWaivers]).toEqual([51.6, 67.8, true]);
    expect(stateFor("reserve").roster.find((p) => p.name === "Travis Etienne Jr.")).toMatchObject({ points: 35.2, priorPoints: 56.2 });
  });

  test("(a) Daniels on reserve, the seat open: a claim, bench-slot, no drop", () => {
    const m = forCharbonnet(planWaivers(pool(), stateFor("reserve"), DEFAULT_WAIVERS));
    console.log("(a)", m.kind, "|", m.reason);
    expect(brief(m)).toEqual(["waiver-claim", "-", "bench-slot", "-"]);
    expect(m.reason).toContain("worth a priority burn");
    expect(bestClaim(planWaivers(pool(), stateFor("reserve"), DEFAULT_WAIVERS))?.add).toBe("Zach Charbonnet");
  });

  test("(b) Daniels active and stashable, 16 active (the 09:18 state): a claim through the stash", () => {
    const m = forCharbonnet(planWaivers(pool(), stateFor("active"), DEFAULT_WAIVERS));
    console.log("(b)", m.kind, "|", m.reason);
    expect(brief(m)).toEqual(["waiver-claim", "-", "ir-stash", DANIELS]);
  });

  test("(c) an open seat with nobody on reserve and no return due: still no bench claim", () => {
    const m = forCharbonnet(planWaivers(pool(), stateFor("gone"), DEFAULT_WAIVERS));
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("do NOT claim");
    expect(bestClaim(planWaivers(pool(), stateFor("gone"), DEFAULT_WAIVERS))).toBeNull();
  });

  test("(d) a later cost but the margin under the claim bar (1.5/week): no claim, both paths", () => {
    const thin = { points: 35.2 + 6 }; // 6 ROS over four weeks against Etienne
    for (const where of ["reserve", "active"] as const) {
      const m = forCharbonnet(planWaivers(pool(thin), stateFor(where), DEFAULT_WAIVERS));
      expect(m.kind).toBe("wait");
      expect(m.reason).toContain("do NOT claim");
    }
  });

  test("(d) today over the bar but the earlier day under it: no claim, the day-held wording, both paths", () => {
    const dayThin = { priorPoints: 56.2 + 5.8 }; // 1.2/week on 12-07
    for (const where of ["reserve", "active"] as const) {
      const m = forCharbonnet(planWaivers(pool(dayThin), stateFor(where), DEFAULT_WAIVERS));
      expect(m.kind).toBe("wait");
      expect(m.reason).toContain("on 2026-12-07's value");
      expect(m.reason).toContain("wait for a second day's value");
    }
  });

  test("the free add already treats the later cost as a bench upgrade: Charbonnet off waivers into the open seat is a free-add", () => {
    const m = forCharbonnet(planWaivers(pool({ onWaivers: false }), stateFor("reserve"), DEFAULT_WAIVERS));
    expect(brief(m)).toEqual(["free-add", "-", "bench-slot", "-"]);
  });

  // The reviewer's three phantom later costs (2026-12-08): a claim burns waiver
  // priority, so its later cost must be a cut the forecast really makes of the
  // very man the newcomer is measured against. The free add keeps the wider reading.
  describe("a phantom later cost does not promote a claim", () => {
    const zero = (p: RailPlayer): RailPlayer => ({ ...p, points: 0, seasonPoints: 0, priorPoints: 0 });
    const noClaim = (m: ReturnType<typeof forCharbonnet>): void => {
      expect(m.kind).toBe("wait");
      expect(m.reason).toContain("do NOT claim");
    };
    test("(A) two open seats (Chase Brown gone, 14 active): the return has a seat, nobody is cut: no claim", () => {
      const st = stateFor("reserve", { roster: rosterOf(false).filter((p) => p.name !== "Chase Brown"), openBenchSlots: 2 });
      expect(st.roster.length).toBe(14);
      noClaim(forCharbonnet(planWaivers(pool(), st, DEFAULT_WAIVERS)));
      console.log("(A free add)", brief(forCharbonnet(planWaivers(pool({ onWaivers: false }), st, DEFAULT_WAIVERS))).join(" "));
    });
    test("(B) the man on reserve is worth nothing (he is the return cut himself): no claim", () => {
      const st = stateFor("reserve", { reserve: [zero(daniels())] });
      noClaim(forCharbonnet(planWaivers(pool(), st, DEFAULT_WAIVERS)));
    });
    test("(C) a zero-value WR on reserve while the newcomer is measured against Etienne (RB): no claim", () => {
      const wr: RailPlayer = { name: "Zero Receiver", position: "WR", points: 0, seasonPoints: 0, priorPoints: 0, onIr: true, injuryStatus: "Out", playerId: "zero-wr" };
      noClaim(forCharbonnet(planWaivers(pool(), stateFor("reserve", { reserve: [wr] }), DEFAULT_WAIVERS)));
    });
    test("the free add in each case keeps the wider reading (unchanged from HEAD)", () => {
      const a = stateFor("reserve", { roster: rosterOf(false).filter((p) => p.name !== "Chase Brown"), openBenchSlots: 2 });
      expect(brief(forCharbonnet(planWaivers(pool({ onWaivers: false }), a, DEFAULT_WAIVERS)))).toEqual(["free-add", "-", "bench-slot", "-"]);
    });
  });
});
