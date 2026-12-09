// Standing invariants: the things that must be true of the coach's world at
// every poll, checked from LIVE reads and independent of whichever code path
// last wrote. Every rail elsewhere guards one write; this is the net under all
// of them. Each one is a fact the 2026-09 incidents violated without any
// single write looking wrong at the time:
//
//   roster-legal        over the cap, or a stale IR (a Questionable man still
//                       on reserve invalidates every lineup write)
//   starter-on-reserve  an IR player in the starters array
//   empty-slot          a "0" starter while an eligible man sits on the bench
//   token               the session JWT inside its 14-day warning window
//   proposals           a trade_proposals row we think is open that Sleeper
//                       no longer has (a phantom that blocks the offer cap)
//   claim-slots         more pending claims than open roster slots
//   schedule            a job whose occurrence is past its late window and was
//                       never marked, which means the loop was not running
//   drops               more automatic drops in 24 h than the daily limit
//                       (trade gives, filed claims and manual runs excluded)
//   drop-freeze         the breaker's DROP_FREEZE marker is set: drops are
//                       stopped until a human removes it (visible, not fatal).
//                       The human FREEZE is NOT this: someone chose it, and
//                       reporting it as a failure woke an engineer for nothing
//                       (2026-09-30 12:23Z boot). breakerState(), never
//                       dropFreezeState(), feeds it.
//   alert-storm         more than ten alerts in an hour
//
// Pure core (evaluateInvariants) over plain inputs, so every branch has a
// fixture test; a thin wrapper (runInvariants) that dedupes the push to one per
// invariant per 24 h through the invariant_alerts table and freezes DROPS
// when an invariant says so. The freeze is the point: a coach that is provably
// dropping too much must stop dropping before it drops again. It does not
// stop lineups or reserve moves; see killswitch.ts for why (2026-09-30).

import type { Database } from "bun:sqlite";
import type { League, NflState, Roster } from "./sleeper/types.ts";
import { buildRosterView, type RosterView } from "./analysis/roster-view.ts";
import { rosterLegal } from "./sleeper/rules.ts";
import { currentReserveHold, currentReserveIntents, HOLD_SLACK_MS } from "./act/reserve-reconcile.ts";
import { cancelRefusals } from "./league/claim-lock.ts";
import { lastGuardLook, type GuardLook } from "./act/lineup-guard.ts";
import { fmtZoned } from "./act/reserve-hold.ts";
import { MAX_AGE_MS as INTENT_MAX_AGE_MS } from "./act/drop-intent.ts";
import { sleeper } from "./sleeper/client.ts";
import { leagueRosters } from "./sleeper/graphql.ts";
import { config } from "./config.ts";
import { probeToken, pendingClaimSlots, outstandingOffers, type Gql } from "./league/api.ts";
import { dropHistory } from "./league/drop-ledger.ts";
import { alertsLastHour } from "./alert.ts";
import { activeCapacity } from "./analysis/roster-fit.ts";
import { SLOT_ELIGIBILITY, startingSlots } from "./analysis/lineup.ts";
import { assessToken, type TokenProbe } from "./league/token.ts";
import { JOBS, lastOccurrence, type Job, lateDeadline } from "./schedule.ts";
import { DAILY_LIMIT, automaticDrops, type DropRecord } from "./analysis/drop-guard.ts";
import { breakerState, dropFreezeNow } from "./killswitch.ts";
import { byeWeek } from "./data/byes.ts";
import { sendAlert } from "./alert.ts";
import { logEvent } from "./log.ts";

export type InvariantAction = "alert" | "freeze";
export interface InvariantCheck {
  name: string;
  ok: boolean;
  detail: string;
  action: InvariantAction;
}
export interface InvariantResult {
  ok: boolean;
  checks: InvariantCheck[];
  /** Names that produced a push this run (after the 24 h dedupe). */
  alerted: string[];
  /** Names that froze the coach this run. */
  frozen: string[];
}

/** A trade_proposals row as the daemon reads it. `status` is what WE last
 *  recorded for the offer; only rows explicitly marked "proposed" are checked
 *  against Sleeper, so a table without a status column checks nothing rather
 *  than paging about every rejected offer of the last three weeks. */
export interface ProposalRow {
  transactionId: string | null;
  status?: string | null;
  at: number;
}

