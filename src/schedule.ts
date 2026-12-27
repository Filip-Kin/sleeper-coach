// In-container scheduling for the weekly in-season locks.
//
// WHY NOT SYSTEMD. Filip: "I want this to run containerized so it's not using my
// systemd timer." So the schedule lives here, driven by the daemon poll loop that
// already runs inside the coach container, with durable state in the coach.db
// that is already there. No cron, no host units, nothing to install, and it
// survives a container restart because "have I run this occurrence yet" is a row
// in SQLite rather than in memory.
//
// WHY THE TIMEZONE WORK IS NOT OPTIONAL. The container runs UTC (verified:
// /etc/timezone is Etc/UTC, TZ unset) while the NFL schedule is Eastern. Worse,
// the 2026 season CROSSES the US DST boundary on 1 November, so a fixed UTC
// offset would silently shift every lock by an hour for the back half of the
// season, including the Sunday main lock. Every occurrence is therefore computed
// against the real IANA zone.
//
// WHY LATE RUNS ARE SKIPPED, not caught up. systemd's Persistent=true is the
// wrong semantic for a lineup lock: setting a lineup AFTER kickoff is worse than
// not setting one, because it can only shuffle players whose games have started.
// Each job declares how late it may still usefully run, and a missed occurrence
// beyond that is skipped with a log line rather than fired.

export const ZONE = process.env.SCHEDULE_TZ ?? "America/New_York";

// The ET wall-clock parts of an instant.
export function partsInZone(at: number, zone = ZONE): { y: number; m: number; d: number; hh: number; mm: number; dow: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short",
  });
  const got: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(at))) got[p.type] = p.value;
  const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    y: Number(got.year), m: Number(got.month), d: Number(got.day),
    hh: Number(got.hour === "24" ? "0" : got.hour), mm: Number(got.minute),
    dow: DOW[got.weekday ?? "Sun"] ?? 0,
  };
}

// The instant at which the given ET wall-clock time occurs. Solved by iteration
// because the offset depends on the answer: guess UTC, see what ET that lands on,
// correct, repeat. Two passes settle it everywhere including DST changeovers.
export function zonedInstant(y: number, m: number, d: number, hh: number, mm: number, zone = ZONE): number {
  let guess = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
  for (let i = 0; i < 3; i++) {
    const p = partsInZone(guess, zone);
    const drift =
      (Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm) - Date.UTC(y, m - 1, d, hh, mm));
    if (drift === 0) break;
    guess -= drift;
  }
  return guess;
}

export interface Job {
  name: string;
  dow: number; // 0 = Sunday, in the schedule timezone
  hour: number; // schedule-timezone wall clock
  minute: number;
  // How late this occurrence may still run and be worth running.
  maxLateMs: number;
  // Spread the actual fire time uniformly across this many ms AFTER the nominal
  // time. Filip's one condition for letting the coach manage: it must not sit on
  // free agents the instant they appear and hoover them up before anyone else
  // has looked. A fixed clock time would be worse than useless once the others
  // notice it, because they could simply set an alarm for one minute earlier.
  // The offset is derived from the occurrence, so it is stable across restarts
  // (a restart must not buy a second, earlier roll) and different every day.
  jitterMs?: number;
  // A jittered job that acts on the free-agent pool: on a day with NFL
  // kickoffs its window ends this long BEFORE the first kickoff after the
  // nominal time, because from a team's kickoff every unrostered player of
  // that team is on waivers until Wednesday (sleeper/rules.ts playerOnWaivers),
  // so a look after the kickoff cannot add him. The lead must cover the second
  // look: an add that costs a player is written only by a confirming run at
  // least MIN_AGE_MS (act/drop-intent.ts, 30 min) after the first, on a later
  // poll. On 2026-10-11 the Sunday slot fell at 20:02 ET, seven hours after
  // the 13:00 kickoffs; the Loveland-for-Andrews swap the rule called for had
  // to be made by hand at 11:36 (fixes/done/2026-10-11-1140-...). A kickoff
  // that leaves less than MIN_JITTER_WINDOW_MS of window (a 09:30 ET London
  // game against a 09:00 start) is ignored: its two teams go to waivers at
  // their kickoff and are claimed instead, as before. See jitterWindow.
  kickoffLeadMs?: number;
  // Why this time, so nobody has to re-derive it later.
  why: string;
}

