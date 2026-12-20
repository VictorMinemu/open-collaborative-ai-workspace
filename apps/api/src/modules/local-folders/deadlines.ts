import { FOLDER_LIMITS } from "@ocw/contracts";

// Independent OS clocks can disagree even on the same physical host. Issue a
// slightly shorter grant so the daemon can reject overlong and expired grants
// without a grace period. Anchor replays to the same persisted timestamp.
const clockMarginMs = 2000;
export function folderServiceDeadline(issuedAt: number, phase: "stage" | "execution") {
  const limit = phase === "stage" ? FOLDER_LIMITS.claimMs : FOLDER_LIMITS.executionMs;
  return issuedAt + limit - clockMarginMs;
}
