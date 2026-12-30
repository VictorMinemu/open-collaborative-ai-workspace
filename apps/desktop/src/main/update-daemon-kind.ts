// What an app update finds on this computer (ADR-0046, ADR-0162). Pure: only a runtime started by hand is called one,
// so the sentence the person reads is true and names something they can do.

import { START_PATIENCE_MS } from "../shared/runtime-problem";
import type { DaemonKind } from "./app-update";
import type { SupervisorState } from "./supervisor";

export interface UpdateDaemonInputs {
  state: SupervisorState;
  /** A runtime with no receipt of this app. */
  external: boolean;
  /** The person's start, pause or stop, an unpair or a pairing is under way. */
  changing: boolean;
  paused: boolean;
  /** Protected storage allows a launch and a proof. */
  storageReady: boolean;
  waitingToRestart: boolean;
  /** How long the runtime has been in this state. */
  waitedMs: number;
}

export function updateDaemonKind(i: UpdateDaemonInputs): DaemonKind {
  if (i.external) return "external_install";
  if (i.changing) return "changing";
  if (!i.storageReady) return "unanswered";
  if (i.state === "running") return "ours";
  if (i.state === "stopped") return i.paused ? "paused" : "stopped";
  // It fails on every start and none is running now: the update that repairs it must be able to install.
  // `stopForInstall` proves again that no runtime owns this installation.
  if (i.waitingToRestart) return "stopped";
  if (i.state === "starting" && i.waitedMs < START_PATIENCE_MS) return "changing";
  return "unanswered";
}
