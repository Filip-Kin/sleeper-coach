// Replay of 2026-12-02 18:01:42 ET on the league as captured that morning
// (analysis/incidents/league-2026-12-02.json): sixteen active, Kenneth Walker
// III (8151) on IR, his forced cut (Chig Okonkwo, 8210) held for the final
// injury report until Wed 18:00 ET. The hold ended at 23:00:00Z; the
// reconciler's next look timed out; the look at 23:03:14Z recorded the
// intent. The invariant ran at 23:01:42Z, hold past its end and no intent
// yet, and paged "no longer IR-eligible: Kenneth Walker III" for a state the
// reconciler handled 92 s later.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildRosterView } from "../analysis/roster-view.ts";
import { openFixture } from "../analysis/incidents/fixture.ts";
import raw from "../analysis/incidents/league-2026-12-02.json";
import { HOLD_SLACK_MS } from "./reserve-reconcile.ts";
import { evaluateInvariants, type InvariantInput } from "../invariants.ts";
import type { Roster, League } from "../sleeper/types.ts";

const { LEAGUE, fx, idOf, ourRoster } = openFixture(raw);
const S = { reserve_slots: 2, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_cov: 1, reserve_allow_doubtful: 0, reserve_allow_na: 0, reserve_allow_dnr: 0, trade_deadline: 11, waiver_type: 0 } as unknown as League["settings"];
const mine = ourRoster();
const WALKER = idOf("Kenneth Walker III");
const OKONKWO = idOf("Chig Okonkwo");
const HOLD_UNTIL = 1796252400000; // Wed 2026-12-02 18:00:00 ET
const PAGED_AT = 1796252502862; // 23:01:42.862Z
const INTENT_AT = 1796252592969; // the 23:03:14Z look

function roster(): Roster {
  const player_map: NonNullable<Roster["player_map"]> = {};
  for (const id of mine.players) {
    const p = fx(id);
    if (p.position === "DEF") continue;
    const [first, ...rest] = p.name.split(" ");
    player_map[id] = { player_id: id, first_name: first ?? "", last_name: rest.join(" "), position: p.position, fantasy_positions: [p.position], team: p.team, status: "Active", injury_status: p.injuryStatus, news_updated: null };
  }
  return { roster_id: 3, owner_id: "u", players: mine.players, starters: mine.starters, reserve: mine.reserve, keepers: null, settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0 }, player_map };
}
const live = roster();
const league = { league_id: "L", name: "t", season: "2026", status: "in_season", total_rosters: 8, draft_id: "D", previous_league_id: null, scoring_settings: {}, roster_positions: LEAGUE.rosterPositions, settings: S } as League;
function rosterLegal(over: Partial<InvariantInput>, now: number) {
  const input: InvariantInput = {
    db: new Database(":memory:"), league, rosters: [live], state: { season: "2026", season_type: "regular", week: LEAGUE.week, display_week: LEAGUE.week }, view: buildRosterView(live),
    token: { kind: "ok", expMs: now + 200 * 86_400_000 }, pendingClaims: { count: 0, adds: [] }, outstandingOffers: [], proposalsDb: [],
    scheduledRuns: {}, kickoffs: [], dropHistory: [], alertsLastHour: 0, now, jobs: [], ...over,
  };
  return evaluateInvariants(input).find((c) => c.name === "roster-legal")!;
}
const hold = { playerId: WALKER, name: "Kenneth Walker III", until: HOLD_UNTIL };

describe("2026-12-02: the final-report hold ends, the next look fails", () => {
  test("the capture is the incident roster", () => {
    expect(mine.players.length - mine.reserve.length).toBe(16);
    expect(mine.reserve).toEqual([WALKER]);
    expect(mine.players).toContain(OKONKWO);
  });
  test("18:01:42 ET, hold ended 102 s ago, no intent: said, not paged", () => {
    const c = rosterLegal({ reserveHold: hold, reserveIntents: [] }, PAGED_AT);
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("Kenneth Walker III stale on IR, his final-report hold ended");
    expect(c.detail).toContain("the reconciler's next look records the move");
  });
  test("past the hold's end plus the slack with no intent the fault is real", () => {
    const c = rosterLegal({ reserveHold: hold, reserveIntents: [] }, HOLD_UNTIL + HOLD_SLACK_MS + 1);
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("no longer IR-eligible: Kenneth Walker III");
  });
  test("with the intent recorded at 23:03:14Z it is handled", () => {
    const c = rosterLegal({ reserveHold: hold, reserveIntents: [{ playerId: WALKER, firstSeen: INTENT_AT }] }, 1796252600000);
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("Kenneth Walker III stale on IR");
  });
});
