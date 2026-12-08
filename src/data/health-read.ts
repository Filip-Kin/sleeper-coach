// What the reporting says about a newcomer's health, read before a cut.
//
// Review of 2026-12-05. On Thu 12-03 the bot added Chimere Dike and dropped
// healthy Jordyn Tyson. Dike had hurt his shoulder in his last game and missed
// practice that day; on 12-04 the team said he needs surgery. The projection
// feed still read 56.9 on both days and his Sleeper status was empty, so no
// check saw it. injury-report.ts covers men WE own who are not playing; a man
// we may add has no such read. This file reads the newcomer: designation,
// practice this week, an injury in his last game, a season-ending word.
//
// The model returns facts. Code derives clear, doubt or over (healthOf), and
// unknown stays unknown: no read, a stale read, or a read of a different
// Sleeper status decides nothing, and a move that costs a man waits for it.
//
// Review of 2026-12-06: Zach Charbonnet left the Mon 11-30 game briefly with a
// shoulder, came back, practised in full on 12-03 with no designation, and still
// read "doubt" because he was hurt in his last game. A knock in his last game is
// sized when he practised in full, with no designation, on a report dated AFTER
// that game: the practice must be dated after the game's day and not after the
// day of the read (the report date only says how new the newest article is, and
// an article after the game can repeat a practice from the week before). Code
// knows the game's day from the schedule (lastGameDay) and stamps it on the
// read; the model never supplies it, only the practice's date. A read with no game day
// (schedule not fetched, or stored before this) keeps the doubt.

import { loadPlayers } from "./players.ts";
import { sleeper } from "../sleeper/client.ts";
import { weekSchedule, type ScheduleGame } from "../sleeper/graphql.ts";
import { etDay } from "../analysis/value-history.ts";
import { runAgent } from "../agent/runner.ts";
import { logEvent } from "../log.ts";
import { STATE_DIR } from "../paths.ts";
import { extractJson } from "./news-refresh.ts";
import type { Health } from "../analysis/health.ts";

export const HEALTH_PATH = process.env.HEALTH_PATH ?? `${STATE_DIR}/newcomer-health.json`;
/** A read older than this is unknown again (practice reports move daily). */
export const HEALTH_TTL_MS = 6 * 3_600_000;
const KEEP_MS = 7 * 86_400_000;
/** The runner's job limit is 10 minutes; the read gives up well before it. */
const DEFAULT_TIMEOUT_MS = 4 * 60_000;

export type Practice = "full" | "limited" | "dnp" | "none" | "unknown";
export interface HealthRead {
  playerId: string;
  name: string;
  /** The Sleeper status when this was researched; a change makes the read unknown. */
  sleeperStatus: string;
  /** The injury designation on this week's report (Questionable ...), null = none. */
  designation: string | null;
  /** Practice so far this week. "none" = no practice held yet; "unknown" = not found. */
  practice: Practice;
  hurtLastGame: boolean;
  seasonOver: boolean;
  confirmedBy: "team" | "doctor" | "report" | "none";
  confidence: "high" | "medium" | "low";
  injury: string;
  summary: string;
  sources: string[];
  /** YYYY-MM-DD of the newest report relied on. */
  reportDate: string;
  readAt: string;
  /** ET day (YYYY-MM-DD) of the kickoff of his team's newest game that had kicked off
   *  when this was read. Stamped by code from the schedule, never by the model;
   *  null/absent = unknown, so a knock from his last game stays a doubt. */
  lastGameDate?: string | null;
  /** YYYY-MM-DD of the practice (or practice report) the `practice` value comes
   *  from; null = none held or found. Model fact, kept only when well formed. */
  practiceDate?: string | null;
}
export interface HealthFile { updatedAt: string; reads: Record<string, HealthRead> }

// #region pure
const PRACTICE: Practice[] = ["full", "limited", "dnp", "none", "unknown"];
const CONF = ["high", "medium", "low"] as const;
const CONFIRMED = ["team", "doctor", "report", "none"] as const;
const DAY_MS = 86_400_000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Keep only reads that cite a source, carry a summary and a recent date. An
 *  entry dated outside the window is dropped (= unknown): the news agent has
 *  returned last season's articles as current. */