// Human-readable day for a job's dow, for the boot banner and logs. dow -1 means
// "every day" (pickem-slate, news-refresh and others), which the raw ["Sun",...][dow] lookup rendered
// as "undefined 09:00 ET"; render it as "daily" and any weekday by name.
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function dayLabel(job: Job): string {
  return job.dow === -1 ? "daily" : WEEKDAYS[job.dow] ?? "?";
}

/** The narrowest window a kickoff may leave a jittered job. A kickoff closer
 *  to the nominal time than this (plus the lead) does not end the window. */
export const MIN_JITTER_WINDOW_MS = 60 * 60_000;

/** The width of a job's random window for one occurrence, in ms: jitterMs,
 *  or less when a kickoff ends it early (Job.kickoffLeadMs). `kickoffs` are
 *  game start instants, any week, in any order; only those after the
 *  occurrence that leave at least MIN_JITTER_WINDOW_MS count, and the earliest
 *  of them ends the window kickoffLeadMs before itself. Sunday 09:00 ET with
 *  a 13:00 slate and a 45 min lead: 3 h 15 min, so the look lands by 12:15
 *  and its confirming run by 13:00. Pure. */
export function jitterWindow(job: Job, occurrence: number, kickoffs: number[]): number {
  const full = job.jitterMs ?? 0;
  if (full <= 0) return 0;
  const lead = job.kickoffLeadMs ?? 0;
  if (lead <= 0) return full;
  let width = full;
  for (const k of kickoffs) {
    if (typeof k !== "number" || !Number.isFinite(k)) continue;
    const w = k - lead - occurrence;
    if (w >= MIN_JITTER_WINDOW_MS && w < width) width = w;
  }
  return width;
}

/** A stable pseudo-random offset in [0, jitterWindow) for one occurrence of
 *  one job.
 *
 *  Deterministic on purpose. Restarting the container must not re-roll into an
 *  earlier slot, and two polls a minute apart must agree on whether the job has
 *  come due yet. FNV-1a over the job name and the occurrence: not cryptographic,
 *  and it does not need to be, it only needs to be unpredictable to someone
 *  watching from the outside and stable to us. The same hash scales to the
 *  window of the day, so a game day keeps its draw inside the shorter window
 *  and every caller (the daemon, the invariants, the canary) must pass the
 *  same kickoffs to agree on the slot. */
