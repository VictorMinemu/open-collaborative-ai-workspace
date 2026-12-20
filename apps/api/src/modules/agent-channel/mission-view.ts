import { BackgroundTaskView, IdParams } from "@ocw/contracts";
import { botTasks as B, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { authOf, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { createConversationAccess } from "../chat";
import type { PermissionService } from "../organization";
import { helperAvailability, helperViews } from "./helper-view";
import { TASK_CONVERSATION_KINDS } from "./tasks";
import { judgedConversationId } from "./work-session-calls";

export async function backgroundTask(tx: Tx, id: string) {
  const [task] = await tx
    .select()
    .from(B)
    .where(and(eq(B.id, id), eq(B.kind, "task")))
    .for("share");
  if (!task) throw notFound();
  return task;
}

/** Stage one resolves the reader in the conversation. The second transaction
 * enters the task owner's restrictive rows only for a checked projection and
 * rechecks the viewer against the live authorized audience under the lock. */
export function registerBackgroundView(app: App, core: Core, perms: PermissionService) {
  app.get(
    "/bot-tasks/:id/background",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags: ["background"], params: IdParams, response: { 200: BackgroundTaskView } },
    },
    async (req, reply) => {
      const { organizationId } = tenant(req),
        viewerId = authOf(req).userId;
      const access = createConversationAccess(core);
      reply.header("cache-control", "no-store");
      const task = await core.db.withTenant(tenant(req), async (tx) => {
        const task = await backgroundTask(tx, req.params.id);
        await access.readable(req, tx, await judgedConversationId(tx, task.conversationId), {
          kinds: TASK_CONVERSATION_KINDS,
        });
        return task;
      });
      const projection = await core.db.withTenant(
        { organizationId, userId: task.requesterUserId },
        async (tx) => {
          const current = await backgroundTask(tx, task.id);
          if (
            current.requesterUserId !== task.requesterUserId ||
            current.conversationId !== task.conversationId ||
            current.agentId !== task.agentId
          )
            throw notFound();
          const mission = current.missionAttached
            ? await core.missionCommands?.view(tx, task.id, viewerId)
            : null;
          if (current.missionAttached && !mission) throw notFound();
          if (
            !(await access.isReadable(tx, viewerId, await judgedConversationId(tx, task.conversationId), {
              kinds: TASK_CONVERSATION_KINDS,
            }))
          )
            throw notFound();
          const helpers = current.helpersAttached
            ? await helperViews(tx, { core, perms }, current, viewerId)
            : [];
          return BackgroundTaskView.parse({
            conversationId: current.conversationId,
            taskId: task.id,
            mission,
            helpers,
            unavailable: await helperAvailability(tx, { core, perms }, current, viewerId, helpers),
          });
        },
      );
      if (projection.helpers.some((h) => h.approvalId))
        await core.db.withTenant(tenant(req), async (tx) => {
          await access.readable(req, tx, await judgedConversationId(tx, task.conversationId), {
            kinds: TASK_CONVERSATION_KINDS,
          });
          for (const h of projection.helpers) {
            if (h.approvalId && !(await core.helperApprovalVisible?.(tx, h.approvalId, viewerId)))
              h.approvalId = null;
          }
        });
      return projection;
    },
  );
}
