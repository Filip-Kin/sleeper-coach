// Replay of the 2026-12-26 20:49Z plan: five free adds, every one
// `stash Chase Brown`, no drop (fixture:
// analysis/incidents/stash-react-2026-12-26.json). Off the daily pass only the
// men that pass saw free may be taken.
import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import fx from "../analysis/incidents/stash-react-2026-12-26.json";
import { confirmArgs, heldToReport, lookKey, loadPoolSeen, savePoolSeen, stashAddHold, stashAddsOnly, POOL_MAX_AGE_MS, type PoolSeen, type StashAddFacts, type StashMove } from "./stash-add.ts";
import { STATE_DIR } from "../paths.ts";

const ids: Record<string, string> = fx.ids;
const NOW = Date.parse(fx.plan.ts);
const SEEN_AT = Date.parse(fx.dailyPassAt);
const PLAN: StashMove[] = fx.plan.freeAdds.map((m) => ({ add: m.add, drop: m.drop, irStash: m.stash, dropPath: "ir-stash" }));
const ADDS = PLAN.map((m) => m.add);
const pool = (names: string[] = ADDS, at = SEEN_AT): PoolSeen => ({ at, week: 16, ids: names.map((n) => ids[n]!) });
const facts = (over: Partial<StashAddFacts> = {}): StashAddFacts => ({ poolSeen: pool(), idOf: (n) => ids[n], droppedAt: new Map(), now: NOW, ...over });
const adds = (moves: StashMove[]): string[] => moves.map((m) => m.add);

describe("stashAddsOnly on the 20:49Z plan", () => {
  test("the plan as logged: Wallace first, every move a no-drop stash of Brown", () => {
    expect(ADDS[0]).toBe("Harrison Wallace III");
    expect(PLAN.length).toBe(5);
    expect(PLAN.every((m) => m.drop === null && m.irStash === "Chase Brown")).toBe(true);
  });
  test("Wallace in the 16:21Z record: his move is first", () => {
    expect(adds(stashAddsOnly(PLAN, facts()))).toEqual(ADDS);
  });
  test("Wallace not in the record: the next man in it", () => {
    const f = facts({ poolSeen: pool(ADDS.slice(1)) });
    expect(stashAddsOnly(PLAN, f)[0]?.add).toBe("Rico Dowdle");
    expect(stashAddHold(PLAN[0]!, f)).toBe("not in the last pass's pool");
  });
  test("no record: nothing", () => {
    const f = facts({ poolSeen: null });
    expect(stashAddsOnly(PLAN, f)).toEqual([]);
    expect(stashAddHold(PLAN[0]!, f)).toBe("no pool record");
  });
  test("a record 36 h old counts, 37 h old does not", () => {
    expect(stashAddsOnly(PLAN, facts({ poolSeen: pool(ADDS, NOW - POOL_MAX_AGE_MS) })).length).toBe(5);
    const f = facts({ poolSeen: pool(ADDS, NOW - 37 * 3_600_000) });
    expect(stashAddsOnly(PLAN, f)).toEqual([]);
    expect(stashAddHold(PLAN[0]!, f)).toBe("record too old");
  });
  test("dropped after the record: out; dropped before it: in", () => {
    const f = facts({ droppedAt: new Map([[ids["Harrison Wallace III"]!, SEEN_AT + 60_000]]) });
    expect(adds(stashAddsOnly(PLAN, f))).toEqual(ADDS.slice(1));
    expect(stashAddHold(PLAN[0]!, f)).toBe("dropped since");
    expect(stashAddsOnly(PLAN, facts({ droppedAt: new Map([[ids["Harrison Wallace III"]!, SEEN_AT - 60_000]]) })).length).toBe(5);
  });
  test("an unknown name is out", () => {
    expect(stashAddsOnly(PLAN, facts({ idOf: () => undefined }))).toEqual([]);
  });
  test("a move with a drop, another path or no stash never passes", () => {
    const first = PLAN[0]!;
    const others: StashMove[] = [
      { ...first, drop: "Jayden Daniels" },
      { ...first, dropPath: "bench-slot", irStash: null },
      { ...first, dropPath: "drop", drop: "Jayden Daniels", irStash: null },
      { ...first, irStash: null },
    ];
    expect(stashAddsOnly(others, facts())).toEqual([]);
  });
});

