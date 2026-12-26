// What the reporting says about each injured player: the injury, when he is
// expected back, or that his season is over.
//
// Filip, 2026-11-16, after Jalen Hurts held an IR seat for weeks with a
// season-ending blood-clot diagnosis: "You need to specifically read the news
// when a player is injured and see what people are saying. Are people saying
// he's going to be out for a week or two, or are people saying this player has
// blood clots and needs to be on blood thinners for 3-6 months and can't play
// while he's on them." And: "this is not something you can just shortcut."
//
// The projection feed zeroes every injured player for every week, so it cannot
// tell a two-week hamstring from a season-ending diagnosis, and a status flag
// (Out, IR) cannot either. Only the reporting can. So for every player Sleeper
// lists as not playing, a research agent reads the current reporting and
// returns, with the sources it read: the injury, the expected return week, and
// whether he is done for the season. Unknown stays unknown: no report, or a
// report without a source, decides nothing.
//
// Refreshed daily with the news dossier, and at once for a player of ours whose
// status turns to not playing (daemon: refreshInjuriesFor).
//
// Sleeper clears designations at the week roll. A man of ours who was listed
// out, or reported as missing the week, at any read this week (watchWeek) stays
// on file and is read every day while his status is blank or Questionable
// (Evans, week 16): the lineup hedge reads it.

import { loadPlayers } from "./players.ts";
import { sleeper } from "../sleeper/client.ts";
import { config } from "../config.ts";
import { takenAcrossLeague } from "../analysis/roster-view.ts";
import { runAgent } from "../agent/runner.ts";
import { logEvent } from "../log.ts";
import { STATE_DIR } from "../paths.ts";
import { extractJson } from "./news-refresh.ts";

export const INJURY_PATH = process.env.INJURY_PATH ?? `${STATE_DIR}/injury-reports.json`;
/** Sleeper statuses that mean he is not playing now. Questionable plays. */
const NOT_PLAYING = new Set(["OUT", "IR", "PUP", "SUS", "NA", "DOUBTFUL", "DNR", "COV"]);
/** A report older than this is researched again. */
export const REPORT_TTL_MS = 20 * 3_600_000;
/** The oldest report the lineup acts on: two daily reads. One read the model
 *  leaves him out of, or one failed run, must not drop the evidence the evening
 *  before a lock. The week roll is guarded by missesWeek, and a "plays" answer
 *  overwrites. */
export const LINEUP_REPORT_MAX_AGE_MS = 50 * 3_600_000;

export type Confidence = "high" | "medium" | "low";
export interface InjuryReport {
  playerId: string;
  name: string;
  /** The Sleeper status when this was researched; a change triggers a re-read. */
  sleeperStatus: string;
  injury: string;
  /** NFL week he is expected to play again; null when the reporting gives none. */
  returnWeek: number | null;
  /** The reporting says he will not play again this NFL season. */
  seasonOver: boolean;
  /** The NFL week the reporting says he misses, with or without a return week.
   *  Absent in older files. */
  outWeek?: number | null;
  /** The week he is watched for: listed out or reported out at a read in it.
   *  Absent in older files. */
  watchWeek?: number | null;
  /** Who said so: only "team" or "doctor" makes season-over certain. Filip:
   *  "we want to know first, certain, that some doctor said this guy's not
   *  going to play anymore." "maybe" from a reporter is "report". */
  confirmedBy: "team" | "doctor" | "report" | "none";
  confidence: Confidence;
  summary: string;
  sources: string[];
  researchedAt: string;
}
export interface InjuryFile { updatedAt: string; week: number; reports: Record<string, InjuryReport> }

// #region pure
const CONF: Confidence[] = ["high", "medium", "low"];

/** Keep only reports that cite a source and make sense for this week. */
export function validateReports(raw: unknown, wanted: Map<string, { playerId: string; status: string }>, week: number, nowIso: string): Record<string, InjuryReport> {
  const out: Record<string, InjuryReport> = {};
  const list = (raw as { players?: unknown[] } | null)?.players;
  if (!Array.isArray(list)) return out;
  for (const e of list as Record<string, unknown>[]) {
    const name = typeof e.name === "string" ? e.name.trim() : "";
    const who = wanted.get(name);
    if (!who) continue;
    const sources = (Array.isArray(e.sources) ? e.sources : []).filter((u): u is string => typeof u === "string" && /^https?:\/\/\S+$/.test(u.trim())).map((u) => u.trim());
    if (!sources.length) continue; // an unsourced claim decides nothing
    const summary = typeof e.summary === "string" ? e.summary.trim().slice(0, 400) : "";
    const injury = typeof e.injury === "string" ? e.injury.trim().slice(0, 120) : "";
    if (!summary) continue;
    const confidence = CONF.includes(e.confidence as Confidence) ? (e.confidence as Confidence) : "low";
    const seasonOver = e.seasonOver === true;
    const confirmedBy = (["team", "doctor", "report", "none"] as const).includes(e.confirmedBy as never) ? (e.confirmedBy as InjuryReport["confirmedBy"]) : "none";
    let returnWeek: number | null = typeof e.returnWeek === "number" && Number.isInteger(e.returnWeek) ? e.returnWeek : null;
    if (returnWeek !== null && returnWeek > 22) returnWeek = null;
    else if (returnWeek !== null && returnWeek < week) returnWeek = week; // in the past: he is back
    if (seasonOver) returnWeek = null;
    const outWeek = e.outThisWeek === true && !seasonOver && returnWeek !== week ? week : null;
    out[who.playerId] = { playerId: who.playerId, name, sleeperStatus: who.status, injury, returnWeek, seasonOver, outWeek, confirmedBy, confidence, summary, sources, researchedAt: nowIso };
  }
  return out;
}