export function validateHealthReads(raw: unknown, wanted: Map<string, { playerId: string; status: string; lastGameDate: string | null }>, nowIso: string): Record<string, HealthRead> {
  const out: Record<string, HealthRead> = {};
  const list = (raw as { players?: unknown[] } | null)?.players;
  if (!Array.isArray(list)) return out;
  // The date is a day, so the window is in days: today's start, 8 back, 1 ahead.
  const today = Math.floor(Date.parse(nowIso) / DAY_MS) * DAY_MS;
  for (const e of list as Record<string, unknown>[]) {
    const name = typeof e.name === "string" ? e.name.trim() : "";
    const who = wanted.get(name);
    if (!who) continue;
    const sources = (Array.isArray(e.sources) ? e.sources : []).filter((u): u is string => typeof u === "string" && /^https?:\/\/\S+$/.test(u.trim())).map((u) => u.trim());
    if (!sources.length) continue;
    const summary = typeof e.summary === "string" ? e.summary.trim().slice(0, 400) : "";
    if (!summary) continue;
    if (typeof e.hurtLastGame !== "boolean" || typeof e.seasonOver !== "boolean") continue;
    const reportDate = typeof e.reportDate === "string" ? e.reportDate.trim() : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) continue;
    const at = Date.parse(`${reportDate}T00:00:00Z`);
    if (!Number.isFinite(at) || at < today - 8 * DAY_MS || at > today + DAY_MS) continue;
    const designation = typeof e.designation === "string" && e.designation.trim() ? e.designation.trim().slice(0, 40) : null;
    const practice = PRACTICE.includes(e.practice as Practice) ? (e.practice as Practice) : "unknown";
    const confidence = CONF.includes(e.confidence as never) ? (e.confidence as HealthRead["confidence"]) : "low";
    const confirmedBy = CONFIRMED.includes(e.confirmedBy as never) ? (e.confirmedBy as HealthRead["confirmedBy"]) : "none";
    const practiceDate = typeof e.practiceDate === "string" && YMD.test(e.practiceDate.trim()) && Number.isFinite(Date.parse(`${e.practiceDate.trim()}T00:00:00Z`)) ? e.practiceDate.trim() : null;
    const injury = typeof e.injury === "string" ? e.injury.trim().slice(0, 120) : "";
    out[who.playerId] = {
      playerId: who.playerId, name, sleeperStatus: who.status, designation, practice, hurtLastGame: e.hurtLastGame, seasonOver: e.seasonOver,
      confirmedBy, confidence, injury, summary, sources, reportDate, readAt: nowIso, lastGameDate: who.lastGameDate, practiceDate,
    };
  }
  return out;
}

/** The ET day of the kickoff of `team`'s newest game that had kicked off by
 *  `nowMs`, over the given weeks' games; null when it has none (a bye in every
 *  week given, or an unknown team). */
export function lastGameDay(team: string, weeks: ScheduleGame[][], nowMs: number): string | null {
  let best = 0;
  for (const games of weeks) for (const g of games) {
    if ((g.home === team || g.away === team) && g.startTime <= nowMs && g.startTime > best) best = g.startTime;
  }
  return best > 0 ? etDay(best) : null;
}

/** The knock from his last game is sized: full practice, no designation, a
 *  sourced read, and the practice itself dated strictly after the game's ET day
 *  and not after the ET day of the read. A game in progress on the read's day
 *  can never be sized. */
function sizedKnock(read: HealthRead): boolean {
  const game = read.lastGameDate;
  const practice = read.practiceDate;
  if (!read.hurtLastGame || read.practice !== "full" || read.designation) return false;
  if (read.confidence === "low" || read.confirmedBy === "none") return false;
  if (!game || !YMD.test(game) || !practice || !YMD.test(practice)) return false;
  const g = Date.parse(`${game}T00:00:00Z`);
  const p = Date.parse(`${practice}T00:00:00Z`);
  const readAt = Date.parse(read.readAt);
  if (!Number.isFinite(g) || !Number.isFinite(p) || !Number.isFinite(readAt)) return false;
  return p > g && practice <= etDay(readAt);
}

