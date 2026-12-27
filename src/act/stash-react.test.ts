// Replay of 2026-12-26: Chase Brown (CIN RB, active) was ruled Out at 15:06 ET
// with one IR seat free and his kickoff 84 minutes away. No job could write the
// stash + add (fixture: analysis/incidents/stash-react-2026-12-26.json).
import { describe, expect, test } from "bun:test";
import fx from "../analysis/incidents/stash-react-2026-12-26.json";
import { newStashReactMemory, passFacts, reactToStashCore, relookGap, STASH_RELOOK_MAX_MS, STASH_RELOOK_MIN_MS, STASH_RETRY_MS, type StashReactArgs } from "./stash-react.ts";
import { JOBS } from "../schedule.ts";
import type { League } from "../sleeper/types.ts";

const at = (iso: string): number => Date.parse(iso);
const SEEN_OUT = at("2026-12-26T20:08:00Z");
const league = { settings: fx.settings, roster_positions: [] } as unknown as League;
const man = (name: "Chase Brown" | "Rico Dowdle", team: string, injuryStatus: string | null) => ({ playerId: fx.ids[name], name, team, injuryStatus });
const brown = (status: string | null = "Out") => man("Chase Brown", "CIN", status);
const freeAgent = JOBS.find((j) => j.name === "free-agent")!;
// The 09:00 ET occurrences of Fri 12-25, Sat 12-26 and Sun 12-27.
const FRI = at("2026-12-25T14:00:00Z");
const SAT = at("2026-12-26T14:00:00Z");
const SUN = at("2026-12-27T14:00:00Z");
// Mike Evans, SF, ruled Out Fri 21:04Z; SF kicks off Sunday. Opponent is a stand-in.
const evans = { playerId: "2216", name: "Mike Evans", team: "SF", injuryStatus: "Out" };
const sfGame = { gameId: "sf", away: "SF", home: "ZZZ", startTime: 1798406700000, status: "pre_game" };

function harness(over: Partial<StashReactArgs> = {}) {
  const calls: number[] = [];
  let code = 0;
  const memory = newStashReactMemory();
  const poll = (now: number, more: Partial<StashReactArgs> = {}) => reactToStashCore({
    memory, active: [brown()], reserveCount: 1, league, games: fx.games, refused: [], now, frozen: false, draft: false, live: true,
    pass: { ran: true, nextPass: SUN },
    run: async () => { calls.push(now); return code; },
    ...over, ...more,
  });
  return { poll, calls, fail: () => { code = 1; }, succeed: () => { code = 0; } };
}