export interface InvariantInput {
  /** coach.db, for the invariant_alerts dedupe table. The pure core ignores it. */
  db: Database;
  league: League;
  /** Every roster in the league, from the live GraphQL read. */
  rosters: Roster[];
  state: NflState;
  /** Our roster, built from the same live read. */
  view: RosterView;
  token: TokenProbe;
  pendingClaims: { count: number; adds: string[] };
  /** Claims of ours the coach left without a seat and Sleeper refused to
   *  cancel as "past its time" (league/claim-lock.ts cancelRefusals): each
   *  processes within minutes and fails for want of a seat. A chosen state
   *  until `until`; a claim still pending after it is counted again. */
  cancelRefused?: { transactionId: string; adds: string[]; until: number }[];
  /** Our offers Sleeper still lists as proposed. */
  outstandingOffers: { transactionId: string }[];
  proposalsDb: ProposalRow[];
  /** job name -> last_run occurrence, from scheduled_runs. */
  scheduledRuns: Record<string, number>;
  /** The week's kickoff instants, the same list the daemon's due check reads
   *  (schedule.ts jitterWindow): a jittered job's window ends before them. */
  kickoffs: number[];
  dropHistory: DropRecord[];
  /** The breaker's own marker, from breakerState() (DROP_FREEZE only, never
   *  the human FREEZE). Absent means not set. */
  dropFreeze?: { frozen: boolean; reason: string };
  /** A stale IR man whose forced cut the reconciler is holding for his
   *  final injury report (reserve-reconcile.ts currentReserveHold). A held
   *  stale IR is a chosen state, not a fault, while the hold runs. `why`
   *  "claim" (2026-12-09): a free seat is held for a pending no-drop claim
   *  and he waits for it to process; `claims` names its adds. Its `until` is
   *  the reconciler's next look (as for the lock), `deadline` where the wait
   *  ends. */
  reserveHold?: { playerId: string; name: string; until: number; why?: "lock" | "claim"; claims?: string[]; deadline?: number } | null;
  /** IR activations the reconciler has recorded and not yet confirmed
   *  (reserve-reconcile.ts currentReserveIntents: two looks MIN_AGE_MS
   *  apart). A stale IR man whose move is between its looks is a chosen
   *  state too, for as long as the intent lives (drop-intent.ts MAX_AGE_MS);
   *  2026-10-15 the invariant paged on Smith eight minutes into the stash
   *  intent for Hurts because it only knew the hold. */
  reserveIntents?: { playerId: string; firstSeen: number }[];
  /** The roster the lineup guard last planned over (lineup-guard.ts
   *  lastGuardLook). A bench man who was not active at that look, a
   *  starter who was not on reserve at it, or a slot that was filled at it
   *  (its starter dropped since) changed after the guard read the roster:
   *  the slot is the guard's next write (the next poll), not a fault. 2026-10-16 12:23: the stream add of Fairbairn landed between
   *  the guard's read and the empty-slot check in the same poll, and the
   *  page woke an incident session for a hole the guard filled 91 s later.
   *  A look older than GUARD_LOOK_MAX_AGE_MS is no look: the guard is not
   *  running, so the hole is nobody's and the page stands. */
  guardLook?: GuardLook | null;
  alertsLastHour: number;
  now?: number;
  jobs?: Job[];
}

export const ALERT_STORM_LIMIT = 10;
/** A guard look older than this is treated as none: ten minutes is six
 *  polls, far more than the guard needs to write after a roster change. */
