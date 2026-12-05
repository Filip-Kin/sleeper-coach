// Replay of the free add of Thu 2026-12-03 10:40 ET (week 13) on the league as
// captured on 12-02 (incidents/league-2026-12-02.json; no roster change
// between the capture and 10:09 on 12-03). The bot added Chimere Dike (TEN WR,
// status null, ROS 56.9, 89.4 on the season) and dropped healthy Jordyn Tyson
// (ROS 51.6, 111 on the season) as "bench upgrade +5.3 ROS (1.1/week)". Dike
// had hurt his shoulder in his last game, missed practice on 12-03, and on
// 12-04 the team said he needs surgery. The feed read 56.9 on both days, so
// the day check passed. Nothing read the reporting for a newcomer before a cut.
// Prior-day values here EQUAL today's (56.9 / 51.6 on both days), as on 12-03.
import { describe, expect, test } from "bun:test";
import { planOne, planWaivers, DEFAULT_WAIVERS, type AvailablePlayer, type RosterState } from "./waivers.ts";
import type { RailPlayer } from "./rails.ts";
import { openFixture } from "./incidents/fixture.ts";
import raw from "./incidents/league-2026-12-02.json";
import { weeksLeft, notPlaying, LAST_WEEK } from "./value.ts";
import { healthDoubt, healthHold, type Health } from "./health.ts";

const { LEAGUE, idOf, tradePlayer, ourRoster, availableAt } = openFixture(raw);
const SLOTS = LEAGUE.rosterPositions.filter((s) => s !== "BN" && s !== "IR");
const mine = ourRoster();
const WEEK = 13;
const irEligible = (s?: string | null): boolean => ["IR", "PUP", "OUT", "SUS", "COV"].includes((s ?? "").trim().toUpperCase());
const weekPoints = new Map<string, number>();
for (const p of Object.values(LEAGUE.players)) weekPoints.set(p.name, notPlaying(p.injuryStatus) ? 0 : p.weekly[String(WEEK)] ?? 0);
const plays = (wp: Map<string, number>) => (body: RailPlayer): boolean => (wp.get(body.name) ?? 0) > 0 && !notPlaying(body.injuryStatus);
const weeks = weeksLeft(WEEK);
const todayMap = new Map<string, number>(Object.values(LEAGUE.players).map((p) => [p.playerId, p.value]));
const names = (ids: string[]): string[] => ids.map((id) => LEAGUE.players[id]!.name);
const withPrior = <T extends RailPlayer>(p: T): T => (p.playerId ? { ...p, priorPoints: todayMap.get(p.playerId) } : p);
const wpWith = (...more: [string, number][]): Map<string, number> => new Map([...weekPoints, ...more]);

function stateFor(over: Partial<RosterState> = {}, roster?: RailPlayer[]): RosterState {
  const active = mine.players.filter((id) => !mine.reserve.includes(id)).map((id) => withPrior(tradePlayer(id, { onIr: false })));
  const reserve = mine.reserve.map((id) => withPrior(tradePlayer(id, { onIr: true })));
  return {
    roster: roster ?? active, reserve, openBenchSlots: 0, openIrSlots: 0, startingSlots: SLOTS, irEligible,
    currentStarters: names(mine.starters), weeksLeft: weeks, priorityFree: false, weekPoints, canFill: plays(weekPoints),
    prior: { day: "2026-12-02", weeksLeft: weeks }, ...over,
  };
}
const dike = (extra: Partial<AvailablePlayer> = {}): AvailablePlayer => ({ ...withPrior(tradePlayer(idOf("Chimere Dike"))), onWaivers: false, ...extra });
const made = (name: string, extra: Partial<AvailablePlayer>): AvailablePlayer =>
  ({ ...tradePlayer(idOf("Chimere Dike")), name, playerId: `9990${name.length}`, onWaivers: false, ...extra });
