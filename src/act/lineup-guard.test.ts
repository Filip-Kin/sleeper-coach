import { describe, expect, test } from "bun:test";
import { planLineup, parseTeamKickoffs, overlayRosterStatus, lockedPlayerIds, kickoffCacheIsCurrent, readKickoffCache, cachedTeamKickoffs, loadReportedOut, REPORTED_OUT_PLAY_PROB } from "./lineup-guard.ts";
import { KICKOFF_CACHE } from "../paths.ts";
import { INJURY_PATH } from "../data/injury-report.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LineupPlayer } from "../analysis/lineup.ts";
import type { PlayersMap } from "../sleeper/types.ts";

const P = (playerId: string, position: string, points: number, injuryStatus: string | null = null, extra: Partial<LineupPlayer> & { team?: string } = {}): LineupPlayer =>
  ({ playerId, name: `P${playerId}`, position, points, injuryStatus, onBye: false, inactive: false, ...extra }) as LineupPlayer;

const SLOTS = ["QB", "RB", "RB", "WR", "FLEX", "K", "DEF"];
const roster = () => [
  P("q1", "QB", 20), P("q2", "QB", 15),
  P("r1", "RB", 14), P("r2", "RB", 12), P("r3", "RB", 9),
  P("w1", "WR", 13), P("w2", "WR", 10),
  P("k1", "K", 8), P("SEA", "DEF", 7),
];
const CURRENT = ["q1", "r1", "r2", "w1", "w2", "k1", "SEA"];