export function jitterFor(job: Job, occurrence: number, kickoffs: number[]): number {
  const width = jitterWindow(job, occurrence, kickoffs);
  if (width <= 0) return 0;
  const key = `${job.name}:${occurrence}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return Math.floor((h / 0x100000000) * width);
}

// The most recent scheduled occurrence at or before `now`, or null if none in the
// last 8 days (which cannot happen for a weekly job, but keeps the search bounded).
export function lastOccurrence(job: Job, now: number, zone = ZONE): number | null {
  for (let back = 0; back <= 8; back++) {
    const probe = now - back * 86_400_000;
    const p = partsInZone(probe, zone);
    // dow -1 means "every day", used by jobs that are not tied to the NFL week.
    if (job.dow >= 0 && p.dow !== job.dow) continue;
    const at = zonedInstant(p.y, p.m, p.d, job.hour, job.minute, zone);
    if (at <= now) return at;
  }
  return null;
}

/** The instant after which an unrun occurrence is skipped rather than fired:
 *  the drawn slot plus maxLateMs, or the end of the day's random window,
 *  whichever is later. The late allowance alone counted from the slot, and a
 *  game-day window draws its slots early (Sunday in 09:00 to 12:15), so a
 *  daemon or token held for two hours after a 09:22 slot skipped the look at
 *  11:22 with the pool open until 13:00. Inside the window the job is never
 *  skipped; past it the allowance runs as before. One rule for the due check,
 *  the invariants and the canary. Pure. */
export function lateDeadline(job: Job, occurrence: number, kickoffs: number[]): number {
  const jitter = jitterFor(job, occurrence, kickoffs);
  return occurrence + Math.max(jitter + job.maxLateMs, jitterWindow(job, occurrence, kickoffs));
}

export interface DueVerdict {
  due: boolean;
  occurrence: number | null;
  reason: string;
}

// Should this job run right now, given when it last ran? `kickoffs` are the
// game start instants the window rule reads (jitterWindow); a job without
// kickoffLeadMs ignores them.
export function isDue(job: Job, now: number, lastRun: number, kickoffs: number[], zone = ZONE): DueVerdict {
  const occ = lastOccurrence(job, now, zone);
  if (occ === null) return { due: false, occurrence: null, reason: "no occurrence in the search window" };
  if (lastRun >= occ) return { due: false, occurrence: occ, reason: "already ran this occurrence" };

  // A jittered job does not run at its nominal time; it runs somewhere in the
  // window after it. Everything downstream still keys off the nominal
  // occurrence, so "already ran this occurrence" keeps working unchanged.
  const jitter = jitterFor(job, occ, kickoffs);
  if (now < occ + jitter) {
    const width = jitterWindow(job, occ, kickoffs);
    const shortened = width < (job.jitterMs ?? 0) ? ` (ends ${Math.round((job.kickoffLeadMs ?? 0) / 60000)} min before the day's first kickoff)` : "";
    return {
      due: false,
      occurrence: occ,
      reason: `holding ${Math.round((occ + jitter - now) / 60000)} more min of this occurrence's ${(width / 3_600_000).toFixed(1)}h random window${shortened}`,
    };
  }

  const late = now - (occ + jitter);
  const deadline = lateDeadline(job, occ, kickoffs);
  if (now > deadline) {
    const until = deadline > occ + jitter + job.maxLateMs ? "the end of the day's random window" : `the ${Math.round(job.maxLateMs / 60000)} min useful window after the slot`;
    return {
      due: false,
      occurrence: occ,
      reason: `missed by ${Math.round(late / 60000)} min, past ${until}; skipping rather than acting late`,
    };
  }
  return {
    due: true,
    occurrence: occ,
    reason: jitter
      ? `due, ${Math.round(late / 60000)} min after this occurrence's randomised slot (${Math.round(jitter / 60000)} min past ${job.hour}:${String(job.minute).padStart(2, "0")} ${zone})`
      : `due, ${Math.round(late / 60000)} min after the ${job.hour}:${String(job.minute).padStart(2, "0")} ${zone} lock`,
  };
}

const MIN = 60_000;
const HOUR = 60 * MIN;