describe("heldToReport", () => {
  test("something left to write: nothing to report, though a move is held", () => {
    expect(heldToReport(PLAN, facts({ poolSeen: pool(ADDS.slice(1)) }))).toBeNull();
  });
  test("nothing left to write: the best held move and why", () => {
    const r = heldToReport(PLAN, facts({ poolSeen: null }));
    expect([r?.move.add, r?.why]).toEqual(["Harrison Wallace III", "no pool record"]);
  });
  test("no stash add in the plan: nothing", () => {
    expect(heldToReport([], facts({ poolSeen: null }))).toBeNull();
  });
});

describe("lookKey: a full run honours a stash-add look", () => {
  const cost = "stash Chase Brown";
  const own = `waiver:add:Harrison Wallace III:${cost}`;
  const stash = `waiver:stash-add:Harrison Wallace III:${cost}`;
  const key = (kind: string, held: string[]) => lookKey(kind, "Harrison Wallace III", cost, (k) => held.includes(k));
  test("an add with only the stash-add record decides on it", () => {
    expect(key("add", [stash])).toBe(stash);
  });
  test("its own record wins; with neither, its own key", () => {
    expect(key("add", [own, stash])).toBe(own);
    expect(key("add", [])).toBe(own);
  });
  test("never the reverse, and no other kind borrows", () => {
    expect(key("stash-add", [own])).toBe(stash);
    expect(key("claim", [stash])).toBe(`waiver:claim:Harrison Wallace III:${cost}`);
  });
  test("another cost is another move", () => {
    expect(lookKey("add", "Harrison Wallace III", "stash Mike Evans", (k) => k === stash)).toBe("waiver:add:Harrison Wallace III:stash Mike Evans");
  });
});

describe("confirmArgs", () => {
  const args = (...kinds: string[]) => confirmArgs(new Set(kinds));
  test("every kind set without stash-add is as before", () => {
    // The rule as daemon.ts spelled it before stash-add existed.
    const before = (k: Set<string>): string[] =>
      !k.has("claim") && !k.has("stream") ? ["--adds-only"] : !k.has("add") && !k.has("stream") ? ["--claims-only"] : [];
    const all = ["add", "claim", "stream"];
    for (let mask = 0; mask < 8; mask++) {
      const k = new Set(all.filter((_, i) => mask & (1 << i)));
      expect(confirmArgs(k)).toEqual(before(k));
    }
  });
  test("the table", () => {
    expect(args("add")).toEqual(["--adds-only"]);
    expect(args("claim")).toEqual(["--claims-only"]);
    expect(args("stream")).toEqual([]);
    expect(args("add", "claim")).toEqual([]);
    expect(args("stash-add")).toEqual(["--adds-only", "--stash-adds"]);
    expect(args("stash-add", "claim")).toEqual(["--stash-adds"]);
    expect(args("stash-add", "add")).toEqual(["--adds-only"]);
    expect(args("stash-add", "stream")).toEqual([]);
    expect(args("stash-add", "add", "claim")).toEqual([]);
  });
});

describe("pool record", () => {
  const path = `${STATE_DIR}/free-pool-seen.test.json`;
  test("round trip", () => {
    rmSync(path, { force: true });
    expect(loadPoolSeen(path)).toBeNull();
    savePoolSeen(pool(), path);
    expect(loadPoolSeen(path)).toEqual(pool());
    rmSync(path, { force: true });
  });
  test("unparsable or misshapen: null", () => {
    mkdirSync(STATE_DIR, { recursive: true });
    for (const text of ["{", "null", "[]", '{"at":"x","week":16,"ids":[]}', '{"at":1,"week":16,"ids":[1]}']) {
      writeFileSync(path, text);
      expect(loadPoolSeen(path)).toBeNull();
    }
    rmSync(path, { force: true });
  });
});
