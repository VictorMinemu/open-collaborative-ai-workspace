import type { ApiModule, App, Core } from "../../core";
import type { FileRefResolver } from "../../lib/file-refs";
import type { ObjectStorage } from "../artifact";
import { type ConversationAccess, createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import type { SandboxModule } from "../sandbox";
import { registerCopyRoutes } from "./copy-routes";
import { registerPreviewRoutes } from "./preview-route";
import { registerSavedRoutes } from "./saved-routes";
import { registerUploadsRoutes } from "./uploads";

export { createFileRefResolver, type FileRefResolverDeps } from "./refs";
export {
  createSavedFromAttachment,
  listSaved,
  purgeSavedFilesOf,
  type SavedPurge,
  savedKey,
  savedQuota,
} from "./saved";

/**
 * What every Files route group receives (07.25-14): built once by `createFilesModule`, so later plans add routes to
 * their group file without touching this module or app.ts.
 */
export interface FilesRouteCtx {
  core: Core;
  memory: MemoryService;
  sandbox: SandboxModule;
  /** The one object store client (`artifactModule.storage`); null when storage is not configured. */
  storage: ObjectStorage | null;
  /** Chat's read decision for conversations (the attachment root decides through it). */
  access: ConversationAccess;
  /**
   * The one FileRef resolver (`core.fileRefs`): every route that names a file by reference reads it through this.
   * Null only on a hand-built core without it.
   */
  fileRefs: FileRefResolver | null;
}

/**
 * Files (Phase 07.25, D-02, D-07; ADR-0061; AGS3-01, AGS3-02): a person's Saved files (private copies of files they can
 * read, capped per person). Every other root (memory, a bot's sandbox, chat attachments) stays owned and decided by
 * its own module; this module never reads another module's tables.
 */
export function createFilesModule(
  core: Core,
  deps: { memory: MemoryService; sandbox: SandboxModule; storage: ObjectStorage | null },
): ApiModule {
  return {
    name: "files",
    register(app: App) {
      const ctx: FilesRouteCtx = {
        core,
        memory: deps.memory,
        sandbox: deps.sandbox,
        storage: deps.storage,
        access: createConversationAccess(core),
        fileRefs: core.fileRefs ?? null,
      };
      registerSavedRoutes(app, ctx);
      // The groups later plans fill (outline § 3.7): uploads and Send to a chat (28), the HTML preview (27).
      registerUploadsRoutes(app, ctx);
      registerPreviewRoutes(app, ctx);
      registerCopyRoutes(app, ctx);
    },
  };
}