describe("reactToStashCore", () => {
  test("Brown Out, one of two IR seats used, before CIN kicks off: runs and names him", async () => {
    const h = harness();
    const r = await h.poll(SEEN_OUT);
    expect(r.ran).toBe(true);
    expect(r.code).toBe(0);
    expect(r.men.map((m) => m.name)).toEqual(["Chase Brown"]);
  });
  test("21:31Z, CIN has kicked off: no run", async () => {
    expect((await harness().poll(at("2026-12-26T21:31:00Z"))).ran).toBe(false);
  });
  test("already looked at, kickoff 4.5 h off: the gap is a third of what is left", async () => {
    const h = harness();
    const first = at("2026-12-26T17:00:00Z"); // 270 min to 21:30Z
    await h.poll(first);
    expect((await h.poll(first + 90_000)).ran).toBe(false);
    expect((await h.poll(first + 67 * 60_000)).ran).toBe(false);
    expect((await h.poll(first + 68 * 60_000)).ran).toBe(true);
    expect(h.calls.length).toBe(2);
  });
  test("the gap: a third of the time to kickoff, between 20 min and 3 h", () => {
    const k = 100 * STASH_RELOOK_MAX_MS;
    expect(relookGap(k, 0)).toBe(STASH_RELOOK_MAX_MS);
    expect(relookGap(3 * 3_600_000, 0)).toBe(3_600_000);
    expect(relookGap(10 * 60_000, 0)).toBe(STASH_RELOOK_MIN_MS);
  });
  test("Brown first look 20:08Z records nothing: a second run by 20:36Z, two looks still fit", async () => {
    const h = harness();
    await h.poll(SEEN_OUT);
    for (let t = SEEN_OUT + 90_000; t <= at("2026-12-26T20:36:00Z"); t += 90_000) await h.poll(t);
    expect(h.calls.length).toBe(2);
    expect(h.calls[1]! + 30 * 60_000).toBeLessThan(fx.games[0]!.startTime);
  });
  test("Evans, Out Friday, plays Sunday: Saturday's pass does it, no run", async () => {
    const h = harness({ active: [evans], games: [...fx.games, sfGame], pass: { ran: true, nextPass: SAT }, reserveCount: 0 });
    expect((await h.poll(at("2026-12-25T21:04:00Z"))).ran).toBe(false);
  });
  test("kickoff at the next pass + 30 min or later is left to it", async () => {
    const game = (startTime: number) => [{ ...fx.games[0]!, startTime }];
    expect((await harness({ games: game(SUN + 30 * 60_000) }).poll(SEEN_OUT)).ran).toBe(false);
    expect((await harness({ games: game(SUN + 30 * 60_000 - 1) }).poll(SEEN_OUT)).ran).toBe(true);
  });
  test("today's pass has not run: no reaction", async () => {
    expect((await harness({ pass: { ran: false, nextPass: SUN } }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("a bye (no game this week): never a run", async () => {
    expect((await harness({ active: [man("Chase Brown", "SF", "Out")] }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("a second man ruled out runs at once", async () => {
    const h = harness();
    await h.poll(SEEN_OUT);
    const r = await h.poll(SEEN_OUT + 90_000, { active: [brown(), man("Rico Dowdle", "WAS", "Out")] });
    expect(r.ran).toBe(true);
  });
  test("Questionable is not IR-eligible: no run", async () => {
    expect((await harness({ active: [brown("Questionable")] }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("the league's flags decide: Out without reserve_allow_out is no run", async () => {
    const strict = { settings: { ...fx.settings, reserve_allow_out: 0 }, roster_positions: [] } as unknown as League;
    expect((await harness({ league: strict }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("IR full: no run", async () => {
    expect((await harness({ reserveCount: 2 }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("frozen, drafting or waivers not live: no run", async () => {
    expect((await harness({ frozen: true }).poll(SEEN_OUT)).ran).toBe(false);
    expect((await harness({ draft: true }).poll(SEEN_OUT)).ran).toBe(false);
    expect((await harness({ live: false }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("schedule unreadable or empty: no run", async () => {
    expect((await harness({ games: null }).poll(SEEN_OUT)).ran).toBe(false);
    expect((await harness({ games: [] }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("Sleeper refused his stash this week: no run", async () => {
    expect((await harness({ refused: [fx.ids["Chase Brown"]] }).poll(SEEN_OUT)).ran).toBe(false);
  });
  test("a failed run is not marked, and is retried after 20 min, not at the next poll", async () => {
    const h = harness();
    h.fail();
    expect((await h.poll(SEEN_OUT)).code).toBe(1);
    expect((await h.poll(SEEN_OUT + 90_000)).ran).toBe(false);
    expect((await h.poll(SEEN_OUT + STASH_RETRY_MS - 1)).ran).toBe(false);
    h.succeed();
    expect((await h.poll(SEEN_OUT + STASH_RETRY_MS)).ran).toBe(true);
    expect((await h.poll(SEEN_OUT + STASH_RETRY_MS + 90_000)).ran).toBe(false);
  });
  test("a run that throws is retried after 20 min too", async () => {
    const h = harness();
    await expect(h.poll(SEEN_OUT, { run: async () => { throw new Error("spawn"); } })).rejects.toThrow("spawn");
    expect((await h.poll(SEEN_OUT + 90_000)).ran).toBe(false);
    expect((await h.poll(SEEN_OUT + STASH_RETRY_MS)).ran).toBe(true);
  });
});

describe("passFacts", () => {
  test("Brown: Saturday's pass ran 16:21Z, the next is Sunday 09:00 ET", () => {
    expect(passFacts(freeAgent, SEEN_OUT, SAT)).toEqual({ ran: true, nextPass: SUN });
  });
  test("Friday: the next pass is Saturday's", () => {
    expect(passFacts(freeAgent, at("2026-12-25T21:04:00Z"), FRI)).toEqual({ ran: true, nextPass: SAT });
  });
  test("10:00 ET with today's occurrence not yet handled: not run", () => {
    expect(passFacts(freeAgent, at("2026-12-26T15:00:00Z"), FRI).ran).toBe(false);
  });
  test("before 09:00 ET the next pass is today's", () => {
    expect(passFacts(freeAgent, at("2026-12-26T07:00:00Z"), FRI)).toEqual({ ran: true, nextPass: SAT });
  });
  test("across the November clock change the next pass is still 09:00 ET", () => {
    expect(passFacts(freeAgent, at("2026-10-31T20:00:00Z"), at("2026-10-31T13:00:00Z")).nextPass).toBe(at("2026-11-01T14:00:00Z"));
  });
});