export const GUARD_LOOK_MAX_AGE_MS = 10 * 60_000;
export const DEDUPE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// #region pure
export function evaluateInvariants(input: InvariantInput): InvariantCheck[] {
  const now = input.now ?? Date.now();
  const jobs = input.jobs ?? JOBS;
  const out: InvariantCheck[] = [];
  const capacity = activeCapacity(input.league.roster_positions);
  const ours = input.rosters.find((r) => r.roster_id === input.view.rosterId) ?? null;
  const starters = (ours?.starters ?? []).map(String);
  const starterSet = new Set(starters.filter((s) => s !== "0"));

  // roster-legal
  {
    const l = rosterLegal(input.view, capacity, input.league.settings);
    // A stale IR the reconciler holds by rule (his cut waits for his final
    // injury report, 2026-10-14) is handled, not a fault: said in the
    // detail, never paged. The hold has an end; past it, and past the slack
    // the reconciler needs to record its intent (HOLD_SLACK_MS, 2026-12-02),
    // the fault is real. A lock hold's `until` already carries its slack.
    const held = input.reserveHold && input.reserveHold.until + (input.reserveHold.why === "lock" ? 0 : HOLD_SLACK_MS) > now ? input.reserveHold : null;
    // Likewise a stale IR whose activation is recorded and waiting for its
    // confirming look (2026-10-15): the move is chosen, the write is minutes
    // away. An intent past its life is forgotten by the store, so the fault
    // is real again.
    const intents = (input.reserveIntents ?? [])
      .filter((i) => now - i.firstSeen <= INTENT_MAX_AGE_MS)
      .map((i) => ({ ...i, name: nameOf(input.view, i.playerId) }))
      .filter((i) => l.staleIr.includes(i.name));
    const pending = new Set(intents.map((i) => i.name));
    const unheld = l.staleIr.filter((n) => n !== held?.name && !pending.has(n));
    const ok = l.ok || (!l.overBy && !l.reserveNotOwned.length && unheld.length === 0);
    const bits: string[] = [];
    if (l.overBy) bits.push(`${l.overBy} over the ${capacity}-man cap`);
    if (unheld.length) bits.push(`no longer IR-eligible: ${unheld.join(", ")}`);
    if (l.reserveNotOwned.length) bits.push(`on reserve but not owned: ${l.reserveNotOwned.join(", ")}`);
    // `why: "lock"` (2026-11-25): a game is in progress, Sleeper takes no
    // reserve write, and the reconciler looks again every ten minutes. Its
    // hold lasts only just past the next look, so a lock that has lifted
    // with the man still on IR is a fault again within minutes.
    // `why: "claim"` (2026-12-09): a free seat is held for a pending no-drop
    // claim, which Sleeper processes within minutes (the Wednesday clear);
    // he waits for it, to the deadline reserve-hold.ts claimSeatDeadline
    // gives. The hold's `until` is the reconciler's next look and the slack
    // of the report hold sits on top, so a reconciler that stops looking is a
    // fault about twenty minutes later, days of deadline or not.
    const claimFor = held?.why === "claim" ? (held.claims?.length ? `the pending claim for ${held.claims.join(" + ")}` : "a pending claim") : "";
    const heldNote = !held || !l.staleIr.includes(held.name) ? ""
      : held.why === "claim" ? `${held.name} stale on IR, waits for ${claimFor} to process (to ${fmtZoned(held.deadline ?? held.until)} at the latest); the reconciler looks again by ${fmtZoned(held.until)}`
      : held.why === "lock" ? `${held.name} stale on IR, a game is in progress and Sleeper locks reserve; the reconciler looks again by ${fmtZoned(held.until)}`
      : held.until <= now ? `${held.name} stale on IR, his final-report hold ended ${fmtZoned(held.until)}; the reconciler's next look records the move`
      : `${held.name} stale on IR, cut held for his final injury report until ${fmtZoned(held.until)}`;
    const intentNote = intents.filter((i) => i.name !== held?.name).map((i) => `${i.name} stale on IR, his activation recorded ${fmtZoned(i.firstSeen)} and confirming on a second look`).join("; ");
    const notes = [heldNote, intentNote].filter(Boolean).join("; ");
    out.push({ name: "roster-legal", ok, action: "alert", detail: ok ? `${input.view.active.length}/${capacity} active, ${notes || "IR clean"}` : [...bits, notes].filter(Boolean).join("; ") });
  }

  // The lineup guard's last look, if recent. A roster change it has not
  // seen yet is its next write, not a fault (see InvariantInput.guardLook).
  const look = input.guardLook && now - input.guardLook.at <= GUARD_LOOK_MAX_AGE_MS ? input.guardLook : null;
  const lookNote = look ? `since the lineup guard's look at ${fmtZoned(look.at)}; its next pass writes the lineup` : "";

  // starter-on-reserve
  {
    const bad = starters.filter((s) => input.view.reserveIds.has(s));
    // A starter moved to reserve after the guard's look (a stash in the
    // same poll) is benched by its next write.
    const fresh = look ? bad.filter((id) => !look.reserveIds.includes(id)) : [];
    const real = bad.filter((id) => !fresh.includes(id));
    out.push({
      name: "starter-on-reserve", ok: real.length === 0, action: "alert",
      detail: real.length ? `starting from IR: ${real.map((id) => nameOf(input.view, id)).join(", ")}`
        : fresh.length ? `${fresh.map((id) => nameOf(input.view, id)).join(", ")} moved to reserve ${lookNote}` : "no IR player in the starters",
    });
  }

  // empty-slot: a "0" with an eligible, STARTABLE active bench player. A bench
  // man on bye or carrying a non-playing designation cannot fill the slot, so
  // he is not a reason to page; the lineup guard already knows it left the
  // slot empty for want of a body.
  {
    const slots = startingSlots(input.league.roster_positions);
    const week = input.state.week;
    const bench = input.view.active.filter((e) => !starterSet.has(e.playerId) && startable(e, week));
    const holes: string[] = [];
    const pending: string[] = [];
    if (ours) {
      slots.forEach((slot, i) => {
        const cur = starters[i] ?? "0";
        if (cur !== "0") return;
        const elig = SLOT_ELIGIBILITY[slot];
        const fit = bench.filter((e) => elig?.has(e.position));
        if (!fit.length) return;
        // The slot is the guard's next write when it was filled at the
        // guard's look (its starter was dropped since, for a newcomer or
        // a streamer) or every man who could fill it arrived after the
        // look. A hole the guard saw, with a filler it saw, is real.
        if (look && (look.starters[i] ?? "0") !== "0") { pending.push(`${slot} emptied ${lookNote}`); return; }
        const seen = look ? fit.filter((e) => look.activeIds.includes(e.playerId)) : fit;
        if (seen.length) holes.push(`${slot} empty with ${seen.map((e) => e.name).join("/")} on the bench`);
        else pending.push(`${slot} empty, ${fit.map((e) => e.name).join("/")} active ${lookNote}`);
      });
    }
    out.push({
      name: "empty-slot", ok: holes.length === 0, action: "alert",
      detail: holes.length ? holes.join("; ") : pending.length ? pending.join("; ") : ours ? "every slot that can be filled is filled" : "our roster not in the live read",
    });
  }

  // token
  {
    const v = assessToken(input.token, now);
    const ok = v.inconclusive || (v.usable && v.alert === null);
    out.push({ name: "token", ok, action: "alert", detail: v.summary });
  }

  // proposals: rows we mark proposed must still be on Sleeper
  {
    const open = new Set(input.outstandingOffers.map((o) => o.transactionId));
    const ghosts = input.proposalsDb
      .filter((p) => (p.status === "proposed" || p.status === "open") && p.transactionId && !open.has(p.transactionId))
      .map((p) => p.transactionId as string);
    out.push({
      name: "proposals", ok: ghosts.length === 0, action: "alert",
      detail: ghosts.length ? `recorded as proposed but not on Sleeper: ${ghosts.join(", ")}` : `${open.size} open offer(s) match the ledger`,
    });
  }

  // claim-slots
  {
    const openSlots = Math.max(0, capacity - input.view.active.length);
    // A claim whose seat went to a man off injured reserve and whose cancel
    // Sleeper refused in the minutes before the clear (2026-11-18 03:07 ET,
    // Gesicki) needs no slot: it fails at processing, as the coach decided.
    // `adds` holds one entry per add of a no-drop claim, so the count is
    // what is left of it.
    const refused = (input.cancelRefused ?? []).filter((r) => r.until > now);
    const refusedAdds = new Set(refused.flatMap((r) => r.adds));
    const needing = input.pendingClaims.adds.filter((a) => !refusedAdds.has(a));
    const known = input.pendingClaims.adds.filter((a) => refusedAdds.has(a));
    const knownNote = known.length ? `; ${known.length} more (${known.join(", ")}) left seatless by the coach, cancel refused before the clear, failing at processing` : "";
    const ok = needing.length <= openSlots;
    out.push({
      name: "claim-slots", ok, action: "alert",
      detail: ok
        // The count is claims that name NO drop: only those need a free slot.
        // "0 pending claim(s)" read as "no claims" on 2026-09-30 while two
        // self-financing claims were pending.
        ? `${needing.length} pending claim(s) with no drop, ${openSlots} open slot(s)${knownNote}`
        : `${needing.length} pending claim(s) with no drop need slots but only ${openSlots} open (${needing.join(", ")})${knownNote}`,
    });
  }

  // schedule
  {
    const late: string[] = [];
    for (const job of jobs) {
      const occ = lastOccurrence(job, now);
      if (occ === null) continue;
      if (now <= lateDeadline(job, occ, input.kickoffs)) continue; // still inside its useful window; the loop may yet run it
      if ((input.scheduledRuns[job.name] ?? 0) < occ) late.push(`${job.name} (${Math.round((now - occ) / 3_600_000)} h ago)`);
    }
    out.push({
      name: "schedule", ok: late.length === 0, action: "alert",
      detail: late.length ? `never marked: ${late.join(", ")}` : `${jobs.length} job(s) current`,
    });
  }

  // drops: automatic ones only. A deadline-week trade gives three players
  // away in one write and that is not a cascade.
  {
    const today = automaticDrops(input.dropHistory).filter((d) => now - d.at < DAY_MS);
    const ok = today.length <= DAILY_LIMIT;
    out.push({
      name: "drops", ok, action: "freeze",
      detail: ok ? `${today.length} automatic drop(s) in 24 h (limit ${DAILY_LIMIT})` : `${today.length} automatic drops in 24 h, limit ${DAILY_LIMIT}: ${today.map((d) => d.name).join(", ")}`,
    });
  }

  // drop-freeze: not a failure of the world, a state a human has to clear.
  // Alert-class so it is said once a day and shows in the checks list.
  {
    const f = input.dropFreeze ?? { frozen: false, reason: "" };
    out.push({ name: "drop-freeze", ok: !f.frozen, action: "alert", detail: f.frozen ? f.reason : "drops allowed" });
  }

  // alert-storm
  {
    const ok = input.alertsLastHour <= ALERT_STORM_LIMIT;
    out.push({
      name: "alert-storm", ok, action: "alert",
      detail: ok ? `${input.alertsLastHour} alert(s) in the last hour` : `${input.alertsLastHour} alerts in the last hour, more than ${ALERT_STORM_LIMIT}: something is looping`,
    });
  }

  return out;
}