describe("planLineup swap margin", () => {
  const withQ2 = (pts: number) => roster().map((p) => (p.playerId === "q2" ? { ...p, points: pts } : p));
  test("an edge inside the margin leaves the incumbent in (Hurts 18.7, Prescott 18.8)", () => {
    const plan = planLineup(CURRENT, withQ2(20.1), SLOTS, new Set(), 1);
    expect(plan.changed).toBe(false);
    expect(plan.ids[0]).toBe("q1");
  });
  test("an edge past the margin swaps, and the label shows the real projection", () => {
    const plan = planLineup(CURRENT, withQ2(21.5), SLOTS, new Set(), 1);
    expect(plan.changed).toBe(true);
    expect(plan.ids[0]).toBe("q2");
    expect(plan.swaps[0]?.out).toBe("Pq1 20.0");
    expect(plan.swaps[0]?.in).toBe("Pq2 21.5");
  });
  test("an Out starter is replaced whatever the margin says", () => {
    const rs = roster().map((p) => (p.playerId === "r1" ? { ...p, injuryStatus: "Out" } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set(), 5);
    expect(plan.ids).not.toContain("r1");
    expect(plan.ids).toContain("r3");
  });
  test("a starter projected at zero gets no protection", () => {
    const rs = roster().map((p) => (p.playerId === "w2" ? { ...p, points: 0 } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set(), 1);
    expect(plan.ids).not.toContain("w2");
    expect(plan.ids).toContain("r3");
  });
  test("a forced swap does not drag a marginal one along with it", () => {
    const rs = withQ2(20.1).map((p) => (p.playerId === "r1" ? { ...p, injuryStatus: "Out" } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set(), 1);
    expect(plan.ids[0]).toBe("q1");
    expect(plan.ids).toContain("r3");
    expect(plan.swaps.length).toBe(1);
  });
  test("margin 0 is the old behaviour", () => {
    expect(planLineup(CURRENT, withQ2(20.1), SLOTS, new Set(), 0).ids[0]).toBe("q2");
  });
});

describe("planLineup", () => {
  test("optimal lineup already set means no change", () => {
    const plan = planLineup(CURRENT, roster(), SLOTS, new Set());
    expect(plan.changed).toBe(false);
    expect(plan.ids).toEqual(CURRENT);
  });

  test("a starter who goes Out is replaced by the best bench body", () => {
    const rs = roster().map((p) => (p.playerId === "r1" ? { ...p, injuryStatus: "Out" } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set());
    expect(plan.changed).toBe(true);
    expect(plan.ids).not.toContain("r1");
    expect(plan.ids).toContain("r3");
    expect(plan.swaps[0]?.why).toContain("Out");
  });

  test("a player back from Out who outscores his fill-in is restored", () => {
    // Site currently has r3 in for r1 (r1 was Out last lock); now r1 is healthy.
    const current = ["q1", "r3", "r2", "w1", "w2", "k1", "SEA"];
    const plan = planLineup(current, roster(), SLOTS, new Set());
    expect(plan.changed).toBe(true);
    expect(plan.ids).toContain("r1");
    expect(plan.ids).not.toContain("r3");
  });

  test("Questionable still starts", () => {
    const rs = roster().map((p) => (p.playerId === "r1" ? { ...p, injuryStatus: "Questionable" } : p));
    expect(planLineup(CURRENT, rs, SLOTS, new Set()).changed).toBe(false);
  });

  test("a locked Out starter stays; a locked bench player never comes in", () => {
    const rs = roster().map((p) => (p.playerId === "r1" ? { ...p, injuryStatus: "Out" } : p));
    // r1's game has kicked off, and so has r3's.
    const plan = planLineup(CURRENT, rs, SLOTS, new Set(["r1", "r3"]));
    expect(plan.changed).toBe(false);
    expect(plan.ids[1]).toBe("r1");
  });

  test("locked starter pinned while an unlocked slot still gets fixed", () => {
    const rs = roster().map((p) => (p.playerId === "w1" ? { ...p, injuryStatus: "Out" } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set(["q1"]));
    expect(plan.changed).toBe(true);
    expect(plan.ids[0]).toBe("q1");
    expect(plan.ids).not.toContain("w1");
    expect(plan.ids).toContain("r3"); // r3 fills FLEX, w2 moves to WR
  });

  test("permuting two like slots is not a change", () => {
    const slots = ["RB", "RB"];
    const plan = planLineup(["r2", "r1"], [P("r1", "RB", 14), P("r2", "RB", 12)], slots, new Set());
    expect(plan.changed).toBe(false);
  });

  test("an Out kicker with no replacement keeps his slot rather than emptying it", () => {
    const rs = roster().map((p) => (p.playerId === "k1" ? { ...p, injuryStatus: "Out" } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set());
    expect(plan.changed).toBe(false);
    expect(plan.ids[5]).toBe("k1");
    expect(plan.unfilled).toEqual(["K"]);
  });

  test("never empties a slot whose active occupant merely has no replacement", () => {
    // An Out kicker with nobody behind him stays put (see the test above); the
    // rule that matters is that an ACTIVE occupant is kept, not a phantom.
    const rs = roster().map((p) => (p.playerId === "SEA" ? { ...p, injuryStatus: "Out" } : p));
    const plan = planLineup(CURRENT, rs, SLOTS, new Set());
    expect(plan.ids[6]).toBe("SEA");
  });

  // R9. An occupant who is not on the active roster (dropped, traded, or parked
  // on IR while still listed as a starter) is a phantom, and a phantom is an
  // empty slot: fill it if we can, and write it empty if we cannot, because
  // Sleeper is already scoring it as empty.
  test("an occupant not in the active set is treated as an empty slot and filled", () => {
    const current = ["q1", "IRGUY", "r2", "w1", "w2", "k1", "SEA"];
    const plan = planLineup(current, roster(), SLOTS, new Set());
    expect(plan.changed).toBe(true);
    expect(plan.ids).not.toContain("IRGUY");
    expect(plan.ids[1]).toBe("r1");
  });
  test("a phantom with no replacement is written empty", () => {
    const rs = roster().filter((p) => p.playerId !== "SEA");
    const plan = planLineup(CURRENT, rs, SLOTS, new Set());
    expect(plan.changed).toBe(true);
    expect(plan.ids[6]).toBe("0");
  });
});

describe("parseTeamKickoffs", () => {
  test("maps both teams of each game to its kickoff", () => {
    const m = parseTeamKickoffs({ games: [{ startTime: 100, label: "CHI@CAR" }, { startTime: 200, label: "LAR@SF" }, { startTime: 0, label: "X@Y" }, { label: "bad" }] });
    expect(m.get("CHI")).toBe(100);
    expect(m.get("CAR")).toBe(100);
    expect(m.get("SF")).toBe(200);
    expect(m.size).toBe(4);
  });
  test("tolerates a missing cache", () => {
    expect(parseTeamKickoffs(null).size).toBe(0);
  });
});

describe("the kickoff cache is only trusted for the week it was built for", () => {
  // 2026-09-30: a week-4 cache on a week-5 Wednesday said every game had
  // kicked off. Every player pinned, every dropped player "on waivers".
  test("kickoffCacheIsCurrent wants an exact week match; no week is stale", () => {
    expect(kickoffCacheIsCurrent({ week: 5, games: [] }, 5)).toBe(true);
    expect(kickoffCacheIsCurrent({ week: 4, games: [] }, 5)).toBe(false);
    expect(kickoffCacheIsCurrent({ games: [] }, 5)).toBe(false);
    expect(kickoffCacheIsCurrent(null, 5)).toBe(false);
  });
  test("a stale file reads as no cache: empty map, nobody locked", async () => {
    mkdirSync(dirname(KICKOFF_CACHE), { recursive: true });
    const past = Date.now() - 3 * 86_400_000;
    writeFileSync(KICKOFF_CACHE, JSON.stringify({ week: 4, games: [{ startTime: past, label: "CHI@CAR" }] }));
    expect(await readKickoffCache(5)).toBeNull();
    expect((await cachedTeamKickoffs(5)).size).toBe(0);
    expect(lockedPlayerIds([{ playerId: "1", team: "CHI" }], await cachedTeamKickoffs(5), Date.now()).size).toBe(0);
    // The same file is the truth for its own week.
    expect((await cachedTeamKickoffs(4)).get("CHI")).toBe(past);
    rmSync(KICKOFF_CACHE, { force: true });
  });
});

describe("overlayRosterStatus", () => {
  const dump: PlayersMap = {
    "1": { player_id: "1", first_name: "A", last_name: "B", position: "WR", fantasy_positions: ["WR"], team: "GB", age: 1, years_exp: 1, status: "Active", injury_status: "Questionable", injury_notes: null, search_rank: 5 },
  };
  test("live null status beats the dump's stale Questionable", () => {
    const out = overlayRosterStatus(dump, { player_map: { "1": { player_id: "1", first_name: "A", last_name: "B", position: "WR", fantasy_positions: ["WR"], team: "GB", status: "Active", injury_status: null, news_updated: 1 } } });
    expect(out["1"]?.injury_status).toBeNull();
    expect(out["1"]?.search_rank).toBe(5); // dump fields kept
    expect(dump["1"]?.injury_status).toBe("Questionable"); // pure
  });
  test("a player missing from the dump is built from the map", () => {
    const out = overlayRosterStatus({}, { player_map: { "9": { player_id: "9", first_name: "New", last_name: "Guy", position: "RB", fantasy_positions: ["RB"], team: "DET", status: "Active", injury_status: "Out", news_updated: null } } });
    expect(out["9"]?.position).toBe("RB");
    expect(out["9"]?.full_name).toBe("New Guy");
    expect(out["9"]?.injury_status).toBe("Out");
  });
  test("no player_map means the dump is returned as is", () => {
    expect(overlayRosterStatus(dump, {})).toBe(dump);
  });
});

describe("lockedPlayerIds", () => {
  const cands = [
    { playerId: "a", team: "SF" },   // Thursday, already played
    { playerId: "b", team: "CAR" },  // Sunday
    { playerId: "c", team: "ZZZ" },  // no cached kickoff
  ];
  const kick = new Map([["SF", 1_000], ["CAR", 5_000]]);
  test("only players whose game has kicked off are locked", () => {
    const l = lockedPlayerIds(cands, kick, 2_000);
    expect([...l]).toEqual(["a"]);
  });
  test("a team with no cached kickoff is treated as unlocked", () => {
    expect(lockedPlayerIds(cands, kick, 9_999).has("c")).toBe(false);
  });
  test("nothing is locked before the first kickoff", () => {
    expect(lockedPlayerIds(cands, kick, 500).size).toBe(0);
  });
});

// The case the scheduled locks used to get wrong. A Thursday player banks his
// points, then gets an injury tag on Friday. The 11:00 Sunday lock must not
// try to bench him, because Sleeper will not move him and the points are real.
describe("a player who already played is never benched by a later solve", () => {
  const SLOTS = ["QB", "RB", "RB", "WR", "K", "DEF"];
  const roster = [
    P("q1", "QB", 20), P("thu", "RB", 19.6, "Out", { team: "SF" }),
    P("r1", "RB", 17), P("r2", "RB", 15), P("w1", "WR", 13),
    P("k1", "K", 8), P("SEA", "DEF", 7),
  ];
  const current = ["q1", "thu", "r1", "w1", "k1", "SEA"];
  test("unlocked, the solver would bench the Out player", () => {
    const plan = planLineup(current, roster, SLOTS, new Set());
    expect(plan.ids).not.toContain("thu");
  });
  test("locked, he keeps his slot and his points", () => {
    const plan = planLineup(current, roster, SLOTS, new Set(["thu"]));
    expect(plan.ids[1]).toBe("thu");
    expect(plan.changed).toBe(false);
  });
});

// 2026-10-04, week 4. Washington played in London at 09:30 ET. Mike Evans
// (Questionable, ribs) played at 16:25 ET, and the 49ers' inactives were due
// at about 14:55. Every bench player who could take his slot kicked off before
// that, so a late scratch would have scored zero with nobody left to bring in.
// The guard had Evans (14.0) over Croskey-Merritt (13.3) and the review moved
// it by hand eleven minutes before the London kickoff.
describe("a Questionable starter whose replacements lock before his inactives are known", () => {
  const SLOTS = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF"];
  const T = (iso: string) => Date.parse(iso);
  const LONDON = T("2026-10-04T13:30:00Z"), EARLY = T("2026-10-04T17:00:00Z"), LATE = T("2026-10-04T20:25:00Z");
  const kickoffs = new Map<string, number>([
    ["WAS", LONDON], ["IND", LONDON], ["DAL", EARLY], ["KC", LATE], ["SF", LATE], ["HOU", EARLY], ["PHI", EARLY],
    ["DET", T("2026-10-05T00:20:00Z")], ["CIN", EARLY], ["BAL", EARLY], ["SEA", LATE],
  ]);
  const week4 = (evans = 14.04, evansStatus: string | null = "Questionable") => [
    P("dak", "QB", 18.3, null, { team: "DAL" }), P("hurts", "QB", 16.56, null, { team: "PHI" }),
    P("walker", "RB", 19.9, null, { team: "KC" }), P("cmc", "RB", 18.8, null, { team: "SF" }),
    P("brown", "RB", 17.4, null, { team: "CIN" }), P("jcm", "RB", 13.32, null, { team: "WAS" }),
    P("collins", "WR", 18.6, null, { team: "HOU" }), P("evans", "WR", evans, evansStatus, { team: "SF" }),
    P("downs", "WR", 13.84, null, { team: "IND" }), P("smith", "WR", 12, "Out", { team: "PHI" }),
    P("laporta", "TE", 11.3, null, { team: "DET" }), P("andrews", "TE", 9.77, null, { team: "BAL" }),
    P("bates", "K", 7.7, null, { team: "DET" }), P("SEA", "DEF", 8.8, null, { team: "SEA" }),
  ];
  const CURRENT = ["dak", "walker", "cmc", "collins", "evans", "laporta", "brown", "downs", "bates", "SEA"];
  const at = (iso: string) => ({ kickoffs, now: T(iso) });

  test("without kickoff knowledge the plan is the old one: Evans starts", () => {
    expect(planLineup(CURRENT, week4(), SLOTS, new Set()).changed).toBe(false);
  });
  test("twenty minutes before the London kickoff, Croskey-Merritt takes the slot", () => {
    const plan = planLineup(CURRENT, week4(), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z"));
    expect(plan.changed).toBe(true);
    expect(plan.ids).toContain("jcm");
    expect(plan.ids).not.toContain("evans");
    expect(plan.ids.filter((id) => id !== "0").length).toBe(10);
    expect(plan.swaps.some((s) => /Questionable/.test(s.why))).toBe(true);
  });
  test("the next poll leaves that lineup alone", () => {
    const first = planLineup(CURRENT, week4(), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z"));
    expect(planLineup(first.ids, week4(), SLOTS, new Set(), 1, at("2026-10-04T13:12:00Z")).changed).toBe(false);
  });
  test("after the lock it stays, and Evans cleared does not undo it", () => {
    const first = planLineup(CURRENT, week4(), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z"));
    const locked = new Set(["jcm", "downs"]);
    expect(planLineup(first.ids, week4(14.04, null), SLOTS, locked, 1, at("2026-10-04T13:40:00Z")).changed).toBe(false);
  });
  test("hours before anything locks, nothing is decided yet", () => {
    expect(planLineup(CURRENT, week4(), SLOTS, new Set(), 1, at("2026-10-04T11:00:00Z")).changed).toBe(false);
  });
  test("a healthy Evans is not touched", () => {
    expect(planLineup(CURRENT, week4(14.04, null), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z")).changed).toBe(false);
  });
  test("a Questionable star still starts over a much weaker early body", () => {
    expect(planLineup(CURRENT, week4(20), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z")).changed).toBe(false);
  });
  test("a replacement who is still unlocked when the inactives land is the hedge, so Evans starts", () => {
    const late = new Map(kickoffs); late.set("WAS", LATE); late.set("IND", LATE);
    // Nothing locks in the next half hour, and Croskey-Merritt is there at 14:55.
    expect(planLineup(CURRENT, week4(), SLOTS, new Set(), 1, { kickoffs: late, now: T("2026-10-04T16:40:00Z") }).changed).toBe(false);
  });
  test("a later fallback counts toward his expected score", () => {
    // Andrews (9.77) in the late window: 0.75 x 14.04 + 0.25 x 9.77 + 1 = 13.97, over 13.32.
    const k = new Map(kickoffs); k.set("BAL", LATE);
    const plan = planLineup(CURRENT, week4(), SLOTS, new Set(), 1, { kickoffs: k, now: T("2026-10-04T13:10:00Z") });
    // Same ten starters, and no write that only trades the WR and FLEX seats.
    expect(plan.changed).toBe(false);
    expect(plan.ids).toEqual(CURRENT);
  });
  // Reviewer's replay: LaPorta Questionable on Sunday night, Andrews at 13:00.
  // Croskey-Merritt's London lock decides nothing about the TE seat, and the
  // first version benched LaPorta at 09:00, put him back at 09:30 and benched
  // him again at 12:30.
  test("a lock that cannot take his seat decides nothing; only the locking player may come in", () => {
    const rs = () => week4(14.04, null).map((p) => (p.playerId === "laporta" ? { ...p, injuryStatus: "Questionable" } : p));
    let cur = CURRENT, writes = 0;
    for (let t = T("2026-10-04T12:00:00Z"); t <= T("2026-10-04T16:45:00Z"); t += 90_000) {
      const locked = lockedPlayerIds(rs() as never, kickoffs, t);
      const plan = planLineup(cur, rs(), SLOTS, locked, 1, { kickoffs, now: t });
      if (plan.changed) { writes++; cur = plan.ids; }
      if (t < T("2026-10-04T16:30:00Z")) expect(cur).toContain("laporta");
    }
    // One decision, in Andrews's own window, and it holds.
    expect(writes).toBe(1);
    expect(cur).toContain("andrews");
  });
  test("polled across the whole day, the Evans decision is one write", () => {
    let cur = CURRENT, writes = 0;
    for (let t = T("2026-10-04T12:00:00Z"); t <= T("2026-10-04T20:20:00Z"); t += 90_000) {
      const plan = planLineup(cur, week4(), SLOTS, lockedPlayerIds(week4() as never, kickoffs, t), 1, { kickoffs, now: t });
      if (plan.changed) { writes++; cur = plan.ids; }
    }
    expect(writes).toBe(1);
    expect(cur).toContain("jcm");
  });
  test("a Questionable replacement is not a hedge for a Questionable starter", () => {
    const slots = ["WR"];
    const k = new Map([["AAA", LATE], ["BBB", EARLY], ["CCC", LONDON]]);
    const rs = [P("x", "WR", 14, "Questionable", { team: "AAA" }), P("y", "WR", 12, "Questionable", { team: "BBB" }), P("e", "WR", 9, null, { team: "CCC" })];
    const plan = planLineup(["x"], rs, slots, new Set(), 1, { kickoffs: k, now: T("2026-10-04T13:10:00Z") });
    expect(plan.ids).not.toContain("y");
  });
  test("a stale Questionable on the projection row does not hedge a player the live roster calls healthy", () => {
    const plan = planLineup(CURRENT, week4(), SLOTS, new Set(), 1, { ...at("2026-10-04T13:10:00Z"), questionable: new Set<string>() });
    expect(plan.changed).toBe(false);
  });
  test("with no later fallback the same numbers bench him", () => {
    const plan = planLineup(CURRENT, week4(), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z"));
    expect(plan.swaps.map((s) => s.why).join(" ")).toContain("expected 10.5");
  });
  test("same kickoff window: the guard can still react to the inactives, so no hedge", () => {
    const k = new Map(kickoffs); k.set("SF", LONDON);
    expect(planLineup(CURRENT, week4(), SLOTS, new Set(), 1, { kickoffs: k, now: T("2026-10-04T13:10:00Z") }).changed).toBe(false);
  });
  test("a Thursday body is not started over a player Questionable for Sunday", () => {
    const k = new Map(kickoffs); k.set("WAS", T("2026-10-02T00:15:00Z")); k.set("IND", T("2026-10-02T00:15:00Z"));
    expect(planLineup(CURRENT, week4(), SLOTS, new Set(), 1, { kickoffs: k, now: T("2026-10-02T00:00:00Z") }).changed).toBe(false);
  });
  test("a Questionable player on the bench is not brought in at full value over a sure starter", () => {
    const cur = ["dak", "walker", "cmc", "collins", "downs", "laporta", "brown", "jcm", "bates", "SEA"];
    expect(planLineup(cur, week4(15.5), SLOTS, new Set(), 1, at("2026-10-04T13:10:00Z")).changed).toBe(false);
  });
});

describe("a table with no numbers is no basis for a lineup (2026-10-07 05:15 ET)", () => {
  // The site that morning: Prescott, McCaffrey, Brown, Collins, Evans, LaPorta, Smith, Harvey, Bates, SEA.
  const SLOTS10 = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF"];
  const SITE = ["3294", "4034", "9224", "7569", "2216", "10859", "7525", "12489", "11539", "SEA"];
  const morning = (pts: (id: string) => number) => [
    P("3294", "QB", pts("3294")), P("4034", "RB", pts("4034")), P("9224", "RB", pts("9224")),
    P("7569", "WR", pts("7569")), P("2216", "WR", pts("2216")), P("10859", "TE", pts("10859")),
    P("7525", "WR", pts("7525")), P("12489", "RB", pts("12489")), P("11539", "K", pts("11539")), P("SEA", "DEF", pts("SEA")),
    P("12533", "RB", pts("12533")), P("7021", "RB", pts("7021")), P("9500", "WR", pts("9500")), P("7568", "QB", pts("7568")),
  ];
  const REAL: Record<string, number> = { "3294": 19.5, "4034": 18.1, "9224": 17.6, "7569": 16.6, "2216": 13.6, "10859": 12.9, "7525": 12.5, "12489": 11.7, "11539": 8.3, SEA: 6.4, "12533": 9.1, "7021": 10.2, "9500": 10.5, "7568": 17.2 };
  test("every player at zero: the lineup is held, nothing is written", () => {
    const plan = planLineup(SITE, morning(() => 0), SLOTS10, new Set(), 1);
    expect(plan.changed).toBe(false);
    expect(plan.ids).toEqual(SITE);
    expect(plan.hold).toMatch(/no projection/);
    expect(plan.swaps).toEqual([]);
  });
  test("the real table that replaced it makes the usual plan (nothing to change, no hold)", () => {
    const plan = planLineup(SITE, morning((id) => REAL[id] ?? 0), SLOTS10, new Set(), 1);
    expect(plan.changed).toBe(false);
    expect(plan.hold).toBeUndefined();
  });
  test("one starter at zero in a real table is the feed's word that he sits: replaced, as Collins (09-25) and Smith (10-01) were", () => {
    const plan = planLineup(SITE, morning((id) => (id === "9224" ? 0 : REAL[id] ?? 0)), SLOTS10, new Set(), 1);
    expect(plan.changed).toBe(true);
    expect(plan.hold).toBeUndefined();
    expect(plan.ids).not.toContain("9224");
    expect(plan.ids).toContain("9500");
  });
});

describe("planLineup: the same ten men in other slots is the same lineup", () => {
  // Replay of 2026-10-30 13:33 ET (week 8). The 13:02 write set Robinson at
  // WR2 and Godwin at FLEX; the next poll solved Godwin to WR2 and Robinson
  // to FLEX, same ten men, and wrote it with an empty swap list. The 10-28
  // 03:09 write was the same churn (Smith/Godwin). A WR scores the same in
  // WR or FLEX, so the write mutated the roster for nothing.
  const SLOTS10 = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF"];
  const week8 = () => [
    P("3294", "QB", 19.8), P("8151", "RB", 14.1), P("9224", "RB", 13.9),
    P("2449", "WR", 12.0), P("8126", "WR", 10.4), P("4037", "WR", 10.5), P("5947", "WR", 9.1),
    P("10859", "TE", 9.0), P("7839", "K", 8.0), P("SEA", "DEF", 7.0),
    P("7525", "WR", 0, "Out"), P("12489", "RB", 0, "Out"),
  ];
  const SITE = ["3294", "8151", "9224", "2449", "8126", "10859", "5947", "4037", "7839", "SEA"];
  test("WR/FLEX permutation of the site's men is no write, the site's slots are kept", () => {
    const plan = planLineup(SITE, week8(), SLOTS10, new Set());
    expect(plan.changed).toBe(false);
    expect(plan.swaps).toEqual([]);
    expect(plan.ids).toEqual(SITE);
  });
  test("the same permutation with the solver's own order on the site is no write either", () => {
    const solved = ["3294", "8151", "9224", "2449", "4037", "10859", "8126", "5947", "7839", "SEA"];
    const plan = planLineup(solved, week8(), SLOTS10, new Set());
    expect(plan.changed).toBe(false);
    expect(plan.ids).toEqual(solved);
  });
  test("a genuine swap among the same slots still writes, with its swap listed", () => {
    const rs = week8().map((p) => (p.playerId === "7525" ? { ...p, points: 15.0, injuryStatus: null } : p));
    const plan = planLineup(SITE, rs, SLOTS10, new Set());
    expect(plan.changed).toBe(true);
    expect(plan.swaps.length).toBe(1);
    expect(plan.ids).toContain("7525");
    expect(plan.ids).not.toContain("5947");
  });
  test("a phantom occupant with a body on the bench is still a change even when the other nine match", () => {
    // Meyers off the active roster, Smith healthy on the bench: Smith comes in.
    const rs = week8().filter((p) => p.playerId !== "5947").map((p) => (p.playerId === "7525" ? { ...p, points: 8.0, injuryStatus: null } : p));
    const plan = planLineup(SITE, rs, SLOTS10, new Set());
    expect(plan.changed).toBe(true);
    expect(plan.ids).not.toContain("5947");
    expect(plan.ids).toContain("7525");
    expect(plan.swaps.map((s) => s.why)).toEqual(["not on the active roster"]);
  });
});

// #region a starter our own injury report rules out
// Week 16, 2026-12-24: Sleeper cleared Evans's Out at the week roll (status
// blank) while our report had him back in week 17. Smith and Collins locked on
// the bench at 20:15, and Friday's Out left only Douglas.
describe("planLineup: a blank-status starter our injury report rules out", () => {
  const T = (s: string) => Date.parse(s);
  const SLOTS10 = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF"];
  const SITE = ["4046", "8151", "4034", "11635", "2216", "10859", "9224", "13345", "7839", "PIT"];
  const SUN = 1798394400000, SUN_LATE = 1798406700000, THU = 1798161300000;
  const kickoffs = new Map([
    ["TB", SUN], ["ATL", SUN], ["LAC", SUN], ["MIA", SUN], ["CAR", SUN], ["PIT", SUN],
    ["SF", SUN_LATE], ["KC", SUN_LATE], ["HOU", THU], ["PHI", THU],
    ["BUF", 1798234200000], ["DEN", 1798234200000], ["CIN", 1798320600000], ["IND", 1798320600000],
    ["NYG", 1798506900000], ["DET", 1798506900000],
  ]);
  const M = (id: string, pos: string, team: string, pts: number, inj: string | null = null) => P(id, pos, pts, inj, { team });
  const week16 = (evans: string | null = null) => [
    M("4046", "QB", "KC", 17.56), M("8151", "RB", "KC", 19.04), M("4034", "RB", "SF", 18.95),
    M("11635", "WR", "LAC", 14.44), M("2216", "WR", "SF", 14.17, evans), M("10859", "TE", "DET", 10.78),
    M("9224", "RB", "CIN", 14.03), M("13345", "RB", "DEN", 14.0), M("7839", "K", "CIN", 10.65), M("PIT", "DEF", "PIT", 6.58),
    M("7525", "WR", "PHI", 12.5), M("7569", "WR", "HOU", 13.4), M("13296", "WR", "MIA", 11.9),
  ];
  const NOW = T("2026-12-25T00:45:00Z"); // Thu 19:45 ET
  const out = new Map([["2216", 17]]);
  const plan16 = (now = NOW, evans: string | null = null, reportedOut: Map<string, number> | undefined = out) =>
    planLineup(SITE, week16(evans), SLOTS10, lockedPlayerIds(week16() as never, kickoffs, now), 1, { kickoffs, now, reportedOut, questionable: new Set(evans === "Questionable" ? ["2216"] : []) });

  test("the real case: Collins comes in for Evans before he locks, and the reason names the report", () => {
    const plan = plan16();
    expect(plan.changed).toBe(true);
    expect(plan.ids).toContain("7569");
    expect(plan.ids).not.toContain("2216");
    expect(plan.ids).not.toContain("7525");
    expect(plan.swaps).toEqual([{ slot: "WR", out: "P2216 14.2", in: "P7569 13.4", why: "injury report: back week 17; no better replacement is left once P7525 locks" }]);
  });
  test("the next polls and the lock leave it alone", () => {
    let cur = SITE, writes = 0;
    for (let t = NOW; t <= T("2026-12-25T02:00:00Z"); t += 90_000) {
      const plan = planLineup(cur, week16(), SLOTS10, lockedPlayerIds(week16() as never, kickoffs, t), 1, { kickoffs, now: t, reportedOut: out });
      if (plan.changed) { writes++; cur = plan.ids; }
    }
    expect(writes).toBe(1);
    expect(cur).toContain("7569");
  });
  test("no report, reportedOut absent or empty: today's plan, Evans stays", () => {
    expect(planLineup(SITE, week16(), SLOTS10, new Set(), 1, { kickoffs, now: NOW }).changed).toBe(false);
    expect(plan16(NOW, null, new Map()).changed).toBe(false);
    expect(plan16(NOW, null, new Map([["7525", 17]])).changed).toBe(false);
  });
  test("no alternative about to lock (Thu 12:00 ET): nothing is decided", () => {
    expect(plan16(T("2026-12-24T17:00:00Z")).changed).toBe(false);
  });
  test("a Questionable tag 68 h from his kickoff does not switch the report off", () => {
    const plan = plan16(NOW, "Questionable");
    expect(plan.ids).toContain("7569");
    expect(plan.ids).not.toContain("2216");
    expect(plan.swaps.map((s) => s.why).join(" ")).toContain("injury report: back week 17");
  });
  test("inside 36 h of his kickoff the tag outranks the report: the Questionable path's plan", () => {
    const near = new Map(kickoffs).set("SF", NOW + 20 * 3_600_000);
    const run = (reportedOut: Map<string, number>) =>
      planLineup(SITE, week16("Questionable"), SLOTS10, lockedPlayerIds(week16() as never, near, NOW), 1, { kickoffs: near, now: NOW, reportedOut, questionable: new Set(["2216"]) });
    expect(run(out)).toEqual(run(new Map()));
    expect(run(out).changed).toBe(false);
  });

  // The defect file's shape: A blank status, B locks in 30 minutes, C Sunday.
  const shape = (b: number) => [M("A", "WR", "SF", 14.2), M("B", "WR", "PHI", b), M("C", "WR", "MIA", 11.9)];
  const planShape = (b: number) => planLineup(["A"], shape(b), ["WR"], new Set(), 1, { kickoffs, now: NOW, reportedOut: new Map([["A", 17]]) });
  test("the healthy man about to lock starts", () => {
    expect(planShape(12.5).ids).toEqual(["B"]);
  });
  // He is valued at a small chance of playing, not none: a report is wrong now
  // and then, and with no later cover a small body must not replace him.
  const alone = (b: number) => planLineup(["A"], [M("A", "WR", "SF", 14.2), M("B", "WR", "PHI", b)], ["WR"], new Set(), 1, { kickoffs, now: NOW, reportedOut: new Map([["A", 17]]) });
  test("no later cover: a 2.0 body does not take his seat, a 9.0 body does", () => {
    expect(REPORTED_OUT_PLAY_PROB).toBe(0.15);
    expect(alone(2.0).changed).toBe(false);
    expect(alone(9.0).ids).toEqual(["B"]);
  });
  test("a locking man below the later fallback does not displace him: no write", () => {
    expect(planShape(11.0).changed).toBe(false);
  });

  // A man our report rules out is no body in the hedge: not the replacement,
  // not the fallback, not a pick of the re-solve.
  const solo = (rs: ReturnType<typeof M>[], reportedOut: Map<string, number | null>, extra: { questionable?: Set<string>; week?: number } = {}) =>
    planLineup(["A"], rs, ["WR"], new Set(), 1, { kickoffs, now: NOW, reportedOut, ...extra });
  test("a reported-out man about to lock does not come in: the healthy one does", () => {
    const rs = [M("A", "WR", "SF", 14.2), M("C", "WR", "PHI", 12.5), M("B", "WR", "HOU", 12.0), M("D", "WR", "MIA", 11.0)];
    expect(solo(rs, new Map([["A", 17], ["C", 17]])).ids).toEqual(["B"]);
  });
  test("the only man about to lock is reported out too: no write", () => {
    expect(solo([M("A", "WR", "SF", 14.2), M("C", "WR", "PHI", 12.5)], new Map([["A", 17], ["C", 17]])).changed).toBe(false);
  });
  test("a reported-out man kicking off later is no pick of the re-solve", () => {
    const rs = [M("A", "WR", "SF", 14.2), M("B", "WR", "PHI", 11.0), M("C", "WR", "MIA", 11.9)];
    expect(solo(rs, new Map([["A", 17], ["C", 18]])).ids).toEqual(["B"]);
  });
  test("a stale row Questionable the live roster does not carry takes the report path", () => {
    const rs = [M("A", "WR", "SF", 14.2, "Questionable"), M("B", "WR", "PHI", 12.5), M("C", "WR", "MIA", 11.9)];
    const plan = solo(rs, new Map([["A", 17]]), { questionable: new Set() });
    expect(plan.ids).toEqual(["B"]);
    expect(plan.swaps[0]?.why).toBe("injury report: back week 17; no better replacement is left once PB locks");
  });
  test("no return week, only out this week: the reason says so", () => {
    const rs = [M("A", "WR", "SF", 14.2), M("B", "WR", "PHI", 12.5), M("C", "WR", "MIA", 11.9)];
    const plan = solo(rs, new Map([["A", null]]), { week: 16 });
    expect(plan.ids).toEqual(["B"]);
    expect(plan.swaps[0]?.why).toBe("injury report: out week 16; no better replacement is left once PB locks");
  });
});
// #endregion

// #region the store the writers read
describe("loadReportedOut: an unusable store changes nothing", () => {
  const NOW = Date.parse("2026-12-25T00:45:00Z");
  const scratch = () => { expect(INJURY_PATH).toContain("sleeper-coach-test"); mkdirSync(dirname(INJURY_PATH), { recursive: true }); rmSync(INJURY_PATH, { force: true }); };
  test("missing file", async () => {
    scratch();
    expect((await loadReportedOut(16, NOW)).size).toBe(0);
  });
  test("corrupt file, or one with no usable reports", async () => {
    for (const body of ["{not json", "{}", '{"reports":{"2216":null}}']) {
      scratch();
      writeFileSync(INJURY_PATH, body);
      expect((await loadReportedOut(16, NOW)).size).toBe(0);
    }
    rmSync(INJURY_PATH, { force: true });
  });
  test("a good file is read", async () => {
    scratch();
    writeFileSync(INJURY_PATH, JSON.stringify({ reports: { "2216": { returnWeek: 17, confidence: "medium", seasonOver: false, researchedAt: "2026-12-24T12:06:00Z" } } }));
    expect([...(await loadReportedOut(16, NOW))]).toEqual([["2216", 17]]);
    rmSync(INJURY_PATH, { force: true });
  });
});
// #endregion
