// The stored ONE value, one reading per player per America/New_York day.
//
// Review of 2026-12-02: the planner cut Jordyn Tyson (111 on the season) for
// Chimere Dike (89) as a "bench upgrade +5.3 ROS (1.1/week)" on one day's feed
// re-rate. The day before, the margin was -1.4/week or lower. The engine kept
// no value history, so no code could see that the margin was one day old.
// A cut for the season must clear its bar on two different days' values:
// today's live value and the value of the most recent earlier ET day stored
// here (waivers.ts, THE DAY CHECK).
//
// The FIRST reading of each ET day is the day's whole table; later readings
// that day add and replace nothing. The stored number is the raw ONE value (PlayerValue.value),
// before markSurplus.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DB_PATH } from "../paths.ts";
import { weeksLeft } from "./value.ts";

/** Days of history kept. */
export const KEEP_DAYS = 21;
/** The earlier day must have been read at least this long ago. */
export const MIN_AGE_MS = 12 * 3600 * 1000;
/** ... and not longer ago than this: after a gap in runs the most recent
 *  earlier day is too old to be a second day, and the move waits one day for
 *  a fresh pair. Never a fallback to an older day. */
export const MAX_AGE_MS = 4 * 86400000;
/** The daemon writes coach.db too: wait on a busy handle, never fail the read. */
export const BUSY_TIMEOUT_MS = 5000;

export interface PriorValues {
  day: string;
  week: number;
  weeksLeft: number;
  at: number;
  /** The ONE value of every player the day's table listed; absent = unknown. */
  points: Map<string, number>;
}

let shared: Database | null = null;
function open(): Database {
  if (shared) return shared;
  mkdirSync(dirname(DB_PATH), { recursive: true });
  shared = new Database(DB_PATH);
  configure(shared);
  ensureSchema(shared);
  return shared;
}

export function configure(db: Database): void {
  db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

export function ensureSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS value_history (
    day TEXT NOT NULL,
    player_id TEXT NOT NULL,
    week INTEGER NOT NULL,
    value REAL NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (day, player_id)
  )`);
}

const etFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
/** The America/New_York calendar date (YYYY-MM-DD) of an instant. */
export function etDay(at: number): string {
  return etFormat.format(new Date(at));
}

/** Store today's table; the day's first reading stands whole and a later one
 *  writes nothing (returns 0). Returns the rows written. Prunes days older than KEEP_DAYS. */
export function recordValues(values: Iterable<{ playerId: string; value: number }>, week: number, now = Date.now(), db: Database = open()): number {
  ensureSchema(db);
  const day = etDay(now);
  const insert = db.prepare("INSERT OR IGNORE INTO value_history (day, player_id, week, value, at) VALUES (?, ?, ?, ?, ?)");
  let written = 0;
  db.transaction(() => {
    // A day's table is ONE reading: a later run the same ET day never adds
    // rows (another reading time, possibly another NFL week).
    const has = db.query("SELECT 1 AS x FROM value_history WHERE day = ? LIMIT 1").get(day);
    if (!has) for (const v of values) written += insert.run(day, v.playerId, week, v.value, now).changes;
    db.run("DELETE FROM value_history WHERE day < ?", [etDay(now - KEEP_DAYS * 86400000)]);
  })();
  return written;
}

/** The most recent stored day strictly before today's ET day whose earliest
 *  reading is at least MIN_AGE_MS old; null when there is none. */
export function priorValues(now = Date.now(), db: Database = open()): PriorValues | null {
  ensureSchema(db);
  const row = db.query("SELECT day, MAX(week) AS week, MIN(at) AS at FROM value_history WHERE day < ? GROUP BY day HAVING MIN(at) <= ? ORDER BY day DESC LIMIT 1")
    .get(etDay(now), now - MIN_AGE_MS) as { day: string; week: number; at: number } | null;
  if (!row || now - row.at > MAX_AGE_MS) return null;
  const points = new Map<string, number>();
  for (const r of db.query("SELECT player_id, value FROM value_history WHERE day = ?").all(row.day) as { player_id: string; value: number }[]) points.set(r.player_id, r.value);
  return { day: row.day, week: row.week, weeksLeft: weeksLeft(row.week), at: row.at, points };
}

/** Tests reset the shared handle with the scratch database. */
export function resetValueHistoryForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("resetValueHistoryForTests is for tests only");
  shared?.close();
  shared = null;
}