/** Players to (re)research: not playing per Sleeper, and no fresh report or a
 *  report from a different status. */
export function needsResearch(
  injured: { playerId: string; status: string }[], existing: Record<string, InjuryReport>, now: number,
): string[] {
  return injured.filter((p) => {
    const r = existing[p.playerId];
    if (!r) return true;
    if (r.sleeperStatus !== p.status) return true;
    return now - Date.parse(r.researchedAt) > REPORT_TTL_MS;
  }).map((p) => p.playerId);
}

/** The report says he does not play in `week`: back later, or out this week. */
export function missesWeek(r: InjuryReport, week: number): boolean {
  return r.confidence !== "low" && !r.seasonOver && ((r.returnWeek !== null && r.returnWeek > week) || r.outWeek === week);
}

/** The report was made while Sleeper listed him out, so a status that no
 *  longer does has just cleared. */
const readWhileOut = (r: InjuryReport): boolean => NOT_PLAYING.has((r.sleeperStatus ?? "").trim().toUpperCase());

/** Fresh reads laid over the file's. The watch is sticky for the week. For a
 *  man no longer listed out, a read that does not itself say he misses the week
 *  (at medium or high) keeps the old timeline that does, unless it says he
 *  plays or his season is over. A listed-out man's fresh read replaces the old. */
export function mergeFresh(existing: Record<string, InjuryReport>, fresh: Record<string, InjuryReport>, statusById: Map<string, string>, week: number): Record<string, InjuryReport> {
  const out: Record<string, InjuryReport> = {};
  for (const [id, f] of Object.entries(fresh)) {
    const old = existing[id];
    const listedOut = NOT_PLAYING.has((statusById.get(id) ?? "").trim().toUpperCase());
    const missed = !!old && missesWeek(old, week);
    const watched = listedOut || (!!old && (readWhileOut(old) || old.watchWeek === week)) || missed;
    const keep = missed && !listedOut && !f.seasonOver && f.returnWeek !== week && !missesWeek(f, week);
    out[id] = { ...f, ...(keep ? { returnWeek: old.returnWeek, outWeek: old.outWeek, confidence: old.confidence } : {}), watchWeek: watched ? week : null };
  }
  return out;
}

/** Men of OURS Sleeper no longer lists as not playing, whose report was made
 *  while he was, or who is watched this week or reported as missing it. They
 *  are read again and stay on file, whether or not the model answers. */
export function carriedReports<T extends { playerId: string; status: string }>(ours: T[], existing: Record<string, InjuryReport>, week: number): T[] {
  return ours.filter((p) => {
    const r = existing[p.playerId];
    return !NOT_PLAYING.has(p.status.trim().toUpperCase()) && !!r && (readWhileOut(r) || r.watchWeek === week || missesWeek(r, week));
  });
}

/** Who a daily or targeted read asks about, and whose reports survive it. The
 *  daily read asks about every carried man whatever the TTL says: a report
 *  from a daytime read must not age toward the lineup's limit unread. */
export function planRefresh<T extends { playerId: string; status: string }>(
  injured: T[], carried: T[], existing: Record<string, InjuryReport>, now: number, onlyIds?: string[],
): { ask: T[]; keep: Set<string> } {
  const watched = [...injured, ...carried];
  const ids = new Set(onlyIds ?? [...needsResearch(injured, existing, now), ...carried.map((p) => p.playerId)]);
  return { ask: watched.filter((p) => ids.has(p.playerId)), keep: new Set(watched.map((p) => p.playerId)) };
}

/** playerId -> return week (null: only "out this week" is known), for men a
 *  fresh report says miss this week. The lineup reads this; the age limit keeps a report the daily read did not
 *  renew from deciding anything. */
