import type { AppReviewSettings } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { AutomationRow, RunRow } from "./actions";

/**
 * The review of a mini app (ADR-0186) as the scheduler sees it: `modules/app-review` does the work. Every call runs in
 * the transaction of the person the automation belongs to.
 */
export interface AppReviewPort {
  /** Why the person of this transaction cannot have this app reviewed in this project, as a sentence; null when they can. */
  refusal(tx: Tx, s: AppReviewSettings): Promise<string | null>;
  /** What the viewer may read of both names; empty otherwise. */
  names(tx: Tx, s: AppReviewSettings): Promise<{ appName: string; projectName: string }>;
  /** Opens a night, or says why there is none. No agent takes a turn. */
  fire(
    tx: Tx,
    p: { run: RunRow; automation: AutomationRow },
    now: Date,
  ): Promise<"nothing_new" | "source_unavailable" | null>;
}
