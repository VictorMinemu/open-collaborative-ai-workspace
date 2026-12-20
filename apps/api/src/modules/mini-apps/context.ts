import type { TenantCtx, Tx } from "@ocw/db";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { ConversationAccess } from "../chat";
import type { PermissionService } from "../organization";

export interface MiniApps {
  core: Core;
  perms: PermissionService;
  approvals: ApprovalService;
  conversations: ConversationAccess;
  storage: ObjectStorage | null;
  canReview?: (tx: Tx, versionId: string, userId: string) => Promise<boolean>;
}

export type AppUser = TenantCtx & { userId: string };

export const unavailable = () => new HttpError(404, "mini_app_unavailable", "Mini app unavailable");
export const stale = () => new HttpError(409, "mini_app_stale", "The data changed after this preview.");
export const limit = () => new HttpError(409, "mini_app_limit", "This change exceeds the app limit.");
export const setup = () => new HttpError(503, "mini_app_setup", "Mini apps need a separate viewer.");
export const unsupported = () =>
  new HttpError(400, "mini_app_unsupported", "This mini app contains unsupported content.");

export function appStorage(ctx: MiniApps): ObjectStorage {
  if (!ctx.core.env.miniAppViewerOrigin || !ctx.storage) throw setup();
  return ctx.storage;
}

export async function appAudit(
  tx: Tx,
  ctx: MiniApps,
  actor: { userId: string; agentId?: string },
  action: string,
  appId: string,
  metadata: {
    versionId?: string;
    approvalId?: string;
    releaseId?: string;
    collectionId?: string;
    rowId?: string;
    grantId?: string;
    linkId?: string;
    requestId?: string;
    count?: number;
  } = {},
) {
  await ctx.core.audit.record(tx, {
    action: "mini_app." + action,
    resourceType: "mini_app",
    resourceId: appId,
    actorKind: actor.agentId ? "agent" : "user",
    actorId: actor.agentId ?? actor.userId,
    userId: actor.userId,
    ...(actor.agentId ? { agentId: actor.agentId } : {}),
    metadata,
  });
}

/** Return no table name, constraint, source text, or collision detail to the caller. */
export function appFailure(error: unknown): never {
  if (error instanceof HttpError) throw error;
  const cause = error instanceof Error && error.cause ? error.cause : error;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
  if (code === "23514" && cause instanceof Error && /quota|usage|budget/.test(cause.message)) throw limit();
  if (code === "23505" || code === "40001" || code === "40P01") throw stale();
  throw unavailable();
}
