import type { App, Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import type { createFileOps } from "./files";
import type { MemoryService } from "./index";

/** The memory module's file operations (`createFileOps`), which the profile writes through. */
type FileOps = ReturnType<typeof createFileOps>;

/**
 * Phase 07.26 (D-06, D-07, D-08, D-47, D-53, D-54, D-56; AGS4-01): a person's profile with their personal agent, the
 * `PROFILE.md` file of their private memory scope with it (fixed sections, 4 KiB, a 409 on a stale version), written
 * only by the platform-owned `profile` card the person saves (`memory.profile` approval kind) and read by every turn.
 *
 * - `registerProfile`: at memory service creation, next to the `memory.write` kind; returns `MemoryService.profile`.
 *   Filled by 07.26-10 (the card's view and kind) and 07.26-23 (save, edit, dismiss).
 * - `registerProfileRoutes`: the person's profile routes under `/api/v1`. Filled by 07.26-23.
 *
 * Seam (07.26-07): final signatures, each called once; they register no kind and no route, and the service is empty,
 * until their plans fill them.
 */
export function registerProfile(deps: {
  core: Core;
  perms: PermissionService;
  files: FileOps;
  approvals: ApprovalService;
}) {
  // Empty until its plan fills it (07.26-07 seam).
  void deps;
  return {};
}

/** The memory service's profile part (what `registerProfile` returns). */
export type ProfileService = ReturnType<typeof registerProfile>;

export function registerProfileRoutes(app: App, ctx: { core: Core; memory: MemoryService }): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [app, ctx];
}
