import type { Tx } from "@ocw/db";
import type { ApiModule, App, Core } from "../../core";
import type { ObjectStorage } from "../artifact";
import type { MemoryService } from "../memory";

/**
 * assistant-import module (Phase 07.26, D-14 … D-20, D-52, D-57; AGS4-02): a person brings what another assistant knows
 * about them (a ChatGPT or Claude export, or a pasted answer) into their personal agent's memory. The archive is parsed
 * in a bounded child (07.26-06), the result lands as files the person reviews, and the agent gets one review turn in the
 * import's own agent chat (07.26-11); the routes (07.26-25) and the undo and retention sweeps (07.26-26) follow.
 * Imported content is data, never instructions (D-17): it is never placed in a prompt as an instruction, and every turn
 * that reads it is tainted.
 *
 * This module never imports the Agent Channel (which imports it for the review turn, 07.26-10 on) and never another
 * module's internal file.
 *
 * Seam (07.26-07): mounted once in app.ts with no routes; `importReviewFor` answers null for every turn until 07.26-11.
 */
export function createAssistantImportModule(
  core: Core,
  deps: { memory: MemoryService; storage: ObjectStorage | null },
): ApiModule {
  // Empty until its plans fill it (07.26-07 seam).
  void [core, deps];
  return {
    name: "assistant-import",
    register(app: App) {
      void app;
    },
  };
}

/**
 * What an import review turn carries (07.26-11 switches this to the contracts' `TurnImportReview`, structurally the
 * same): the import, a label of its source and the repo-relative memory paths it wrote. Never file content.
 */
export interface ImportReviewSeam {
  importId: string;
  sourceLabel: string;
  files: Array<{ path: string }>;
}

/**
 * The review an `import` turn of `agentId` for `userId` carries, or null when there is none (an unknown import, another
 * person's, another agent's, or one already reviewed). Read in the caller's transaction, as its tenant.
 *
 * Seam (07.26-07): always null until 07.26-11 fills it.
 */
export async function importReviewFor(
  tx: Tx,
  p: { agentId: string; userId: string; importId: string },
): Promise<ImportReviewSeam | null> {
  void [tx, p];
  return null;
}