const DNP: Health = { state: "doubt", why: "did not practise, hurt in his last game: shoulder (2026-12-03)" };
const CLEAR: Health = { state: "clear", why: "full practice, no injury reported (2026-12-03)" };
const OVER: Health = { state: "over", why: "team says season over: shoulder surgery (2026-12-04)" };
const READ = { healthRead: true } as const;

describe("health read: Dike for Tyson, 2026-12-03", () => {
  test("the fixture is the case as filed", () => {
    const d = tradePlayer(idOf("Chimere Dike")); const t = tradePlayer(idOf("Jordyn Tyson"));
    expect(d.injuryStatus).toBeUndefined();
    expect(d.points).toBe(56.9); expect(t.points).toBe(51.6);
    expect(d.seasonPoints).toBe(89.4); expect(t.seasonPoints).toBe(111);
  });

  test("1. as deployed (no health, healthRead absent): free-add Dike, drop Tyson", () => {
    const m = planOne(dike(), stateFor(), DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
    expect(m.needsHealth).toBeUndefined();
  });

  test("2. healthRead true, Dike unread: wait asking for a read; the board files nothing for him", () => {
    const m = planOne(dike(), stateFor(READ), DEFAULT_WAIVERS);
    expect(m.kind).toBe("wait");
    expect(m.needsHealth).toBe(true);
    expect(m.priorityWorthy).toBe(false);
    expect(m.reason).toStartWith("wait for a health read: no cut for a newcomer whose health has not been read");
    const wire = ["QB", "RB", "WR", "TE"].flatMap((pos) => availableAt(pos)).map((p) => ({ ...withPrior(tradePlayer(p.playerId)), onWaivers: false }) as AvailablePlayer);
    const moves = planWaivers(wire, stateFor(READ), DEFAULT_WAIVERS).filter((x) => x.add === "Chimere Dike");
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.some((x) => x.kind === "free-add" || x.kind === "waiver-claim")).toBe(false);
    expect(moves.some((x) => x.needsHealth === true)).toBe(true);
  });

  test("3. a doubt read: wait (no further read), the reason names the doubt and the season numbers; as a claim, never a claim", () => {
    const m = planOne(dike({ health: DNP }), stateFor(READ), DEFAULT_WAIVERS);
    expect(m.kind).toBe("wait");
    expect(m.needsHealth).toBeUndefined();
    expect(m.reason).toStartWith("wait for his health to settle");
    expect(m.reason).toContain(DNP.why);
    expect(m.reason).toContain("-21.6"); // 89.4 against 111
    // A feed high enough that a healthy Dike is worth a claim (the claim bar, over the five weeks left).
    const boost = 51.6 + DEFAULT_WAIVERS.benchClaimMarginPerWeek * weeks + 1;
    const healthy = planOne(dike({ health: CLEAR, onWaivers: true, points: boost, priorPoints: boost }), stateFor(READ), DEFAULT_WAIVERS);
    expect(healthy.kind).toBe("waiver-claim");
    const c = planOne(dike({ health: DNP, onWaivers: true, points: boost, priorPoints: boost }), stateFor(READ), DEFAULT_WAIVERS);
    expect(c.kind).toBe("wait");
    expect(c.kind).not.toBe("waiver-claim");
    expect(c.reason).toContain("do NOT claim");
    expect(c.reason).toContain(DNP.why);
    expect(c.reason).not.toContain("wait for him to clear and free-add at no priority cost");
    // The same without healthRead: a read doubt holds on its own.
    expect(planOne(dike({ health: DNP }), stateFor(), DEFAULT_WAIVERS).kind).toBe("wait");
  });

  test("4. Questionable and no read, healthRead absent: wait (the designation alone holds it)", () => {
    const m = planOne(dike({ injuryStatus: "Questionable" }), stateFor(), DEFAULT_WAIVERS);
    expect(m.kind).toBe("wait");
    expect(m.reason).toContain("he is listed Questionable");
    // A live designation wins over a clear read.
    expect(planOne(dike({ injuryStatus: "Questionable", health: CLEAR }), stateFor(READ), DEFAULT_WAIVERS).kind).toBe("wait");
  });

  test("5. a clear read does not block the healthy swap", () => {
    const m = planOne(dike({ health: CLEAR }), stateFor(READ), DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
    expect(m.needsHealth).toBeUndefined();
  });

  test("6. season over: skip", () => {
    const m = planOne(dike({ health: OVER }), stateFor(READ), DEFAULT_WAIVERS);
    expect(m.kind).toBe("skip");
    expect(m.reason).toContain("season over");
    expect(m.reason).toContain("no cut for him");
  });

  test("6b. a season-over read (team, medium) is a skip even with a season total of 200", async () => {
    const { healthOf } = await import("../data/health-read.ts");
    const readAt = "2026-12-04T12:00:00.000Z";
    const h = healthOf({ playerId: "12540", name: "Chimere Dike", sleeperStatus: "", designation: null, practice: "dnp", hurtLastGame: true, seasonOver: true, confirmedBy: "team", confidence: "medium", injury: "shoulder", summary: "s", sources: ["https://x"], reportDate: "2026-12-04", readAt }, null, Date.parse(readAt))!;
    expect(h.state).toBe("over");
    const m = planOne(dike({ health: h, seasonPoints: 200 }), stateFor(READ), DEFAULT_WAIVERS);
    expect(m.kind).toBe("skip");
  });

  test("7. a doubted newcomer whose season projection clears the bar over the cut goes: the season bar is the test", () => {
    const bar = DEFAULT_WAIVERS.benchSwapMarginPerWeek * LAST_WEEK;
    const strong = dike({ health: DNP, seasonPoints: 111 + bar + 10 });
    const m = planOne(strong, stateFor(READ), DEFAULT_WAIVERS);
    expect(m.kind).toBe("free-add");
    expect(m.drop).toBe("Jordyn Tyson");
    const questionable = planOne({ ...strong, health: undefined, injuryStatus: "Questionable" }, stateFor(), DEFAULT_WAIVERS);
    expect(questionable.kind).toBe("free-add");
    // Unread under healthRead: the same move still waits for the read, then plans as above.
    const unread = planOne({ ...strong, health: undefined, injuryStatus: "Questionable" }, stateFor(READ), DEFAULT_WAIVERS);
    expect(unread.kind).toBe("wait");
    expect(unread.needsHealth).toBe(true);
  });

  test("8. a free seat is not bound: an open slot plans a Questionable or unread man as it plans a clear one", () => {
    const base = stateFor({ openBenchSlots: 1, reserve: [] }).roster.filter((p) => p.name !== "Chig Okonkwo");
    const st = (over: Partial<RosterState> = {}) => stateFor({ openBenchSlots: 1, reserve: [], ...over }, base);
    const strong = { points: 150, seasonPoints: 150 };
    const clear = planOne(made("Depth WR", { ...strong, health: CLEAR }), st(READ), DEFAULT_WAIVERS);
    expect(clear.kind).toBe("free-add");
    for (const extra of [{ injuryStatus: "Questionable" }, { health: undefined }, { health: DNP }] as Partial<AvailablePlayer>[]) {
      const m = planOne(made("Depth WR", { ...strong, ...extra }), st(READ), DEFAULT_WAIVERS);
      expect(m.kind).toBe(clear.kind);
      expect(m.drop).toBe(clear.drop);
      expect(m.dropPath).toBe(clear.dropPath);
      expect(m.needsHealth).toBeUndefined();
    }
  });

  test("9. K and DEF: a DEF newcomer never asks for a read; a spare kicker's seat is not bound", () => {
    const wp = wpWith(["Fresh DEF", 8], ["New Kicker", 0], ["Spare Kicker", 0]);
    const def = made("Fresh DEF", { position: "DEF", points: 150, seasonPoints: 150, playerId: "99911" });
    const m = planOne(def, stateFor({ ...READ, weekPoints: wp, canFill: plays(wp) }), DEFAULT_WAIVERS);
    expect(m.needsHealth).toBeUndefined();
    const spare: RailPlayer = withPrior({ name: "Spare Kicker", position: "K", points: 20, seasonPoints: 20, playerId: "99901" });
    const kicker = made("New Kicker", { position: "K", points: 40, seasonPoints: 40, playerId: "99902" });
    const base = stateFor().roster.filter((p) => p.name !== "Chig Okonkwo");
    const run = (extra: Partial<AvailablePlayer>) => planOne({ ...kicker, ...extra }, stateFor({ ...READ, weekPoints: wp, canFill: plays(wp) }, [...base, spare]), DEFAULT_WAIVERS);
    const clear = run({ health: CLEAR });
    const unread = run({ injuryStatus: "Questionable" });
    expect(unread.kind).toBe(clear.kind);
    expect(unread.drop).toBe(clear.drop);
    expect(unread.needsHealth).toBeUndefined();
  });

  test("10. rental: a doubted newcomer gets no rental into a skill man's seat", () => {
    const wp = wpWith(["Rental WR", 22]);
    const rental = made("Rental WR", { points: 52.6, seasonPoints: 60, priorPoints: 56 });
    const st = stateFor({ ...READ, weekPoints: wp, canFill: plays(wp) });
    const ok = planOne({ ...rental, health: CLEAR }, st, DEFAULT_WAIVERS);
    expect(ok.kind).toBe("free-add");
    expect(ok.rental).toBe(true);
    for (const extra of [{ health: DNP }, { injuryStatus: "Questionable" }] as Partial<AvailablePlayer>[]) {
      const m = planOne({ ...rental, ...extra }, st, DEFAULT_WAIVERS);
      expect(m.rental).toBe(false);
      expect(m.kind === "free-add" || m.kind === "waiver-claim").toBe(false);
    }
  });
});

describe("healthDoubt", () => {
  test("no status, no read: none known", () => {
    expect(healthDoubt({})).toBeNull();
    expect(healthDoubt({ injuryStatus: null })).toBeNull();
    expect(healthDoubt({ injuryStatus: "  " })).toBeNull();
  });
  test("Questionable and any other string is doubt; NOT_PLAYING statuses stay with the held branch", () => {
    expect(healthDoubt({ injuryStatus: "Questionable" })).toBe("he is listed Questionable");
    expect(healthDoubt({ injuryStatus: "Probable" })).toBe("he is listed Probable");
    expect(healthDoubt({ injuryStatus: "Out" })).toBeNull();
    expect(healthDoubt({ injuryStatus: "IR" })).toBeNull();
  });
  test("a read: doubt and over give its why; clear gives none; a live designation wins over clear", () => {
    expect(healthDoubt({ health: DNP })).toBe(DNP.why);
    expect(healthDoubt({ health: OVER })).toBe(OVER.why);
    expect(healthDoubt({ health: CLEAR })).toBeNull();
    expect(healthDoubt({ injuryStatus: "Questionable", health: CLEAR })).toBe("he is listed Questionable");
  });
});

describe("healthHold", () => {
  test("over wins, then a doubt, then unread; a clear read is none", () => {
    expect(healthHold({ health: OVER })?.kind).toBe("over");
    expect(healthHold({ injuryStatus: "Questionable", health: OVER })?.kind).toBe("over");
    expect(healthHold({ injuryStatus: "Questionable", health: CLEAR })).toEqual({ kind: "doubt", why: "he is listed Questionable" });
    expect(healthHold({ health: DNP })).toEqual({ kind: "doubt", why: DNP.why });
    expect(healthHold({})?.kind).toBe("unread");
    expect(healthHold({ injuryStatus: "Questionable" })?.kind).toBe("doubt");
    expect(healthHold({ health: CLEAR })).toBeNull();
  });
});
