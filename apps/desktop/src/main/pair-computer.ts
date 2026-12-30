// ADR-0185: "Connect this computer" on the agent's card. The person answers a native question; then the app approves the
// request it started itself, as the member signed in to its main window. The page gets a state, never a code.

import type { OwnPairingRequest } from "@ocw/contracts";
import type { EnrollArgs, EnrollResult, PairComputerResult } from "../shared/ipc";

export interface PairComputerDeps {
  /** The page that asked is still there, with the same person signed in. */
  active: () => boolean;
  /** False while the person has the runtime paused or stopped: only the native menu starts it again. */
  running: () => boolean;
  /** The workspace refused or removed this computer. */
  removed: () => boolean;
  enrollment: () => { handle(args: EnrollArgs): EnrollResult; settled(): Promise<void> };
  deviceName: string;
  /** The native question. */
  confirm: () => Promise<boolean>;
  approve: (request: OwnPairingRequest) => Promise<boolean>;
  /** The native pairing window, for what needs a person's own review there. */
  openWindow: () => void;
  pause?: () => Promise<void>;
}

/** The server answers the start in well under this; it is not the time the person has. */
const START_STEPS = 150;
const wait = () => new Promise<void>((done) => setTimeout(done, 100));

export async function pairComputer(deps: PairComputerDeps): Promise<PairComputerResult> {
  const { active, running, enrollment, deviceName: name, pause = wait } = deps;
  if (!active()) return { state: "canceled" };
  if (!running()) return { state: "stopped" };
  const inWindow = (): PairComputerResult => {
    deps.openWindow();
    return { state: "window" };
  };
  const status = () => enrollment().handle({ action: "status" });
  const isNew = (view: EnrollResult) => view.state === "ready" && view.intent === "new" && !view.recovery;
  if (deps.removed()) return inWindow();
  const before = status();
  // Linked already: its runtime only has to reach the workspace.
  if (
    before.state === "complete" ||
    (before.state === "ready" && before.intent === "reconnect" && !before.recovery)
  )
    return { state: "connecting" };
  if (!isNew(before)) return inWindow();

  if (!(await deps.confirm()) || !active()) return { state: "canceled" };
  if (!running()) return { state: "stopped" };
  // The native window may have started one while the question was open.
  if (!isNew(status())) return inWindow();

  const flow = enrollment();
  let view = flow.handle({ action: "start", intent: "new", deviceName: name });
  for (let step = 0; view.state === "working" && step < START_STEPS; step++) {
    await pause();
    view = status();
  }
  const stop = async (): Promise<PairComputerResult> => {
    flow.handle({ action: "cancel" });
    await flow.settled();
    return { state: active() ? "failed" : "canceled" };
  };
  if (view.state !== "waiting" || !active()) return stop();
  const { userCode, fingerprint } = view;
  if (!(await deps.approve({ userCode, fingerprint, name }))) return stop();
  await flow.settled();
  return { state: status().state === "complete" ? "connecting" : "failed" };
}
