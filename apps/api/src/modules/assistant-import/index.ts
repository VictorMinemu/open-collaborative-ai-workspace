import { TURN_IMPORT_REVIEW_FILES_MAX, TurnImportReview } from "@ocw/contracts";
import { assistantImportFiles, assistantImports, type Tx } from "@ocw/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { ApiModule, App, Core } from "../../core";
import type { OriginNameResolver, OriginNameResult } from "../../lib/origin-names";
import type { ObjectStorage } from "../artifact";
import type { MemoryService } from "../memory";
import { registerImportJobs } from "./jobs";
import { SOURCE_LABELS } from "./layout";
import { registerImportRoutes } from "./routes";
import type { ImportCtx } from "./service";

export { SOURCE_LABELS } from "./layout";
export {
  countsSentence,
  IMPORT_TURN_WAIT_DAYS,
  type ImportCtx,
  importFolder,
  openImportChat,
  previewOf,
  rawKey,
  StoredPreview,
  storedPreviewHash,
  withinTurnWait,
} from "./service";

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
 * Mounted once in app.ts (07.26-07) with its routes and the parse worker (07.26-11).
 */
export function createAssistantImportModule(
  core: Core,
  deps: { memory: MemoryService; storage: ObjectStorage | null },
): ApiModule {
  const ctx: ImportCtx = { core, memory: deps.memory, storage: deps.storage };
  return {
    name: "assistant-import",
    register(app: App) {
      // 07.26-11: create, uploaded, get and apply (R9), and the bounded parse worker; 07.26-26: paste, discard, the
      // list, undo and the hourly retention sweep.
      registerImportRoutes(app, ctx);
      registerImportJobs(ctx);
      // 07.26-26 (D-37, UI-SPEC R3): the `import` origin chip is named with its source only for the import's owner.
      core.originNames?.register("import", importOriginNames());
    },
  };
}

/**
 * The `import` origin chips' names (D-20, D-37): per import id, its source's label ("ChatGPT") when the viewer owns
 * the import, read in the viewer's own transaction (the explicit owner filter, the owner-only policy as the backstop);
 * any other id is not answered, so another reader's chip shows its kind only. Never the import's content.
 */
export function importOriginNames(): OriginNameResolver {
  return async (tx, viewerUserId, refIds) => {
    const rows = await tx
      .select({ id: assistantImports.id, source: assistantImports.source })
      .from(assistantImports)
      .where(and(inArray(assistantImports.id, refIds), eq(assistantImports.ownerUserId, viewerUserId)));
    return new Map<string, OriginNameResult>(rows.map((r) => [r.id, { name: SOURCE_LABELS[r.source] }]));
  };
}

/**
 * What an import review turn carries: the contracts' `TurnImportReview` (the import, its source's label and the
 * scope-relative memory paths it wrote, never file content). The 07.26-07 seam's name stays as an alias.
 */
export type ImportReviewSeam = TurnImportReview;

/**
 * The review an `import` turn of `agentId` for `userId` carries (D-18), or null when there is none: an unknown import,
 * another person's (the owner filter, the owner-only policy as the backstop), another agent's, or one not `applied`
 * (not yet, or undone). Read in the caller's transaction, as its tenant. The files are the paths the import recorded,
 * in path order, at most 300; never their content (reading one through a memory tool taints the turn).
 */
export async function importReviewFor(
  tx: Tx,
  p: { agentId: string; userId: string; importId: string },
): Promise<TurnImportReview | null> {
  const [row] = await tx
    .select({
      status: assistantImports.status,
      agentId: assistantImports.agentId,
      source: assistantImports.source,
    })
    .from(assistantImports)
    .where(and(eq(assistantImports.id, p.importId), eq(assistantImports.ownerUserId, p.userId)))
    .limit(1);
  if (row?.status !== "applied" || row.agentId !== p.agentId) return null;
  const files = await tx
    .select({ path: assistantImportFiles.path })
    .from(assistantImportFiles)
    .where(and(eq(assistantImportFiles.importId, p.importId), eq(assistantImportFiles.ownerUserId, p.userId)))
    .orderBy(asc(assistantImportFiles.path))
    .limit(TURN_IMPORT_REVIEW_FILES_MAX);
  if (files.length === 0) return null;
  return TurnImportReview.parse({
    importId: p.importId,
    sourceLabel: SOURCE_LABELS[row.source],
    files: files.map((f) => ({ path: f.path })),
  });
}