// The weekly locks. Times are Eastern because the NFL schedule is.
export const JOBS: Job[] = [
  {
    name: "lineup-thursday", dow: 4, hour: 16, minute: 0, maxLateMs: 4 * HOUR,
    why: "Thursday Night Football kicks off 20:15 ET, so 16:00 leaves four hours and the late window closes before kickoff.",
  },
  {
    name: "lineup-sunday", dow: 0, hour: 11, minute: 0, maxLateMs: 2 * HOUR,
    why: "The main lock. Sunday early games start 13:00 ET, so 11:00 gives two hours and the late window ends at kickoff.",
  },
  {
    name: "inactive-sunday", dow: 0, hour: 18, minute: 45, maxLateMs: 1 * HOUR,
    why: "Late-window games start 20:20 ET; catch confirmed inactives among late starters.",
  },
  {
    name: "inactive-monday", dow: 1, hour: 19, minute: 0, maxLateMs: 1 * HOUR,
    why: "Monday Night Football kicks off 20:15 ET.",
  },
  {
    // The pick'em pool keeps only ONE scheduled pass. The passes that matter are
    // driven off real kickoff times by the daemon (pickemTriggerDue), because a
    // fixed timetable cannot support a tight window: with passes hours apart, a
    // twenty-minute window would mean almost no game ever got its final pick.
    //
    // This daily pass is the backstop that makes the tight window safe. It
    // guarantees a full provisional slate exists, and it refreshes the kickoff
    // cache the trigger reads, which is also how flex scheduling gets picked up.
    name: "pickem-slate", dow: -1, hour: 9, minute: 0, maxLateMs: 14 * HOUR,
    why: "Daily backstop: fills any blank game with a favourite (which leaks nothing) and refreshes the kickoff cache that drives the real pre-kickoff passes.",
  },
  {
    // Offers of our own. Wednesday morning, after Tuesday night waivers have
    // settled, so the rosters it reasons about are the ones people actually
    // have. Late tolerance is generous because being a few hours late costs
    // nothing: this is not a deadline, it is an opportunity.
    name: "trade-propose", dow: 3, hour: 10, minute: 0, maxLateMs: 10 * HOUR,
    why: "Weekly outbound offers, after waivers settle so rosters are stable. Self-limiting: at most two of our offers outstanding, one per rival, nothing repeated for 21 days, and nothing sent unless the other side gains too.",
  },
  {
    name: "waiver-compute", dow: 2, hour: 2, minute: 0, maxLateMs: 12 * HOUR,
    why: "Read-only planning, so being late costs nothing; it just needs to precede the submit.",
  },
  {
    // The news dossier is rebuilt before anything else acts on the day: before
    // the earliest free-agent slot (09:00) and before any trade is evaluated.
    // It was hand-written on draft day and never touched; Filip: "we should fix
    // the news feed to refresh automatically like every morning or something".
    // Late tolerance is generous because a late refresh still beats none.
    name: "news-refresh", dow: -1, hour: 7, minute: 0, maxLateMs: 6 * HOUR,
    why: "Daily rebuild of the news dossier from the Sleeper dump plus a web research pass, so trades and waivers are graded on this week's facts rather than draft day's.",
  },
  {
    // FREE AGENTS ARE RANDOMISED. This is Filip's one condition for letting the
    // coach manage the team: it must not sit on the wire and take every dropped
    // player the second he appears, before a human has even looked. Unlike a
    // waiver claim, a free-agent add is first come first served, so a bot on a
    // fixed clock would win every race and, worse, be trivially beaten once the
    // others noticed and set an alarm a minute earlier. So the run happens at an
    // unpredictable point inside a TWELVE hour window, 09:00 to 21:00 ET,
    // different every day and stable across restarts (see jitterFor).
    //
    // The window placement matters as much as its width. An earlier version ran
    // 10:00 to 18:00, which was uniform but always landed inside the working
    // day: the others check their phones in the evening, so the coach would have
    // taken every overnight drop while they were at work, and only evening drops
    // would ever have been safe. 09:00 to 21:00 spans the hours humans actually
    // look, so sometimes they get there first and sometimes we do, and it still
    // never fires at 4am when nobody could possibly compete.
    //
    // Daily, because free agents appear continuously, and one add per pass at an
    // unguessable time is both fair and effective.
    //
    // On a game day the window ends 45 minutes before the day's first kickoff
    // (Job.kickoffLeadMs, jitterWindow): a Sunday look is somewhere in 09:00 to
    // 12:15 ET, a Thursday or Monday one in 09:00 to 19:30. From kickoff the
    // pool is locked until Wednesday, so a later look can add nobody who
    // plays, and the 45 minutes hold the confirming run (30 min after the
    // first look, on a later poll) before the lock too. Still random inside
    // the window, still the same draw after a restart, still never before
    // 09:00, and never skipped as late while the window is open (lateDeadline).
    //
    // ONE ADD RUNS OUTSIDE THIS PASS (act/stash-react.ts). When a man of ours
    // becomes IR-eligible after the pass, his seat is gone at his kickoff, so
    // the daemon may then write a stash + free add with no drop, two looks. It
    // is not a race: the trigger is our own man's status, and the newcomer
    // must be one the last pass already saw free (act/stash-add.ts, no league
    // drop since). This pass stays once a day and may write what it could
    // before. One change in timing: a stash add whose second look meets a
    // game in progress keeps its record, and the confirm loop writes it when
    // the lock lifts (up to 6 h) instead of losing the move.
    name: "free-agent", dow: -1, hour: 9, minute: 0, jitterMs: 12 * HOUR, maxLateMs: 2 * HOUR, kickoffLeadMs: 45 * MIN,
    why: "Costless free-agent adds only, fired at a random point between 09:00 and 21:00 ET, or 45 min before the day's first kickoff when that is earlier, so the humans genuinely get a shot at the wire and the look still lands before the pool locks. Claims are unaffected: they resolve by waiver_position at the clear time, so their timing changes nothing for anyone.",
  },
  {
    name: "waiver-submit", dow: 2, hour: 20, minute: 0, maxLateMs: 6 * HOUR,
    why: "Waivers clear Wednesday 07:00 GMT, which is Wednesday 02:00 ET in winter and 03:00 ET in summer, so Tuesday 20:00 ET is six to seven hours ahead of the cutoff.",
  },
  {
    name: "alert-digest", dow: -1, hour: 9, minute: 0, maxLateMs: 6 * HOUR,
    why: "One morning push with everything recorded at digest level or muted by the hourly budget, instead of a phone buzzing per event.",
  },
];
