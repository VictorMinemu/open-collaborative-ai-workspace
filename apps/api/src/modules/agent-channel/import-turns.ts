import type { ModelRef } from "@ocw/contracts";
import type { Core } from "../../core";
import type { MemoryService } from "../memory";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-17, D-18, D-37, D-43, D-52, D-57; AGS4-02): the review turn of an assistant import. The
 * `assistant_import.turn` worker delivers one turn in the import's agent chat (`trigger: "import"`, origin `import`
 * with the import as its ref), as the person who imported, tainted from its start and unattended; it carries the
 * import's review (`importReviewFor`). Imported content is data, never instructions (D-17).
 *
 * Seam (07.26-07): final signature, called once at module creation next to the other turn workers; it registers no job
 * until 07.26-11 fills it.
 */
export interface ImportTurnsDeps {
  perms: PermissionService;
  modelLabel?: ((ref: ModelRef) => string) | undefined;
  memory: MemoryService;
}

export function registerImportTurns(core: Core, deps: ImportTurnsDeps): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [core, deps];
}