/** The three-state health a read supports, or undefined (unknown). The model's
 *  words never decide: the facts do, and `why` is built here from them.
 *  - over: ANY season-over report, whoever said it. The season bar compares
 *    season totals, so a doubted season-over man with a high total would pass
 *    it; `why` says how sure the source is.
 *  - doubt: a designation, limited or no practice, hurt in his last game, or
 *    an injury with no practice found. Not bound by the age of the report.
 *    Hurt in his last game is not a doubt when the knock is sized (sizedKnock):
 *    full practice, no designation, high or medium confidence, a source other
 *    than "none", and the practice dated after the game's day (lastGameDate)
 *    and not after the read's ET day (practiceDate). It then falls to the clear checks below, so a stale report is still unknown.
 *  - clear: none of those, on current evidence: the report is at most 3 UTC
 *    days before the read, and full practice at medium or high confidence, or
 *    no practice held / not found at high confidence only. */
export function healthOf(read: HealthRead | undefined, liveStatus: string | null | undefined, nowMs: number): Health | undefined {
  if (!read) return undefined;
  const readAt = Date.parse(read.readAt);
  if (!Number.isFinite(readAt) || nowMs - readAt > HEALTH_TTL_MS) return undefined;
  if ((read.sleeperStatus ?? "").trim().toLowerCase() !== (liveStatus ?? "").trim().toLowerCase()) return undefined;
  const tail = `${read.injury ? `: ${read.injury}` : ""} (${read.reportDate})`;
  if (read.seasonOver) {
    return { state: "over", why: read.confirmedBy === "team" || read.confirmedBy === "doctor" ? `${read.confirmedBy} says his season is over${tail}` : `reported out for the season${tail}` };
  }
  const causes: string[] = [];
  if (read.designation) causes.push(`listed ${read.designation}`);
  if (read.practice === "dnp") causes.push("did not practise");
  else if (read.practice === "limited") causes.push("limited in practice");
  else if (read.practice === "unknown" && read.injury) causes.push("practice not found");
  const sized = sizedKnock(read);
  if (read.hurtLastGame && !sized) causes.push("hurt in his last game");
  if (causes.length) return { state: "doubt", why: `${causes.join(", ")}${tail}` };
  const day = (ms: number): number => Math.floor(ms / DAY_MS);
  const reported = Date.parse(`${read.reportDate}T00:00:00Z`);
  if (!Number.isFinite(reported) || day(readAt) - day(reported) > 3) return undefined;
  if (read.practice === "full" ? read.confidence === "low" : read.confidence !== "high") return undefined;
  if (sized) return { state: "clear", why: `hurt in his last game (${read.lastGameDate}), full practice ${read.practiceDate}, no designation${tail}` };
  const practice = read.practice === "full" ? "full practice, " : read.practice === "none" ? "no practice held yet, " : "";
  return { state: "clear", why: `${practice}no injury reported (${read.reportDate})` };
}
/** The men a claim-filing run asks a second time: on waivers (a claim), whose
 *  move still waits for a read after the first round (`needsHealth`), with no
 *  usable health on them, in plan order, at most `limit`. A read that came
 *  back usable is never asked again. Tue 2026-12-08 09:18 Charbonnet's read
 *  came back "unknown (low confidence)" and the next, a minute later, was
 *  clear: one unusable read on the claim run drops a claim for the week. */
export function claimsStillUnread(
  moves: readonly { add: string; needsHealth?: boolean }[],
  available: readonly { name: string; playerId?: string; onWaivers: boolean; health?: Health }[],
  limit = 3,
): string[] {
  const ids: string[] = [];
  for (const m of moves) {
    if (!m.needsHealth) continue;
    const man = available.find((p) => p.name === m.add);
    if (!man?.playerId || !man.onWaivers || man.health !== undefined || ids.includes(man.playerId)) continue;
    ids.push(man.playerId);
    if (ids.length >= limit) break;
  }
  return ids;
}
// #endregion

