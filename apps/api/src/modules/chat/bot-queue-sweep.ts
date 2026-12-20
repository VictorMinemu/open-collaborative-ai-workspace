import type { Core } from "../../core";
import { dispatchQueueHead } from "./bot-queue";

/** The global finder returns keys only. Every read and change happens in the queue's tenant. */
export async function sweepBotQueues(core: Core) {
  const due = await core.db.pool.query<{
    organization_id: string;
    agent_id: string;
    conversation_id: string;
  }>("select * from app.due_bot_chat_queues(null,200)");
  for (const row of due.rows)
    await dispatchQueueHead(core, {
      organizationId: row.organization_id,
      conversationId: row.conversation_id,
      agentId: row.agent_id,
    });
}
export function registerBotQueueSweep(core: Core) {
  core.jobs.schedule("bot_chat_queue.sweep", "* * * * *");
  core.jobs.work("bot_chat_queue.sweep", () => sweepBotQueues(core));
}
