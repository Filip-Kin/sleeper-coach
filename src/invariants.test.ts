import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { evaluateInvariants, runInvariants, alertDue, lastInvariantAlert, markInvariantAlert, GUARD_LOOK_MAX_AGE_MS, type InvariantInput, type InvariantCheck } from "./invariants.ts";
import { breakerState } from "./killswitch.ts";
import { HOLD_SLACK_MS } from "./act/reserve-reconcile.ts";
import { buildRosterView } from "./analysis/roster-view.ts";
import type { League, Roster } from "./sleeper/types.ts";
import type { Job } from "./schedule.ts";
import { DAILY_LIMIT } from "./analysis/drop-guard.ts";

// Real league shape: 10 starters, 6 bench, 2 IR in settings only.
const POSITIONS = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF", "BN", "BN", "BN", "BN", "BN", "BN"];
const S = { reserve_slots: 2, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_cov: 1, reserve_allow_doubtful: 0, reserve_allow_na: 0, reserve_allow_dnr: 0, trade_deadline: 11, waiver_type: 0 } as unknown as League["settings"];
const LEAGUE = { league_id: "L", name: "t", season: "2026", status: "in_season", total_rosters: 8, draft_id: "D", previous_league_id: null, scoring_settings: {}, roster_positions: POSITIONS, settings: S } as League;
const STATE = { season: "2026", season_type: "regular", week: 3, display_week: 3 };
const NOW = Date.UTC(2026, 8, 23, 15, 0, 0); // Wed 2026-09-23 11:00 ET

const POS_OF = ["QB", "RB", "RB", "WR", "WR", "TE", "RB", "WR", "K", "DEF", "WR", "RB", "TE", "QB", "WR", "RB"];
const mini = (id: string, pos: string, injury: string | null) => ({ player_id: id, first_name: "P", last_name: id, position: pos, fantasy_positions: [pos], team: "HOU", status: "Active", injury_status: injury, news_updated: null });

function roster(opts: { n?: number; reserve?: string[]; starters?: string[]; injuries?: Record<string, string> } = {}): Roster {
  const n = opts.n ?? 16;
  const ids = Array.from({ length: n }, (_, i) => `p${i}`);
  const reserve = opts.reserve ?? [];
  const active = ids.filter((id) => !reserve.includes(id));
  return {
    roster_id: 3, owner_id: "u", players: ids, starters: opts.starters ?? active.slice(0, 10), reserve: reserve.length ? reserve : null, keepers: null,
    settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 },
    player_map: Object.fromEntries(ids.map((id, i) => [id, mini(id, POS_OF[i] ?? "WR", opts.injuries?.[id] ?? null)])),
  };
}

const JOBS_FIXTURE: Job[] = [
  { name: "daily-9", dow: -1, hour: 9, minute: 0, maxLateMs: 60 * 60 * 1000, why: "t" },
  { name: "sun-11", dow: 0, hour: 11, minute: 0, maxLateMs: 2 * 60 * 60 * 1000, why: "t" },
];

function input(over: Partial<InvariantInput> = {}, r: Roster = roster()): InvariantInput {
  const occDaily = Date.UTC(2026, 8, 23, 13, 0, 0); // today 09:00 ET
  const occSun = Date.UTC(2026, 8, 20, 15, 0, 0); // Sun 11:00 ET
  return {
    db: new Database(":memory:"),
    league: LEAGUE, rosters: [r], state: STATE, view: buildRosterView(r),
    token: { kind: "ok", expMs: NOW + 200 * 86_400_000 },
    pendingClaims: { count: 0, adds: [] },
    outstandingOffers: [], proposalsDb: [],
    scheduledRuns: { "daily-9": occDaily, "sun-11": occSun },
    kickoffs: [],
    dropHistory: [], alertsLastHour: 0, now: NOW, jobs: JOBS_FIXTURE,
    ...over,
  };
}
const byName = (checks: InvariantCheck[]): Record<string, InvariantCheck> => Object.fromEntries(checks.map((c) => [c.name, c]));

