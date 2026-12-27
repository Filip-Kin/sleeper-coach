// The wiring of the off-pass stash add that no network-free run can reach,
// pinned on the source (as waiver-status.test.ts does).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (f: string): string => readFileSync(new URL(f, import.meta.url), "utf8");
const daemon = read("../daemon.ts");
const run = read("./waiver-run.ts");
const count = (s: string, part: string): number => s.split(part).length - 1;

describe("daemon", () => {
  const freeAgentEntry = daemon.slice(daemon.indexOf('"free-agent": waiversLive'), daemon.indexOf('"alert-digest"'));
  test("free-agent carries --daily-pass in both variants, and nothing else does", () => {
    expect(freeAgentEntry).toContain('["bun", "run", "src/act/waiver-run.ts", "--live", "--adds-only", "--daily-pass"]');
    expect(freeAgentEntry).toContain('["bun", "run", "src/act/waiver-run.ts", "--adds-only", "--daily-pass"]');
    expect(count(freeAgentEntry, '"--daily-pass"')).toBe(2);
    expect(count(daemon, '"--daily-pass"')).toBe(2);
  });
  test("the stash-react run is exactly --live --adds-only --stash-adds", () => {
    expect(daemon).toContain('runOneOff("stash-react", ["bun", "run", "src/act/waiver-run.ts", "--live", "--adds-only", "--stash-adds"])');
  });
  test("cheap checks come before the league and schedule reads", () => {
    const fn = daemon.slice(daemon.indexOf("async function reactToStashable"), daemon.indexOf("// #region claim results"));
    const order = ["!waiversLive || freezeState().frozen || draftActive()", "if (!pass.ran) return", "myRosterView()", "injuryStatus", "sleeper.league(", "weekSchedule("].map((p) => fn.indexOf(p));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("waiver-run", () => {
  test("the add loop asks about the reserve lock before the look is taken", () => {
    const loop = run.slice(run.indexOf("adds: for"), run.indexOf("stashToIr(m.irStash)"));
    expect(loop.indexOf("await reserveOpen()")).toBeGreaterThan(0);
    expect(loop.indexOf("await reserveOpen()")).toBeLessThan(loop.indexOf("confirmed("));
    expect(loop).toContain("confirmed(addKind, m.add, moveCost(m), open)");
  });
  test("a locked reserve records a first look and consumes none", () => {
    expect(run).toContain('if (gate.action === "go" && writable)');
  });
  test("confirmed decides on lookKey", () => {
    expect(run).toContain("lookKey(kind, add, cost,");
  });
});
