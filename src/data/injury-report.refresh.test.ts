// refreshInjuries end to end, with the league, the dump and the research agent
// replaced. Its own file: mock.module holds for the whole test process.
import { afterAll, describe, expect, mock, setSystemTime, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import * as client from "../sleeper/client.ts";
import * as players from "./players.ts";
import * as runner from "../agent/runner.ts";
import { config } from "../config.ts";

let answer = "";
const prompts: string[] = [];
// Copies taken before the mocks replace the live bindings.
const realClient = { ...client }, realSleeper = { ...client.sleeper }, realPlayers = { ...players }, realRunner = { ...runner };
mock.module("../sleeper/client.ts", () => ({
  ...realClient,
  sleeper: { ...realSleeper, nflState: async () => ({ week: 16 }), rosters: async () => [{ roster_id: config.rosterId, players: ["2216"] }] },
}));
mock.module("./players.ts", () => ({ ...realPlayers, loadPlayers: async () => ({ "2216": { full_name: "Mike Evans", team: "SF", position: "WR", injury_status: null } }) }));
mock.module("../agent/runner.ts", () => ({ ...realRunner, runAgent: async (o: { prompt: string }) => { prompts.push(o.prompt); return { text: answer }; } }));
const { refreshInjuries, loadInjuryReports, reportedOutThisWeek, INJURY_PATH } = await import("./injury-report.ts");

afterAll(() => { setSystemTime(); mock.restore(); rmSync(INJURY_PATH, { force: true }); });

describe("week 16, Evans", () => {
  test("Wednesday finds no timeline, Thursday's answer leaves him out: still reported out at the lock", async () => {
    expect(INJURY_PATH).toContain("sleeper-coach-test");
    mkdirSync(dirname(INJURY_PATH), { recursive: true });
    writeFileSync(INJURY_PATH, JSON.stringify({ updatedAt: "", week: 16, reports: { "2216": {
      playerId: "2216", name: "Mike Evans", sleeperStatus: "Out", injury: "left Achilles", returnWeek: 17, seasonOver: false,
      confirmedBy: "report", confidence: "medium", summary: "back week 17", sources: ["https://x"], researchedAt: "2026-12-23T06:54:00Z",
    } } }));

    setSystemTime(new Date("2026-12-23T12:06:00Z"));
    answer = JSON.stringify({ players: [{ name: "Mike Evans", injury: "Achilles", returnWeek: null, seasonOver: false, outThisWeek: false, confirmedBy: "report", confidence: "medium", summary: "no timeline", sources: ["https://a"] }] });
    expect((await refreshInjuries()).asked).toEqual(["Mike Evans"]);
    expect(prompts[0]).toContain("our last report had him back week 17");

    setSystemTime(new Date("2026-12-24T12:06:00Z"));
    answer = JSON.stringify({ players: [] });
    expect((await refreshInjuries()).asked).toEqual(["Mike Evans"]);

    const { reports } = await loadInjuryReports();
    expect(reports["2216"]?.researchedAt).toBe("2026-12-23T12:06:00.000Z");
    expect([...reportedOutThisWeek(reports, 16, Date.parse("2026-12-25T00:45:00Z"))]).toEqual([["2216", 17]]);
  });
});