function nameOf(view: RosterView, id: string): string {
  return view.owned.find((e) => e.playerId === id)?.name ?? id;
}
/** Could this bench man actually start this week? Mirrors the solver's
 *  availabilityOf without needing a projection row. */
const NON_PLAYING = new Set(["OUT", "DOUBTFUL", "IR", "PUP", "NA", "SUS", "DNR", "COV"]);
function startable(e: RosterView["active"][number], week: number): boolean {
  if (e.onIr) return false;
  if (byeWeek(e.team) === week) return false;
  const s = (e.injuryStatus ?? "").trim().toUpperCase();
  return !(s && NON_PLAYING.has(s));
}
// #endregion

// #region dedupe table
export function ensureInvariantTable(db: Database): void {
  db.run("CREATE TABLE IF NOT EXISTS invariant_alerts (name TEXT PRIMARY KEY, last_alert INTEGER NOT NULL)");
}
export function lastInvariantAlert(db: Database, name: string): number {
  ensureInvariantTable(db);
  const row = db.query<{ last_alert: number }, [string]>("SELECT last_alert FROM invariant_alerts WHERE name = ?").get(name);
  return row?.last_alert ?? 0;
}
export function markInvariantAlert(db: Database, name: string, at: number): void {
  ensureInvariantTable(db);
  db.run("INSERT OR REPLACE INTO invariant_alerts (name, last_alert) VALUES (?, ?)", [name, at]);
}
/** Pure: is a push for this invariant due, given when it last went out? */
export function alertDue(lastAlert: number, now: number, dedupeMs = DEDUPE_MS): boolean {
  return now - lastAlert >= dedupeMs;
}
// #endregion