describe("a healthy world passes every invariant", () => {
  test("all ten ok", () => {
    const c = evaluateInvariants(input());
    expect(c.length).toBe(10);
    expect(c.filter((x) => !x.ok).map((x) => x.name)).toEqual([]);
  });
});

describe("roster-legal", () => {
  test("over cap fails", () => {
    const r = roster({ n: 17 });
    expect(byName(evaluateInvariants(input({}, r)))["roster-legal"]!.ok).toBe(false);
    expect(byName(evaluateInvariants(input({}, r)))["roster-legal"]!.detail).toContain("over the 16-man cap");
  });
  test("IR does not count toward the cap", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Out" } });
    expect(byName(evaluateInvariants(input({}, r)))["roster-legal"]!.ok).toBe(true);
  });
  test("a healed man on IR fails", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Questionable" } });
    const c = byName(evaluateInvariants(input({}, r)))["roster-legal"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("no longer IR-eligible: P p16");
  });
  test("a stale IR the reconciler holds for his final injury report (2026-10-14) is said, not paged, until the hold ends", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Questionable" } });
    const held = byName(evaluateInvariants(input({ reserveHold: { playerId: "p16", name: "P p16", until: NOW + 3_600_000 } }, r)))["roster-legal"]!;
    expect(held.ok).toBe(true);
    expect(held.detail).toContain("P p16 stale on IR, cut held for his final injury report until");
    const past = byName(evaluateInvariants(input({ reserveHold: { playerId: "p16", name: "P p16", until: NOW - HOLD_SLACK_MS - 1 } }, r)))["roster-legal"]!;
    expect(past.ok).toBe(false);
    expect(past.detail).toContain("no longer IR-eligible: P p16");
    const slack = byName(evaluateInvariants(input({ reserveHold: { playerId: "p16", name: "P p16", until: NOW - 1 } }, r)))["roster-legal"]!;
    expect(slack.ok).toBe(true);
    expect(slack.detail).toContain("P p16 stale on IR, his final-report hold ended");
    expect(slack.detail).toContain("the reconciler's next look records the move");
    const other = byName(evaluateInvariants(input({ reserveHold: { playerId: "p9", name: "P p9", until: NOW + 3_600_000 } }, r)))["roster-legal"]!;
    expect(other.ok).toBe(false);
  });
  test("a stale IR during a game in progress (2026-11-25: Sleeper locks reserve) is said, not paged, until just past the reconciler's next look", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Questionable" } });
    const locked = byName(evaluateInvariants(input({ reserveHold: { playerId: "p16", name: "P p16", until: NOW + 15 * 60_000, why: "lock" } }, r)))["roster-legal"]!;
    expect(locked.ok).toBe(true);
    expect(locked.detail).toContain("P p16 stale on IR, a game is in progress and Sleeper locks reserve");
    expect(locked.detail).not.toContain("final injury report");
    const lifted = byName(evaluateInvariants(input({ reserveHold: { playerId: "p16", name: "P p16", until: NOW - 1, why: "lock" } }, r)))["roster-legal"]!;
    expect(lifted.ok).toBe(false);
    expect(lifted.detail).toContain("no longer IR-eligible: P p16");
  });
  test("a stale IR waiting for a pending claim to process (2026-12-09) is said, not paged, while the reconciler's next look plus slack is ahead, however far the deadline", () => {
    const r = roster({ n: 16, reserve: ["p15"], injuries: { p15: "Questionable" } });
    const deadline = NOW + 3 * 86_400_000;
    const wait = { playerId: "p15", name: "P p15", until: NOW + 10 * 60_000, deadline, why: "claim" as const, claims: ["Zach Charbonnet"] };
    const held = byName(evaluateInvariants(input({ reserveHold: wait, pendingClaims: { count: 1, adds: ["9753"] } }, r)));
    expect(held["roster-legal"]!.ok).toBe(true);
    expect(held["roster-legal"]!.detail).toContain("P p15 stale on IR, waits for the pending claim for Zach Charbonnet to process (to Sat Sep 26");
    expect(held["roster-legal"]!.detail).toContain("at the latest); the reconciler looks again by");
    expect(held["roster-legal"]!.detail).not.toContain("final injury report");
    // The held claim keeps its seat: fifteen active, one open slot, one claim.
    expect(held["claim-slots"]!.ok).toBe(true);
    const noNames = byName(evaluateInvariants(input({ reserveHold: { ...wait, claims: undefined } }, r)))["roster-legal"]!;
    expect(noNames.detail).toContain("waits for a pending claim to process");
    // The look is overdue but inside the slack (the window between the claim processing and the next look): ok.
    const slack = byName(evaluateInvariants(input({ reserveHold: { ...wait, until: NOW - 1 } }, r)))["roster-legal"]!;
    expect(slack.ok).toBe(true);
    // Past the slack the reconciler has stopped looking: a fault, the deadline days ahead or not.
    const past = byName(evaluateInvariants(input({ reserveHold: { ...wait, until: NOW - HOLD_SLACK_MS - 1 } }, r)))["roster-legal"]!;
    expect(past.ok).toBe(false);
    expect(past.detail).toContain("no longer IR-eligible: P p15");
  });
  test("a stale IR whose activation is recorded for a second look (2026-10-15) is said, not paged, while the intent lives", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Questionable", p13: "Out" } });
    const open = byName(evaluateInvariants(input({ reserveIntents: [{ playerId: "p16", firstSeen: NOW - 8 * 60_000 }] }, r)))["roster-legal"]!;
    expect(open.ok).toBe(true);
    expect(open.detail).toContain("P p16 stale on IR, his activation recorded");
    expect(open.detail).toContain("confirming on a second look");
    // Past the store's life the intent is forgotten and the fault is real.
    const old = byName(evaluateInvariants(input({ reserveIntents: [{ playerId: "p16", firstSeen: NOW - 6 * 3_600_000 - 1 }] }, r)))["roster-legal"]!;
    expect(old.ok).toBe(false);
    expect(old.detail).toContain("no longer IR-eligible: P p16");
    // An intent about another man says nothing about this one.
    const other = byName(evaluateInvariants(input({ reserveIntents: [{ playerId: "p9", firstSeen: NOW - 8 * 60_000 }] }, r)))["roster-legal"]!;
    expect(other.ok).toBe(false);
    expect(other.detail).toContain("no longer IR-eligible: P p16");
  });
});

