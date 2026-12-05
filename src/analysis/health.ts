// The health read of a newcomer: what the reporting says about a man we do
// not own, derived to one of three states by code (data/health-read.ts
// healthOf). The model returns facts; this file decides what a fact means.
import { notPlaying } from "./value.ts";

/** clear: nothing in the reporting. doubt: a designation, a missed or limited
 *  practice, or an injury in his last game. over: the reporting says his
 *  season is over. */
export interface Health { state: "clear" | "doubt" | "over"; why: string }

/** Why a newcomer's health is in doubt; null = none known. A live Sleeper
 *  designation always counts, whatever a cached read says. A status in
 *  NOT_PLAYING is not handled here: the existing `held` branch owns it. */
export function healthDoubt(p: { injuryStatus?: string | null; health?: Health }): string | null {
  const status = (p.injuryStatus ?? "").trim();
  if (status && !notPlaying(status)) return `he is listed ${status}`;
  if (p.health && p.health.state !== "clear") return p.health.why;
  return null;
}

/** Why a cut for this newcomer is held, for the callers that act on one
 *  newcomer at a time (the stream's filler, the hand tool). over: the
 *  reporting has his season over. doubt: healthDoubt. unread: no read and no
 *  designation, so his health is unknown. null: clear. */
export type HealthHold = { kind: "over" | "doubt" | "unread"; why: string } | null;
export function healthHold(p: { injuryStatus?: string | null; health?: Health }): HealthHold {
  if (p.health?.state === "over") return { kind: "over", why: p.health.why };
  const doubt = healthDoubt(p);
  if (doubt) return { kind: "doubt", why: doubt };
  return p.health ? null : { kind: "unread", why: "his health has not been read" };
}
