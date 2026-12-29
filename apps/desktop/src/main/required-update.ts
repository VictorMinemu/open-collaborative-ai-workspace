// ADR-0162: a required desktop update. The release says so, never a server: `ocwRequiredBelow: x.y.z` in the channel
// manifest (latest*.yml, staging*.yml) means every installed version older than x.y.z must update. The mark decides
// only when an update this app would install anyway is installed; the source, the version rules and the checks stay
// those of platform-updater.ts. Apps older than ADR-0162 ignore the key. This module reads the mark and keeps the
// schedule of the restart (notice, postponements, waits). It has no timers and no Electron imports.

import { UPDATE_VERSION } from "./update-channel";
import { compareVersions } from "./update-check";

/** Notice before the restart. */
export const REQUIRED_NOTICE_MS = 5 * 60_000;
/** Notice after a wait (a session, unsent text) is over. */
export const REQUIRED_GRACE_MS = 60_000;
/** "Later": how long, and how many times. */
export const REQUIRED_POSTPONE_MS = 60 * 60_000;
export const REQUIRED_POSTPONES = 3;

/** Whether the checked manifest requires `current` to update. A missing, unreadable or impossible mark does not. */
export function isRequiredUpdate(info: unknown, current: string): boolean {
  if (typeof info !== "object" || info === null) return false;
  const { version, ocwRequiredBelow: floor } = info as { version?: unknown; ocwRequiredBelow?: unknown };
  return (
    typeof version === "string" &&
    typeof floor === "string" &&
    UPDATE_VERSION.test(floor) &&
    compareVersions(floor, version) <= 0 &&
    compareVersions(current, floor) < 0
  );
}

export type RequiredWait = "sessions" | "unsent" | "runtime_update";

type State =
  | { kind: "countdown"; at: number }
  | { kind: "postponed"; at: number }
  | { kind: "waiting"; waitingFor: RequiredWait; running: number };

export type RequiredScheduleView =
  | { kind: "countdown"; at: number; canPostpone: boolean }
  | { kind: "postponed"; at: number }
  | { kind: "waiting"; waitingFor: RequiredWait; running: number; canPostpone: boolean };

export class RequiredSchedule {
  private state: State | null = null;
  private left = REQUIRED_POSTPONES;

  /**
   * One daemon status poll with the update ready. `notify`: a countdown started, tell the person. `due`: it ended and
   * no session runs; the caller checks everything else and then restarts, or calls `wait`.
   */
  tick(now: number, running: number): "notify" | "due" | null {
    const s = this.state;
    if (!s || (s.kind === "postponed" && now >= s.at - REQUIRED_NOTICE_MS)) {
      this.state = { kind: "countdown", at: now + REQUIRED_NOTICE_MS };
      return "notify";
    }
    if (s.kind === "postponed" || (s.kind === "countdown" && now < s.at)) return null;
    if (running > 0) {
      this.wait("sessions", running);
      return null;
    }
    if (s.kind === "waiting" && s.waitingFor === "sessions") {
      this.clear(now);
      return null;
    }
    return "due";
  }

  wait(waitingFor: RequiredWait, running = 0): void {
    this.state = { kind: "waiting", waitingFor, running };
  }

  /** What it waited for is over: a short notice again. False when it was not waiting. */
  clear(now: number): boolean {
    if (this.state?.kind !== "waiting") return false;
    this.state = { kind: "countdown", at: now + REQUIRED_GRACE_MS };
    return true;
  }

  postpone(now: number): boolean {
    if (!this.state || this.state.kind === "postponed" || this.left === 0) return false;
    this.left--;
    this.state = { kind: "postponed", at: now + REQUIRED_POSTPONE_MS };
    return true;
  }

  /** A sleep, a cancelled restart, updates turned off: the notice starts over. False when none was running. */
  interrupt(): boolean {
    if (!this.state || this.state.kind === "postponed") return false;
    this.state = null;
    return true;
  }

  view(): RequiredScheduleView | null {
    const s = this.state;
    if (!s || s.kind === "postponed") return s && { ...s };
    return { ...s, canPostpone: this.left > 0 };
  }
}