describe("starter-on-reserve", () => {
  test("an IR player in the starters fails", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Out" } });
    r.starters = ["p16", ...r.starters!.slice(1)];
    const c = byName(evaluateInvariants(input({}, r)))["starter-on-reserve"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("P p16");
  });
});

describe("empty-slot", () => {
  test("a 0 in FLEX with an RB on the bench fails", () => {
    const r = roster();
    r.starters![6] = "0"; // FLEX
    const c = byName(evaluateInvariants(input({}, r)))["empty-slot"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("FLEX empty");
  });
  test("a 0 in K with no kicker anywhere active is fine", () => {
    // p8 is the only K; park him on IR so the bench has no kicker.
    const r = roster({ reserve: ["p8"], injuries: { p8: "Out" } });
    r.starters = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "0", "p9"];
    expect(byName(evaluateInvariants(input({}, r)))["empty-slot"]!.ok).toBe(true);
  });
  test("a 0 in QB with the spare quarterback on IR is fine (IR is not bench)", () => {
    // p0 and p13 are the two QBs; both on IR, so nobody active can fill QB.
    const r = roster({ reserve: ["p0", "p13"], injuries: { p0: "Out", p13: "Out" } });
    r.starters = ["0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
    expect(byName(evaluateInvariants(input({}, r)))["empty-slot"]!.ok).toBe(true);
  });
  test("a 0 in QB with a healthy spare on the bench fails", () => {
    const r = roster();
    r.starters = ["0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
    expect(byName(evaluateInvariants(input({}, r)))["empty-slot"]!.detail).toContain("QB empty with P p0/P p13");
  });
  test("a 0 in QB with the only spares Out or on bye is fine (nobody startable)", () => {
    const r = roster({ injuries: { p0: "Out" } });
    r.starters = ["0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
    // p13 is the other QB; HOU's bye is week 8.
    r.player_map!["p13"]!.team = "HOU";
    const c = byName(evaluateInvariants(input({ state: { ...STATE, week: 8 } }, r)))["empty-slot"]!;
    expect(c.ok).toBe(true);
    // Week 3 (no bye): p13 is startable, so the hole is real.
    expect(byName(evaluateInvariants(input({}, r)))["empty-slot"]!.detail).toContain("QB empty with P p13");
  });
  test("a Questionable spare still counts as startable", () => {
    const r = roster({ injuries: { p0: "Out", p13: "Questionable" } });
    r.starters = ["0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
    expect(byName(evaluateInvariants(input({}, r)))["empty-slot"]!.ok).toBe(false);
  });
});

describe("drop-freeze", () => {
  test("absent passes, present is an alert-class failure carrying the reason", () => {
    expect(byName(evaluateInvariants(input()))["drop-freeze"]!.ok).toBe(true);
    const c = byName(evaluateInvariants(input({ dropFreeze: { frozen: true, reason: "drops frozen by the circuit breaker: 4 in 24h" } })))["drop-freeze"]!;
    expect(c.ok).toBe(false);
    expect(c.action).toBe("alert");
    expect(c.detail).toContain("4 in 24h");
  });
});

describe("token", () => {
  test("inside the warning window fails", () => {
    expect(byName(evaluateInvariants(input({ token: { kind: "ok", expMs: NOW + 5 * 86_400_000 } })))["token"]!.ok).toBe(false);
  });
  test("unauthorized fails", () => {
    expect(byName(evaluateInvariants(input({ token: { kind: "unauthorized" } })))["token"]!.ok).toBe(false);
  });
  test("a network error is inconclusive, not a failure", () => {
    expect(byName(evaluateInvariants(input({ token: { kind: "error", message: "ECONNRESET" } })))["token"]!.ok).toBe(true);
  });
});

describe("proposals", () => {
  test("a row marked proposed that Sleeper no longer lists fails", () => {
    const c = byName(evaluateInvariants(input({ proposalsDb: [{ transactionId: "t1", status: "proposed", at: NOW }], outstandingOffers: [] })))["proposals"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("t1");
  });
  test("a row that is on Sleeper passes", () => {
    expect(byName(evaluateInvariants(input({ proposalsDb: [{ transactionId: "t1", status: "proposed", at: NOW }], outstandingOffers: [{ transactionId: "t1" }] })))["proposals"]!.ok).toBe(true);
  });
  test("rows without a status are not checked", () => {
    expect(byName(evaluateInvariants(input({ proposalsDb: [{ transactionId: "old", at: NOW - 86_400_000 }] })))["proposals"]!.ok).toBe(true);
  });
});

describe("claim-slots", () => {
  test("two claims with one open slot fails", () => {
    const r = roster({ n: 15 });
    const c = byName(evaluateInvariants(input({ pendingClaims: { count: 2, adds: ["a", "b"] } }, r)))["claim-slots"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("only 1 open");
  });
  test("one claim with one open slot passes", () => {
    expect(byName(evaluateInvariants(input({ pendingClaims: { count: 1, adds: ["a"] } }, roster({ n: 15 }))))["claim-slots"]!.ok).toBe(true);
  });
});

describe("claim-slots: a claim the coach left seatless and Sleeper would not cancel (2026-11-18)", () => {
  // Wed 2026-11-18. 15 active, Smith and McConkey on injured reserve, the
  // no-drop Gesicki claim (4993) holding the sixteenth seat. 03:07:01 ET the
  // report reset listed Smith Questionable, he took the seat, and the cancel
  // came back "The time to claim this player has passed. Please wait for
  // waivers to clear in a few minutes." 03:08:40: 16 active, McConkey stale
  // on reserve with his stash recorded for a second look, the claim pending.
  const REFUSED = Date.UTC(2026, 10, 18, 8, 7, 1);
  const AT = Date.UTC(2026, 10, 18, 8, 8, 40);
  const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Questionable", p15: "IR" } });
  const world = (over: Partial<InvariantInput>) => byName(evaluateInvariants(input({
    now: AT, pendingClaims: { count: 1, adds: ["4993"] },
    reserveIntents: [{ playerId: "p16", firstSeen: Date.UTC(2026, 10, 18, 8, 8, 37) }], ...over,
  }, r)))["claim-slots"]!;
  const refusal = { transactionId: "1428119853583077376", adds: ["4993"], until: REFUSED + 3_600_000 };
  test("as it ran that night, with no record of the refusal, it failed", () => {
    const c = world({});
    expect(c.ok).toBe(false);
    expect(c.detail).toBe("1 pending claim(s) with no drop need slots but only 0 open (4993)");
  });
  test("with the refusal recorded it is said, not failed", () => {
    const c = world({ cancelRefused: [refusal] });
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("0 pending claim(s) with no drop, 0 open slot(s)");
    expect(c.detail).toContain("4993");
    expect(c.detail).toContain("cancel refused before the clear");
  });
  test("still pending an hour after the refusal, it did not process: failed again", () => {
    expect(world({ cancelRefused: [refusal], now: REFUSED + 3_600_000 }).ok).toBe(false);
    expect(world({ cancelRefused: [refusal], now: REFUSED + 3_600_000 - 1 }).ok).toBe(true);
  });
  test("another no-drop claim nobody tried to cancel still needs its seat", () => {
    const c = world({ cancelRefused: [refusal], pendingClaims: { count: 2, adds: ["4993", "13281"] } });
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("1 pending claim(s) with no drop need slots but only 0 open (13281)");
  });
  test("a refusal for some other claim excuses nothing", () => {
    expect(world({ cancelRefused: [{ ...refusal, adds: ["9999"] }] }).ok).toBe(false);
  });
});

describe("schedule", () => {
  test("a job past its window and never marked fails", () => {
    const c = byName(evaluateInvariants(input({ scheduledRuns: { "sun-11": 0, "daily-9": Date.UTC(2026, 8, 23, 13, 0, 0) } })))["schedule"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("sun-11");
  });
  test("a job still inside its window is not late yet", () => {
    // 09:30 ET: daily-9 occurred 30 min ago with a 60 min window.
    const c = byName(evaluateInvariants(input({ now: Date.UTC(2026, 8, 23, 13, 30, 0), scheduledRuns: { "daily-9": 0, "sun-11": Date.UTC(2026, 8, 20, 15, 0, 0) } })))["schedule"]!;
    expect(c.ok).toBe(true);
  });
  test("a jittered job's window ends before the day's kickoff, as the daemon's due check has it", () => {
    // The free-agent shape: 09:00 ET, a 12 h draw, the window ending 45 min
    // before the first kickoff. Sunday 2026-10-11, 13:00 ET kickoffs: the
    // window is 09:00 to 12:15 and the 2 h late allowance runs out by 14:15,
    // so at 14:30 an unmarked occurrence is late. Without the kickoffs the
    // same job could still be waiting for a 20:02 slot.
    const fa: Job = { name: "fa", dow: -1, hour: 9, minute: 0, jitterMs: 12 * 3_600_000, maxLateMs: 2 * 3_600_000, kickoffLeadMs: 45 * 60_000, why: "t" };
    const occ = Date.UTC(2026, 9, 11, 13, 0, 0); // Sun 2026-10-11 09:00 ET
    const kickoff = Date.UTC(2026, 9, 11, 17, 0, 0); // 13:00 ET
    const now = Date.UTC(2026, 9, 11, 18, 30, 0); // 14:30 ET
    const base = { now, jobs: [fa], scheduledRuns: { fa: 0 } };
    expect(byName(evaluateInvariants(input({ ...base, kickoffs: [kickoff] })))["schedule"]!.ok).toBe(false);
    expect(byName(evaluateInvariants(input({ ...base, kickoffs: [] })))["schedule"]!.ok).toBe(true);
    expect(byName(evaluateInvariants(input({ ...base, kickoffs: [kickoff], scheduledRuns: { fa: occ } })))["schedule"]!.ok).toBe(true);
  });
});

describe("drops", () => {
  test("over the daily limit fails with action freeze", () => {
    const hist = Array.from({ length: DAILY_LIMIT + 1 }, (_, i) => ({ name: `d${i}`, at: NOW - i * 60_000 }));
    const c = byName(evaluateInvariants(input({ dropHistory: hist })))["drops"]!;
    expect(c.ok).toBe(false);
    expect(c.action).toBe("freeze");
  });
  test("old drops do not count", () => {
    const hist = Array.from({ length: DAILY_LIMIT + 1 }, (_, i) => ({ name: `d${i}`, at: NOW - 2 * 86_400_000 }));
    expect(byName(evaluateInvariants(input({ dropHistory: hist })))["drops"]!.ok).toBe(true);
  });
  test("trade gives, filed claims and manual drops do not count", () => {
    const hist = [
      ...Array.from({ length: DAILY_LIMIT + 1 }, (_, i) => ({ name: `t${i}`, at: NOW - i * 60_000, via: "trade" })),
      { name: "c", at: NOW - 5000, via: "claim" }, { name: "m", at: NOW - 6000, via: "manual" },
      ...Array.from({ length: DAILY_LIMIT }, (_, i) => ({ name: `a${i}`, at: NOW - i * 3_600_000, via: "reconcile" })),
    ];
    const c = byName(evaluateInvariants(input({ dropHistory: hist })))["drops"]!;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain(`${DAILY_LIMIT} automatic drop(s)`);
  });
});

describe("alert-storm", () => {
  test("eleven in an hour fails", () => {
    expect(byName(evaluateInvariants(input({ alertsLastHour: 11 })))["alert-storm"]!.ok).toBe(false);
  });
  test("ten is the limit", () => {
    expect(byName(evaluateInvariants(input({ alertsLastHour: 10 })))["alert-storm"]!.ok).toBe(true);
  });
});

describe("runInvariants: dedupe and freeze", () => {
  test("the default freeze writes DROP_FREEZE and leaves the human FREEZE alone", async () => {
    const { existsSync, rmSync } = await import("node:fs");
    const { FREEZE_FILE, DROP_FREEZE_FILE } = await import("./paths.ts");
    for (const f of [FREEZE_FILE, DROP_FREEZE_FILE]) rmSync(f, { force: true });
    const hist = Array.from({ length: DAILY_LIMIT + 1 }, (_, i) => ({ name: `d${i}`, at: NOW - i * 60_000, via: "reconcile" }));
    const events: string[] = [];
    const r = await runInvariants(input({ db: new Database(":memory:"), dropHistory: hist }), { alert: async () => {}, log: (_a, type) => { events.push(type); } });
    expect(r.frozen).toEqual(["drops"]);
    expect(existsSync(DROP_FREEZE_FILE)).toBe(true);
    expect(existsSync(FREEZE_FILE)).toBe(false);
    expect(events).toContain("drop-freeze");
    rmSync(DROP_FREEZE_FILE, { force: true });
  });
  // Replay of 2026-09-30 12:23:34Z: daemon boot at 3ae7421 with the human
  // FREEZE still up (left from the morning's fix), breaker clear, one automatic
  // drop in 24 h. The live run logged `invariant-failed: drop-freeze:
  // kill-switch file present (/data/sleeper-coach/FREEZE)` and the watcher
  // woke an incident engineer for a state a human had chosen.
  test("a human FREEZE alone is not a drop-freeze failure and wakes nobody", async () => {
    const { rmSync, writeFileSync } = await import("node:fs");
    const { FREEZE_FILE, DROP_FREEZE_FILE } = await import("./paths.ts");
    for (const f of [FREEZE_FILE, DROP_FREEZE_FILE]) rmSync(f, { force: true });
    writeFileSync(FREEZE_FILE, "2026-09-30T07:03:47.649Z auto-frozen: dropped 7543 2 min ago; a second automatic drop inside 60 min is a cascade, not a decision\n");
    const events: string[] = [];
    const alerts: string[] = [];
    const r = await runInvariants(
      input({ db: new Database(":memory:"), dropFreeze: breakerState(), dropHistory: [{ name: "Travis Etienne", at: NOW - 5 * 3_600_000, via: "ir-activate" }] }),
      { alert: async (title) => { alerts.push(title); }, log: (_a, type) => { events.push(type); } },
    );
    expect(byName(r.checks)["drop-freeze"]!.ok).toBe(true);
    expect(r.alerted).not.toContain("drop-freeze");
    expect(events).not.toContain("invariant-failed");
    expect(alerts).toEqual([]);
    rmSync(FREEZE_FILE, { force: true });
  });
  test("a human FREEZE does not stop the breaker marker when drops trip", async () => {
    const { existsSync, rmSync, writeFileSync } = await import("node:fs");
    const { FREEZE_FILE, DROP_FREEZE_FILE } = await import("./paths.ts");
    for (const f of [FREEZE_FILE, DROP_FREEZE_FILE]) rmSync(f, { force: true });
    writeFileSync(FREEZE_FILE, "frozen by Filip\n");
    const hist = Array.from({ length: DAILY_LIMIT + 1 }, (_, i) => ({ name: `d${i}`, at: NOW - i * 60_000, via: "reconcile" }));
    const r = await runInvariants(input({ db: new Database(":memory:"), dropFreeze: breakerState(), dropHistory: hist }), { alert: async () => {}, log: () => {} });
    expect(r.frozen).toEqual(["drops"]);
    expect(existsSync(DROP_FREEZE_FILE)).toBe(true);
    for (const f of [FREEZE_FILE, DROP_FREEZE_FILE]) rmSync(f, { force: true });
  });
  test("alertDue is a 24 h gate", () => {
    expect(alertDue(0, NOW)).toBe(true);
    expect(alertDue(NOW - 23 * 3_600_000, NOW)).toBe(false);
    expect(alertDue(NOW - 25 * 3_600_000, NOW)).toBe(true);
  });
  test("the table round-trips", () => {
    const db = new Database(":memory:");
    expect(lastInvariantAlert(db, "x")).toBe(0);
    markInvariantAlert(db, "x", 5);
    expect(lastInvariantAlert(db, "x")).toBe(5);
  });
  test("one push per invariant per day, freeze once, nothing on a clean run", async () => {
    const db = new Database(":memory:");
    const alerts: string[] = [];
    let frozen = false;
    const deps = {
      alert: async (title: string) => { alerts.push(title); },
      freeze: async () => { frozen = true; },
      frozen: () => frozen,
      log: () => {},
    };
    const hist = Array.from({ length: DAILY_LIMIT + 1 }, (_, i) => ({ name: `d${i}`, at: NOW - i * 60_000 }));
    const bad = input({ db, dropHistory: hist, alertsLastHour: 11 });
    const r1 = await runInvariants(bad, deps);
    expect(r1.ok).toBe(false);
    expect(r1.frozen).toEqual(["drops"]);
    expect(r1.alerted.sort()).toEqual(["alert-storm", "drops"]);
    expect(alerts.some((t) => t.startsWith("Coach stopped dropping players: drops"))).toBe(true);
    // Same failure a minute later: nothing new goes out, no second freeze.
    const r2 = await runInvariants({ ...bad, now: NOW + 60_000 }, deps);
    expect(r2.alerted).toEqual([]);
    expect(r2.frozen).toEqual([]);
    expect(alerts.length).toBe(2);
    // A day later it repeats once (the daily job is marked for its new occurrence).
    const later = NOW + 25 * 3_600_000;
    const r3 = await runInvariants({
      ...bad, now: later,
      dropHistory: hist.map((d) => ({ ...d, at: d.at + 25 * 3_600_000 })),
      scheduledRuns: { ...bad.scheduledRuns, "daily-9": Date.UTC(2026, 8, 24, 13, 0, 0) },
    }, deps);
    expect(r3.alerted.sort()).toEqual(["alert-storm", "drops"]);
    // A clean world does nothing.
    const r4 = await runInvariants(input({ db }), deps);
    expect(r4.ok).toBe(true);
    expect(r4.alerted).toEqual([]);
  });
});

describe("a roster change the lineup guard has not seen is its next write, not a page (2026-10-16 12:23)", () => {
  // Replay: 12:23:06 the stream add landed Fairbairn (K) on the bench with
  // Bates gone and K on the leg "0"; 12:23:07 the invariant pass read that
  // roster and paged; 12:24:38 the guard's next pass filled K. The guard's
  // read in the 12:23 poll predated the add.
  const K_HOLE = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "0", "p9"]; // p8 is the K on the bench
  const activeExcept = (r: Roster, ...ids: string[]) => (r.players ?? []).filter((id) => !(r.reserve ?? []).includes(id) && !ids.includes(id));
  test("the only filler arrived after the guard's look: ok, with the reason", () => {
    const r = roster();
    r.starters = K_HOLE;
    const look = { at: NOW - 2000, activeIds: activeExcept(r, "p8"), reserveIds: [], starters: K_HOLE };
    const c = byName(evaluateInvariants(input({ guardLook: look }, r)))["empty-slot"]!;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("K empty, P p8 active since the lineup guard's look");
  });
  test("a filler the guard saw and left on the bench is a real hole", () => {
    const r = roster();
    r.starters = K_HOLE;
    const look = { at: NOW - 2000, activeIds: activeExcept(r), reserveIds: [], starters: K_HOLE };
    expect(byName(evaluateInvariants(input({ guardLook: look }, r)))["empty-slot"]!.ok).toBe(false);
  });
  test("a slot filled at the look whose starter was dropped since is the guard's next write", () => {
    // Reviewer case: "drop the starting K for a newcomer" with the spare K
    // already on the bench at the look: the filler was seen, the hole was not.
    const r = roster();
    r.starters = K_HOLE;
    const look = { at: NOW - 2000, activeIds: activeExcept(r), reserveIds: [], starters: ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p15", "p9"] };
    const c = byName(evaluateInvariants(input({ guardLook: look }, r)))["empty-slot"]!;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("K emptied since the lineup guard's look");
  });
  test("a look older than ten minutes is no look: the page stands", () => {
    const r = roster();
    r.starters = K_HOLE;
    const look = { at: NOW - GUARD_LOOK_MAX_AGE_MS - 1, activeIds: activeExcept(r, "p8"), reserveIds: [], starters: K_HOLE };
    expect(byName(evaluateInvariants(input({ guardLook: look }, r)))["empty-slot"]!.ok).toBe(false);
    expect(byName(evaluateInvariants(input({ guardLook: null }, r)))["empty-slot"]!.ok).toBe(false);
  });
  test("two fillers, one seen: the hole is real and names the seen one", () => {
    const r = roster();
    r.starters = ["0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"]; // QB hole; p0 and p13 are QBs
    const look = { at: NOW - 2000, activeIds: activeExcept(r, "p13"), reserveIds: [], starters: r.starters };
    const c = byName(evaluateInvariants(input({ guardLook: look }, r)))["empty-slot"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toBe("QB empty with P p0 on the bench");
  });
  test("a starter stashed to reserve after the guard's look is its next write; one it saw is a page", () => {
    const r = roster({ n: 17, reserve: ["p16"], injuries: { p16: "Out" } });
    r.starters = ["p16", ...r.starters!.slice(1)];
    const unseen = { at: NOW - 2000, activeIds: activeExcept(r), reserveIds: [], starters: r.starters! };
    const seen = { at: NOW - 2000, activeIds: activeExcept(r), reserveIds: ["p16"], starters: r.starters! };
    const a = byName(evaluateInvariants(input({ guardLook: unseen }, r)))["starter-on-reserve"]!;
    expect(a.ok).toBe(true);
    expect(a.detail).toContain("P p16 moved to reserve since the lineup guard's look");
    expect(byName(evaluateInvariants(input({ guardLook: seen }, r)))["starter-on-reserve"]!.ok).toBe(false);
  });
});