// #region io
export async function loadHealthReads(): Promise<HealthFile> {
  try {
    const f = Bun.file(HEALTH_PATH);
    if (await f.exists()) return (await f.json()) as HealthFile;
  } catch { /* unreadable: treat as empty, every newcomer is unknown */ }
  return { updatedAt: "", reads: {} };
}

export interface HealthAsk { playerId: string; name: string; team: string; position: string; status: string }

const PROMPT = (people: HealthAsk[], week: number, season: string, today: string) => `Today is ${today} (NFL ${season} season, week ${week}). Fantasy football: we may add each player below and drop a healthy starter-quality player for him, so his health THIS WEEK matters.

Players:
${people.map((p) => `- ${p.name} (${p.team}, ${p.position}, Sleeper status ${p.status || "none"})`).join("\n")}

For EACH player, use web search and read the actual reporting:
- designation: any injury designation on this week's official report (Questionable, Doubtful, Out ...); null if he is not listed.
- practice: his participation in the practices held so far this week: "full", "limited", "dnp" (did not participate), "none" (no practice held yet this week), or "unknown". Practice reports list only injured players: if his team's practice/injury report for this week has been published and he is NOT listed on it, he practised without limitation, so return "full" and say "not listed on the <date> report" in the summary. Use "unknown" only when no report of this week could be found at all.
- practiceDate: the YYYY-MM-DD of the most recent practice (or practice report) the "practice" value comes from; null when no practice was held or found.
- hurtLastGame: true if he was hurt in, or left, his most recent game, or the reporting says he is dealing with an injury from it.
- seasonOver: true if the team or a doctor has said his season is over (surgery, season-ending IR), or reporters say so.
- confirmedBy: "team" if the team said it, "doctor" if a doctor or surgeon, "report" if reporters or insiders only, "none" if nothing.
- confidence: high = a team or doctor statement, or his team's official practice/injury report for this week (or a full copy of it by a beat reporter or a major outlet) read directly, whether he is on it or not; medium = one reliable report; low = speculation or nothing recent.

Use only reports dated in the last 7 days. Ignore articles from earlier seasons. If no injury news exists for a player, confirm from his team's official practice/injury report for this week (or a beat reporter's post of it) that he is not listed, and cite it.

Your reply must END with a single JSON object and nothing after it:
{"players":[{"name":"<exact name from the list>","designation":<"Questionable" or null>,"practice":"full|limited|dnp|none|unknown","hurtLastGame":<true|false>,"seasonOver":<true|false>,"confirmedBy":"team|doctor|report|none","confidence":"high|medium|low","injury":"<injury or empty>","summary":"<one or two sentences of what the reporting says, with dates>","practiceDate":<"YYYY-MM-DD" or null>,"reportDate":"<YYYY-MM-DD of the newest report you relied on; when he is not listed, the date of the report he is absent from>","sources":["<URL you actually read>"]}]}
Every entry MUST list at least one source URL you actually read. If nothing reliable was found for a player, leave him out.`;

/** The games of this week and the two before it, or null when any fetch fails or
 *  the NFL state is not the regular season (the schedule is the regular one). Never throws. */
export async function lastGameSchedule(season: string, week: number, seasonType: string): Promise<ScheduleGame[][] | null> {
  if (seasonType !== "regular") return null;
  try {
    const nums = [week, week - 1, week - 2].filter((w) => w >= 1);
    return await Promise.all(nums.map((w) => weekSchedule(season, w)));
  } catch (e) {
    logEvent("coach", "health-schedule-failed", `Schedule for last-game day failed: ${e instanceof Error ? e.message : String(e)}`, { season, week });
    return null;
  }
}

/** Read these men's health and merge it into the file. Never throws: a timeout
 *  or any error returns no reads, the men stay unknown and their moves wait. */
