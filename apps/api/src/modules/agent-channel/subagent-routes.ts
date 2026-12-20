import {
  AgentChannelSubagentLaunch,
  AgentChannelSubagentLaunchResponse,
  AgentChannelSubagentList,
  AgentChannelSubagentListResponse,
  AgentChannelSubagentSend,
  AgentChannelSubagentSendResponse,
  AgentChannelSubagentStop,
  AgentChannelSubagentStopResponse,
  HelperStopRequest,
  Id,
  BUILTIN_TOOLS as T,
} from "@ocw/contracts";
import { z } from "zod";
import { type App, authOf, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { createConversationAccess } from "../chat";
import { cellOf } from "./auth";
import { backgroundCommand, refusedBackground } from "./background-command";
import { listHelpers } from "./helper-view";
import { sendHelper, stopHelper } from "./subagent-mailbox";
import { registerHelperResult } from "./subagent-results";
import { type HelperDeps, helperPolicy, launchHelper } from "./subagents";
import { isActiveTask, lockOrganizationTasks, lockTask, mayStopTask, TASK_CONVERSATION_KINDS } from "./tasks";
import { judgedConversationId } from "./work-session-calls";

export function registerSubagentRoutes(app: App, deps: HelperDeps) {
  const { core } = deps;
  registerHelperResult(app, deps);
  const config = { authz: "cell" as const },
    tags = ["agent-channel"],
    security = [{ cellToken: [] as string[] }];
  app.post(
    "/subagents/launch",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelSubagentLaunch,
        response: { 200: AgentChannelSubagentLaunchResponse },
      },
    },
    async (req) =>
      backgroundCommand(core, cellOf(req), T.subagentLaunch, req.body, async (tx, { turn, task }) =>
        task ? launchHelper(tx, deps, task, turn, req.body) : refusedBackground("not_in_turn"),
      ),
  );
  app.post(
    "/subagents/list",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelSubagentList,
        response: { 200: AgentChannelSubagentListResponse },
      },
    },
    async (req) =>
      backgroundCommand(core, cellOf(req), T.subagentList, req.body, async (tx, { turn, task }) =>
        task && (await helperPolicy(tx, deps, task, turn.eventId))
          ? listHelpers(tx, core, task)
          : refusedBackground("not_in_turn"),
      ),
  );
  app.post(
    "/subagents/send",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelSubagentSend,
        response: { 200: AgentChannelSubagentSendResponse },
      },
    },
    async (req) =>
      backgroundCommand(core, cellOf(req), T.subagentSend, req.body, async (tx, { task }) =>
        task ? sendHelper(tx, deps, task, req.body) : refusedBackground("not_in_turn"),
      ),
  );
  app.post(
    "/subagents/stop",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelSubagentStop,
        response: { 200: AgentChannelSubagentStopResponse },
      },
    },
    async (req) =>
      backgroundCommand(core, cellOf(req), T.subagentStop, req.body, async (tx, { task }) =>
        task ? stopHelper(tx, core, task, req.body) : refusedBackground("not_in_turn"),
      ),
  );
}
export function registerHelperStop(app: App, deps: HelperDeps) {
  const { core, perms } = deps;
  app.post(
    "/bot-tasks/:id/helpers/:helperId/stop",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: {
        tags: ["background"],
        params: z.strictObject({ id: Id, helperId: Id }),
        body: HelperStopRequest,
        response: { 200: AgentChannelSubagentStopResponse },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        await lockOrganizationTasks(tx);
        const task = await lockTask(tx, req.params.id);
        if (task?.kind !== "task" || task.requesterUserId !== userId) throw notFound();
        await createConversationAccess(core).readable(
          req,
          tx,
          await judgedConversationId(tx, task.conversationId),
          { kinds: TASK_CONVERSATION_KINDS },
        );
        if (!(await mayStopTask(tx, core, perms, task, userId))) throw notFound();
        if (!isActiveTask(task)) return refusedBackground("stopped");
        const outcome = await stopHelper(
          tx,
          core,
          task,
          { requestId: req.body.requestId, helperId: req.params.helperId },
          userId,
        );
        if (!outcome.ok) throw notFound();
        return outcome;
      }),
  );
}
