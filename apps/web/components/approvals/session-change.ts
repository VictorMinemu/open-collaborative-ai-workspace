import type { WorkZoneOperation } from "@ocw/contracts";

/** What approving one proposed change to a Work Zone session is called, and what it did (ADR-0129). */
export const SESSION_CHANGE: Record<WorkZoneOperation, { approve: string; applied: string }> = {
  // Queued, steered or held by the queue: the session itself says what happened to it.
  prompt: { approve: "Send prompt", applied: "Prompt sent to the session" },
  interrupt: { approve: "Stop turn", applied: "Stop requested. Open the session to confirm." },
  edit_prompt: { approve: "Save prompt", applied: "Prompt updated" },
  cancel_prompt: { approve: "Cancel prompt", applied: "Prompt canceled" },
  run_next: { approve: "Run next", applied: "Prompt moved to the front" },
  settings: { approve: "Change settings", applied: "Settings changed" },
  rename: { approve: "Rename session", applied: "Session renamed" },
  settle: { approve: "Settle session", applied: "Session settled" },
  reopen: { approve: "Move back to active", applied: "Session moved back to active" },
  archive: { approve: "Archive session", applied: "Session archived" },
};

const FAILED: Record<string, string> = {
  version_conflict: "The session changed. Ask for a new review.",
  turn_changed: "That turn already ended. Ask for a new review.",
  prompt_not_queued: "That prompt is no longer waiting.",
  not_allowed: "You can no longer make this change.",
  author_not_allowed: "The prompt’s author can no longer use this session.",
  session_archived: "This session is archived.",
  session_ended: "This session ended.",
  mode_not_raised: "An agent can’t raise the permission mode. Change it in the session.",
  interrupt_pending: "A stop was already requested.",
};

/** Why an approved change was not applied; never an API code. */
export const sessionChangeFailed = (code: string | null | undefined) =>
  FAILED[code ?? ""] ?? "The session was not changed.";

/** The heading of each side of the change's text. */
export function sessionTextLabel(action: WorkZoneOperation, side: "current" | "proposed"): string {
  if (action === "rename") return side === "current" ? "Current title" : "New title";
  if (side === "proposed") return action === "edit_prompt" ? "New prompt" : "Prompt";
  return action === "edit_prompt" ? "Current prompt" : "Waiting prompt";
}
