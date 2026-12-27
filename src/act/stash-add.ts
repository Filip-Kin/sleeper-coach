// The stash + add outside the daily free-agent pass (act/stash-react.ts).
//
// A man of ours becoming IR-eligible after the day's pass opens a seat that is
// gone at his kickoff (Chase Brown, ruled Out 2026-12-26 15:06 ET, the pass
// had run at 11:21). The off-pass run may write only a free add into the seat
// his IR move opens, with no drop, and only for a man the last daily pass
// already saw free: the bot gains no timing edge on a man who appeared since
// (Filip's one condition, schedule.ts free-agent job). This module holds that
// limit and the pool record it reads.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { STATE_DIR } from "../paths.ts";
import type { WaiverMove } from "../analysis/waivers.ts";

// #region the pool the last daily pass saw
export const POOL_MAX_AGE_MS = 36 * 3_600_000;
const POOL_PATH = `${STATE_DIR}/free-pool-seen.json`;

export interface PoolSeen {
  at: number;
  week: number;
  /** Every man the pass saw as a free agent. */
  ids: string[];
}

/** Written by the live daily pass only (waiver-run.ts --daily-pass). */
export function savePoolSeen(pool: PoolSeen, path = POOL_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(pool));
}

/** Null when there is no record or it cannot be read: no off-pass add. */
export function loadPoolSeen(path = POOL_PATH): PoolSeen | null {
  try {
    if (!existsSync(path)) return null;
    const p = JSON.parse(readFileSync(path, "utf8")) as Partial<PoolSeen> | null;
    if (!p || !Number.isFinite(p.at) || !Number.isFinite(p.week) || !Array.isArray(p.ids) || !p.ids.every((i) => typeof i === "string")) return null;
    return p as PoolSeen;
  } catch (e) {
    console.error("[free-pool] record unreadable:", e instanceof Error ? e.message : String(e));
    return null;
  }
}
// #endregion

// #region what the off-pass run may add
export type StashMove = Pick<WaiverMove, "add" | "drop" | "dropPath" | "irStash">;

export interface StashAddFacts {
  poolSeen: PoolSeen | null;
  idOf: (name: string) => string | undefined;
  /** When each player was last dropped in the league (waiver-status.ts). */
  droppedAt: ReadonlyMap<string, number>;
  now: number;
}

/** A free add into the seat an IR move opens, with no drop. */
export function isStashAdd(m: StashMove): boolean {
  return m.dropPath === "ir-stash" && !!m.irStash && m.drop === null;
}

/** Why the pool record keeps this newcomer out of an off-pass run, or null. */
export function stashAddHold(m: StashMove, f: StashAddFacts): string | null {
  if (!f.poolSeen) return "no pool record";
  if (f.now - f.poolSeen.at > POOL_MAX_AGE_MS) return "record too old";
  const id = f.idOf(m.add);
  if (!id || !f.poolSeen.ids.includes(id)) return "not in the last pass's pool";
  if ((f.droppedAt.get(id) ?? 0) > f.poolSeen.at) return "dropped since";
  return null;
}

/** The free adds an off-pass run may write, in the plan's order. */
export function stashAddsOnly<M extends StashMove>(freeAdds: readonly M[], f: StashAddFacts): M[] {
  return freeAdds.filter((m) => isStashAdd(m) && !stashAddHold(m, f));
}

/** The best held stash add, when the pool record leaves the run nothing to
 *  write; null while it has anything left. */
export function heldToReport<M extends StashMove>(freeAdds: readonly M[], f: StashAddFacts): { move: M; why: string } | null {
  if (stashAddsOnly(freeAdds, f).length) return null;
  for (const move of freeAdds.filter(isStashAdd)) {
    const why = stashAddHold(move, f);
    if (why) return { move, why };
  }
  return null;
}

/** The two-looks key a move decides on (drop-intent.ts). A full adds run with
 *  no record of its own takes over an off-pass run's "stash-add" record of the
 *  same add and cost, instead of starting the looks again. Never the reverse. */
export function lookKey(kind: string, add: string, cost: string, has: (key: string) => boolean): string {
  const own = `waiver:${kind}:${add}:${cost}`;
  const offPass = `waiver:stash-add:${add}:${cost}`;
  return kind === "add" && !has(own) && has(offPass) ? offPass : own;
}
// #endregion

// #region the confirming run's flags
/** The flags after `--live` for the run that takes a second look at recorded
 *  waiver intents of these kinds. "stash-add" was recorded by an off-pass run:
 *  alone or with a claim, its second look keeps the off-pass limit; with a
 *  daily pass's add or a stream the run may add in full, as before. */
export function confirmArgs(kinds: ReadonlySet<string | undefined>): string[] {
  const addsFull = kinds.has("add") || kinds.has("stream");
  const claims = kinds.has("claim") || kinds.has("stream");
  const stash = kinds.has("stash-add");
  const args: string[] = [];
  if (!claims) args.push("--adds-only");
  else if (!addsFull && !stash) args.push("--claims-only");
  if (stash && !addsFull) args.push("--stash-adds");
  return args;
}
// #endregion
