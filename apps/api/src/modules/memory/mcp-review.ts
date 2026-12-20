import { Id } from "@ocw/contracts";
import { memoryFiles, type memoryProposals, type Tx, workSessions } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { orgResource, type PermissionService } from "../organization";
import { sessionFacts } from "../work-session";
import { withPersonalOwner } from "./access";
import { mcpNoteSource, retainsMcpNote } from "./mcp-memory";
import { protectedWorkspaceNote } from "./member-memory";

const Grant = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("device"), workSessionId: Id, deviceId: Id }),
  z.strictObject({
    kind: z.literal("client"),
    linkId: Id,
    policyId: Id,
    generation: z.int().positive(),
    revision: z.int().positive(),
  }),
]);
export type WorkspaceReview = z.infer<typeof Grant>;

/** A reviewer cannot lend the original author access to a file or revive a withdrawn link.
 * The grant is metadata only. The proposal remains an ordinary memory.write request. */
export async function mayApplyWorkspaceReview(
  tx: Tx,
  perms: PermissionService,
  p: typeof memoryProposals.$inferSelect,
) {
  if (p.workspaceReview === null) return true;
  const parsed = Grant.safeParse(p.workspaceReview);
  const userId = p.requestedForUserId,
    fileId = p.fileId,
    version = p.baseVersion;
  if (
    !parsed.success ||
    !userId ||
    !fileId ||
    version === null ||
    p.requestedByAgentId ||
    p.personalOwnerUserId ||
    protectedWorkspaceNote(p.path)
  )
    return false;
  const grant = parsed.data;
  return withPersonalOwner(tx, userId, async () => {
    const user = { kind: "user" as const, userId };
    if (!(await perms.decide(tx, user, "org.read", orgResource())).allowed) return false;
    if (grant.kind === "device") {
      const [session] = await tx
        .select({ id: workSessions.id, deviceId: workSessions.deviceId, createdBy: workSessions.createdBy })
        .from(workSessions)
        .where(
          and(
            eq(workSessions.id, grant.workSessionId),
            eq(workSessions.deviceId, grant.deviceId),
            isNull(workSessions.startedByAgentId),
          ),
        )
        .for("share");
      if (
        !session ||
        !(
          await perms.decide(
            tx,
            user,
            "work_session.read",
            await sessionFacts(tx, userId, session, "mcp__ocw__memory"),
          )
        ).allowed
      )
        return false;
    } else {
      const result = await tx.execute(
        sql`select app.mcp_active_consent(${grant.linkId}::uuid,${grant.revision},${grant.policyId}::uuid,${grant.generation},'memory:propose',${p.scopeId}::uuid) as manager`,
      );
      const manager = Id.safeParse(result.rows[0]?.manager);
      if (
        !manager.success ||
        !(await perms.decide(tx, { kind: "user", userId: manager.data }, "mcp.manage", orgResource())).allowed
      )
        return false;
    }
    const [file] = await tx
      .select({ id: memoryFiles.id })
      .from(memoryFiles)
      .where(
        and(
          eq(memoryFiles.id, fileId),
          eq(memoryFiles.scopeId, p.scopeId),
          eq(memoryFiles.path, p.path),
          eq(memoryFiles.version, version),
          isNull(memoryFiles.personalOwnerUserId),
          eq(memoryFiles.outsideContent, false),
          isNull(memoryFiles.deletedAt),
        ),
      )
      .for("update");
    return !!file && (await retainsMcpNote(tx, userId, mcpNoteSource(p.scopeId, fileId, version), true));
  });
}