// #region IO wrapper
export interface RunInvariantsDeps {
  alert?: typeof sendAlert;
  freeze?: (reason: string) => Promise<void>;
  frozen?: () => boolean;
  log?: typeof logEvent;
}

/** Evaluate, then act: one push per failing invariant per 24 h, and a DROP
 *  freeze the first time a freeze-class invariant fails while drops are not
 *  already frozen. Returns everything so the daemon can log a one-line
 *  summary. Never throws. */
export async function runInvariants(input: InvariantInput, deps: RunInvariantsDeps = {}): Promise<InvariantResult> {
  const now = input.now ?? Date.now();
  const alert = deps.alert ?? sendAlert;
  const freeze = deps.freeze ?? dropFreezeNow;
  // "Already frozen" means the BREAKER is already set. A human FREEZE must not
  // suppress the marker: when the human lifts FREEZE, a coach that tripped the
  // drops invariant meanwhile has to stay stopped on drops, not resume them.
  const isFrozen = deps.frozen ?? (() => breakerState().frozen);
  const log = deps.log ?? logEvent;
  const checks = evaluateInvariants({ ...input, now });
  const alerted: string[] = [];
  const frozen: string[] = [];
  for (const c of checks) {
    if (c.ok) continue;
    try {
      if (c.action === "freeze" && !isFrozen()) {
        await freeze(`invariant ${c.name}: ${c.detail}`);
        frozen.push(c.name);
        log("system", "drop-freeze", `Drops frozen: ${c.name} failed (${c.detail})`, { name: c.name, detail: c.detail });
      }
      if (alertDue(lastInvariantAlert(input.db, c.name), now)) {
        markInvariantAlert(input.db, c.name, now);
        alerted.push(c.name);
        log("system", "invariant-failed", `${c.name}: ${c.detail}`, { name: c.name, detail: c.detail, action: c.action });
        const title = c.action === "freeze" ? `Coach stopped dropping players: ${c.name}` : `Invariant failed: ${c.name}`;
        await alert(title, c.detail, { level: "now", key: `invariant:${c.name}` });
      }
    } catch (err) {
      console.error(`[invariants] ${c.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ok: checks.every((c) => c.ok), checks, alerted, frozen };
}
// #endregion

// #region collector
/** The live reads behind one evaluation. Everything comes from the same
 *  sources the decision paths use (GraphQL rosters, the token probe, the
 *  ledger tables), so the invariants see what the coach sees. Six network
 *  reads; the daemon runs it every INVARIANT_EVERY polls, not every poll. */
export async function collectInvariantInput(db: Database, gql: Gql, leg: number, kickoffs: number[]): Promise<InvariantInput> {
  const now = Date.now();
  const [league, rosters, state, token] = await Promise.all([
    sleeper.league(config.leagueId),
    leagueRosters(config.leagueId),
    sleeper.nflState(),
    probeToken(),
  ]);
  const mine = rosters.find((r) => r.roster_id === config.rosterId);
  if (!mine) throw new Error(`roster ${config.rosterId} not found in league ${config.leagueId}`);
  const view = buildRosterView(mine);
  const [pendingClaims, offers] = await Promise.all([
    pendingClaimSlots(gql, leg),
    outstandingOffers(gql, leg),
  ]);
  const proposalsDb = readProposals(db);
  const scheduledRuns: Record<string, number> = {};
  try {
    for (const r of db.query<{ job: string; last_run: number }, []>("SELECT job, last_run FROM scheduled_runs").all()) scheduledRuns[r.job] = r.last_run;
  } catch { /* no table yet: every job reads as never run */ }
  return {
    db, league, rosters, state, view, token, pendingClaims,
    outstandingOffers: offers.map((o) => ({ transactionId: o.transactionId })),
    proposalsDb, scheduledRuns, kickoffs,
    dropHistory: dropHistory(),
    dropFreeze: breakerState(),
    reserveHold: currentReserveHold(now),
    reserveIntents: currentReserveIntents(now),
    cancelRefused: cancelRefusals(now),
    guardLook: lastGuardLook(),
    alertsLastHour: alertsLastHour(db, now),
    now,
  };
}

/** trade_proposals rows, with a status when the table has that column. */
function readProposals(db: Database): ProposalRow[] {
  try {
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(trade_proposals)").all().map((c) => c.name);
    if (!cols.includes("transaction_id")) return [];
    const statusCol = cols.includes("status") ? "status" : "NULL AS status";
    return db.query<{ transaction_id: string | null; status: string | null; at: number }, []>(
      `SELECT transaction_id, ${statusCol}, at FROM trade_proposals`,
    ).all().map((r) => ({ transactionId: r.transaction_id, status: r.status, at: r.at }));
  } catch {
    return [];
  }
}
// #endregion