export function reportedOutThisWeek(reports: Record<string, InjuryReport>, week: number, now: number): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const [id, r] of Object.entries(reports)) {
    const fresh = now - Date.parse(r.researchedAt) <= LINEUP_REPORT_MAX_AGE_MS; // false for a bad date
    if (fresh && missesWeek(r, week)) out.set(id, r.returnWeek !== null && r.returnWeek > week ? r.returnWeek : null);
  }
  return out;
}

/** The facts a roster decision may act on.
 *  - seasonOver: CERTAIN only. The team or a doctor said he will not play
 *    again this season, the report is high confidence, and Sleeper still lists
 *    him not playing. "We're not sure he plays again" is not season over.
 *  - returnWeek: a medium or high confidence timeline.
 *  Anything else is unknown, and unknown never releases anyone. */
export interface InjuryFacts { seasonOver: boolean; returnWeek: number | null; known: boolean }
export function factsFor(r: InjuryReport | undefined, liveStatus: string | null | undefined, week: number): InjuryFacts {
  const notPlaying = NOT_PLAYING.has((liveStatus ?? "").trim().toUpperCase());
  if (!r || !notPlaying) return { seasonOver: false, returnWeek: null, known: false };
  const seasonOver = r.seasonOver && r.confidence === "high" && (r.confirmedBy === "team" || r.confirmedBy === "doctor");
  // A return week that has come while he is still listed out is stale: the
  // timeline slipped, so it is unknown again until the next read.
  const returnWeek = r.confidence !== "low" && r.returnWeek !== null && r.returnWeek > week ? r.returnWeek : null;
  return { seasonOver, returnWeek: seasonOver ? null : returnWeek, known: seasonOver || returnWeek !== null };
}
// #endregion

// #region io
export async function loadInjuryReports(): Promise<InjuryFile> {
  try {
    const f = Bun.file(INJURY_PATH);
    if (await f.exists()) return (await f.json()) as InjuryFile;
  } catch { /* unreadable: treat as empty, decisions fall back to unknown */ }
  return { updatedAt: "", week: 0, reports: {} };
}

const PROMPT = (people: { name: string; team: string; status: string; returnWeek?: number | null; outWeek?: number | null }[], week: number, today: string) => `Today is ${today}, NFL week ${week} of the regular season (fantasy season ends week 17).

These players are listed as not playing, or were until this week. For EACH one, use web search to read the current reporting about his injury or absence: what the injury is, what doctors, the team and beat reporters say about the timeline, and when he is expected to play again. Read the actual articles; do not guess from the injury type alone.

Players:
${people.map((p) => `- ${p.name} (${p.team}, Sleeper status ${p.status || `none this week (designation cleared; he was listed Out and our last report had ${p.returnWeek ? `him back week ${p.returnWeek}` : p.outWeek === week ? "him out this week" : "no timeline for him"})`})`).join("\n")}

For each player decide:
- returnWeek: the NFL week he is expected to play again, as an integer, if the reporting supports one. When the reporting says he is expected to play in his week ${week} game (practised in full, cleared, no designation and expected active), returnWeek is ${week}. Null only when the reporting gives no timeline at all.
- seasonOver: true only if it is CERTAIN he will not play again this NFL season: the team announced it, a team doctor or surgeon said it, or he had season-ending surgery or was placed on season-ending IR. "Might miss the rest of the season", "could be done", "not sure he returns" is NOT season over: set false and give a returnWeek only if one is reported. A long but finite timeline that ends before week 18 is NOT season over; give the returnWeek.
- outThisWeek: true only when the reporting says he will not play in his week ${week} game: the team ruled him out, or a reliable report says he is not expected to play. A missed practice alone is not enough. False when unknown.
- confirmedBy: "team" if the team announced it, "doctor" if a team doctor or surgeon (or a medical diagnosis with a stated treatment that rules him out, such as blood thinners he cannot play on) is the source, "report" if it rests on reporters or insiders only, "none" if nothing.
- confidence: high = team or doctor statement or multiple reliable reports agree; medium = one reliable report; low = speculation.

Your reply must END with a single JSON object and nothing after it:
{"players":[{"name":"<exact name from the list>","injury":"<injury>","returnWeek":<integer or null>,"seasonOver":<true|false>,"outThisWeek":<true|false>,"confirmedBy":"team|doctor|report|none","confidence":"high|medium|low","summary":"<one or two sentences of what the reporting says, with dates>","sources":["<URL you actually read>"]}]}
Every entry MUST list at least one source URL you fetched. If you found nothing reliable for a player, leave him out.`;

/** Research the given players (all not-playing league players and our carried
 *  men when omitted) and merge into the file. */