export async function readHealth(people: HealthAsk[], opts: { dry?: boolean; timeoutMs?: number } = {}): Promise<Record<string, HealthRead>> {
  if (!people.length) return {};
  try {
    const state = await sleeper.nflState();
    const week = Math.max(1, state.week || 1);
    const nowIso = new Date().toISOString();
    // Fetched beside the agent run; any failure leaves every game day null (doubt stays).
    const games = lastGameSchedule(state.season, week, state.season_type);
    const run = runAgent({
      prompt: PROMPT(people, week, state.season, nowIso.slice(0, 10)),
      research: true, partial: false, effort: "medium",
      model: process.env.NEWS_MODEL ?? "claude-sonnet-5",
      extraSystemPrompt: "You are a careful sports injury researcher. Output valid JSON only at the end.",
    });
    const limit = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), limit); });
    const res = await Promise.race([run, timeout]);
    clearTimeout(timer);
    if (!res) {
      logEvent("coach", "health-read-failed", `Health read timed out after ${Math.round(limit / 1000)}s for ${people.map((p) => p.name).join(", ")}`, { timeoutMs: limit });
      return {};
    }
    const parsed = extractJson(res.text);
    if (!parsed) {
      logEvent("coach", "health-read-failed", "Health read returned no JSON", { error: res.error ?? null, head: res.text.slice(0, 300) });
      return {};
    }
    const weeks = await games;
    const wanted = new Map(people.map((p) => [p.name, { playerId: p.playerId, status: p.status, lastGameDate: weeks ? lastGameDay(p.team, weeks, Date.parse(nowIso)) : null }]));
    const fresh = validateHealthReads(parsed, wanted, nowIso);
    const file = await loadHealthReads();
    const reads: Record<string, HealthRead> = {};
    for (const [id, r] of Object.entries(file.reads)) if (Date.now() - Date.parse(r.readAt) <= KEEP_MS) reads[id] = r;
    Object.assign(reads, fresh);
    if (!opts.dry) await Bun.write(HEALTH_PATH, JSON.stringify({ updatedAt: nowIso, reads }, null, 2));
    const lines = people.map((p) => {
      const r = fresh[p.playerId];
      const h = r ? healthOf(r, p.status, Date.now()) : undefined;
      return `${p.name}: ${h ? `${h.state} (${h.why})` : r ? "unknown (low confidence)" : "unread (nothing sourced)"}`;
    });
    logEvent("coach", "health-read", `Newcomer health read for ${people.length} man(men); ${Object.keys(fresh).length} sourced`, { reads: lines });
    return fresh;
  } catch (e) {
    logEvent("coach", "health-read-failed", `Health read failed: ${e instanceof Error ? e.message : String(e)}`, { names: people.map((p) => p.name) });
    return {};
  }
}
// #endregion

if (import.meta.main) {
  const ids = process.argv.slice(2).filter((a) => /^\d+$/.test(a));
  const dry = process.argv.includes("--dry");
  if (!ids.length) { console.error("usage: bun run src/data/health-read.ts <playerId...> [--dry]"); process.exit(2); }
  const dump = (await loadPlayers()) as Record<string, { full_name?: string; team?: string | null; injury_status?: string | null; position?: string }>;
  const people: HealthAsk[] = ids.filter((id) => dump[id]?.full_name).map((id) => ({
    playerId: id, name: dump[id]!.full_name!, team: dump[id]!.team ?? "FA", position: dump[id]!.position ?? "", status: (dump[id]!.injury_status ?? "").trim(),
  }));
  const reads = await readHealth(people, { dry });
  for (const p of people) {
    const r = reads[p.playerId];
    if (!r) { console.log(`\n${p.name}: unread`); continue; }
    const h = healthOf(r, p.status, Date.now());
    console.log(`\n${r.name} (${p.status || "no status"}): ${h ? `${h.state} (${h.why})` : "unknown"}`);
    console.log(`  designation ${r.designation ?? "none"}; practice ${r.practice}; hurt last game ${r.hurtLastGame}; season over ${r.seasonOver} (${r.confirmedBy}, ${r.confidence})`);
    console.log(`  ${r.summary}`);
    console.log(`  ${r.sources.join(" ")}`);
  }
  console.log(`\n[health-read] asked ${people.length}${dry ? " (dry, nothing written)" : ""}`);
}