export async function refreshInjuries(opts: { onlyIds?: string[]; dry?: boolean } = {}): Promise<{ researched: number; reports: number; fresh: Record<string, InjuryReport>; asked: string[] }> {
  const state = await sleeper.nflState();
  const week = Math.max(1, state.week || 1);
  const dump = (await loadPlayers()) as Record<string, { full_name?: string; team?: string | null; injury_status?: string | null; position?: string }>;
  const rosters = await sleeper.rosters(config.leagueId);
  const owned = takenAcrossLeague(rosters);
  const person = (id: string) => ({ playerId: id, status: (dump[id]?.injury_status ?? "").trim(), name: dump[id]?.full_name ?? "", team: dump[id]?.team ?? "FA", pos: dump[id]?.position ?? "" });
  const researchable = (p: ReturnType<typeof person>): boolean => !!p.name && ["QB", "RB", "WR", "TE", "K"].includes(p.pos);
  const injured = [...owned].map(person).filter((p) => researchable(p) && NOT_PLAYING.has(p.status.toUpperCase()));
  const file = await loadInjuryReports();
  const ours = (rosters.find((r) => r.roster_id === config.rosterId)?.players ?? []).map(person).filter(researchable);
  const { ask: todo, keep } = planRefresh(injured, carriedReports(ours, file.reports, week), file.reports, Date.now(), opts.onlyIds);
  if (!todo.length) return { researched: 0, reports: Object.keys(file.reports).length, fresh: {}, asked: [] };
  const res = await runAgent({
    prompt: PROMPT(todo.map((p) => ({ name: p.name, team: p.team, status: p.status, returnWeek: file.reports[p.playerId]?.returnWeek, outWeek: file.reports[p.playerId]?.outWeek })), week, new Date().toISOString().slice(0, 10)),
    research: true, partial: false, effort: "medium",
    model: process.env.NEWS_MODEL ?? "claude-sonnet-5",
    extraSystemPrompt: "You are a careful sports injury researcher. Output valid JSON only at the end.",
  });
  const parsed = extractJson(res.text);
  const wanted = new Map(todo.map((p) => [p.name, { playerId: p.playerId, status: p.status }]));
  const read = parsed ? validateReports(parsed, wanted, week, new Date().toISOString()) : {};
  const fresh = mergeFresh(file.reports, read, new Map(todo.map((p) => [p.playerId, p.status])), week);
  if (!parsed) logEvent("coach", "injury-research-failed", "Injury research returned no JSON; previous reports kept", { error: res.error ?? null, head: res.text.slice(0, 300) });
  // Drop reports for players who are playing again or no longer rostered.
  const reports: Record<string, InjuryReport> = {};
  for (const [id, r] of Object.entries(file.reports)) if (keep.has(id)) reports[id] = r;
  Object.assign(reports, fresh);
  if (!opts.dry) await Bun.write(INJURY_PATH, JSON.stringify({ updatedAt: new Date().toISOString(), week, reports }, null, 2));
  logEvent("coach", "injury-research", `Injury reporting read for ${todo.length} player(s); ${Object.keys(fresh).length} sourced`, {
    reports: Object.values(fresh).map((r) => `${r.name}: ${r.seasonOver ? "season over" : r.returnWeek ? `back week ${r.returnWeek}` : "no timeline"} (${r.confidence}) ${r.injury}`),
  });
  return { researched: todo.length, reports: Object.keys(reports).length, fresh, asked: todo.map((p) => p.name) };
}
// #endregion

if (import.meta.main) {
  const ids = process.argv.slice(2).filter((a) => /^\d+$/.test(a));
  const dry = process.argv.includes("--dry");
  const r = await refreshInjuries({ onlyIds: ids.length ? ids : undefined, dry });
  console.log(`[injuries] asked about: ${r.asked.join(", ")}`);
  for (const rep of Object.values(r.fresh)) {
    const f = factsFor(rep, rep.sleeperStatus, (await sleeper.nflState()).week || 1);
    console.log(`\n${rep.name} (${rep.sleeperStatus}) — ${rep.injury}`);
    console.log(`  reporting: ${rep.seasonOver ? "season over" : rep.returnWeek ? `back week ${rep.returnWeek}` : "no timeline"}; confirmed by ${rep.confirmedBy}; confidence ${rep.confidence}`);
    console.log(`  bot would treat as: ${f.seasonOver ? "SEASON OVER (release)" : f.returnWeek ? `returns week ${f.returnWeek}` : "unknown (hold)"}`);
    console.log(`  ${rep.summary}`);
    console.log(`  ${rep.sources.join(" ")}`);
  }
  const missing = r.asked.filter((n) => !Object.values(r.fresh).some((x) => x.name === n));
  if (missing.length) console.log(`\nno sourced report: ${missing.join(", ")}`);
  console.log(`\n[injuries] researched ${r.researched}${dry ? " (dry, nothing written)" : ""}`);
}
