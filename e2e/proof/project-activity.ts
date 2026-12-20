import { type APIRequestContext, expect } from "@playwright/test";
import { Message, MessagePage } from "../../packages/contracts/src/chat";
import { ledgerFor } from "../support/files-connectors";
import { asSuperuser } from "../support/superuser";

/** Two ordinary personal turns on the same installed plugin after the private lanes have closed. */
export async function checkProjectActivity(
  api: APIRequestContext,
  userId: string,
  agentId: string,
  dmId: string,
) {
  const conversation = `/api/v1/conversations/${dmId}/messages`;
  async function run(body: string) {
    const sent = await api.post(conversation, { data: { body } });
    expect(sent.status()).toBe(200);
    const source = Message.parse(await sent.json());
    const completed = async () => {
      // A normal DM attaches its first reply to the activity. The turn-level pointer belongs to consult chains.
      const { rows } = await asSuperuser<{
        event_id: string;
        reply_message_id: string;
        summary_absent: boolean;
      }>(
        `select t.event_id, a.reply_message_id,
                (a.reasoning_text is null and a.reasoning_ms is null) as summary_absent
         from app.agent_turns t
         join app.bot_turn_activity a on a.event_id=t.event_id and a.organization_id=t.organization_id
           and a.agent_id=t.agent_id and a.conversation_id=t.conversation_id
         where t.message_id=$1 and t.conversation_id=$2 and t.agent_id=$3 and t.user_id=$4
           and t.private_kind is null and t.done_at is not null and t.stopped_at is null
           and a.reply_message_id is not null and not a.running`,
        [source.id, dmId, agentId, userId],
      );
      return rows;
    };
    await expect.poll(async () => (await completed()).length, { timeout: 65000 }).toBe(1);
    const [turn] = await completed();
    if (!turn) throw new Error("The completed owner turn disappeared");
    // The installed 2026.9.7 channel has no command or operator authority. It
    // suppresses configured summaries even for a single reader. Check both
    // persistence and projection. The delivery replay and chat/activity.int
    // exercise a provider that explicitly supplies the same synthetic label.
    expect(turn.summary_absent).toBe(true);
    const result = await api.get(conversation);
    expect(result.status()).toBe(200);
    const reply = MessagePage.parse(await result.json()).messages.find((m) => m.id === turn.reply_message_id);
    if (!reply) throw new Error("The owner cannot read the new reply");
    expect(reply.authorKind).toBe("agent");
    expect(reply.authorId).toBe(agentId);
    expect(reply.activity?.eventId).toBe(turn.event_id);
    expect(reply.activity?.running).toBe(false);
    return reply;
  }
  const project = await run("[[activity-label]] [[call ocw_work_project_targets {}]]");
  const offered = new Set(/\[tools: \d+ \| ([^\]]+)\]/u.exec(project.body)?.[1]?.split(","));
  for (const tool of ["ocw_work_project_targets", "ocw_work_project_create", "ocw_work_project_update"])
    expect(offered.has(tool), `Missing installed tool: ${tool}`).toBe(true);
  expect(project.activity?.steps).toContainEqual(
    expect.objectContaining({
      verb: "used_tool",
      target: "project locations",
      outcome: expect.objectContaining({ kind: "ok" }),
    }),
  );
  expect(project.activity?.reasoning).toBeUndefined();
  expect(project.body).not.toContain("Checking available project locations.");

  const { server } = await ledgerFor({ api, admin: api, userId, bot: { id: agentId } }, "Local ledger", {
    both: true,
    choice: "ask",
  });
  const params = { connector: server.safeName, tool: "list_invoices", account: "Work", arguments: {} };
  const invoice = await run(`[[call ocw_connector_call ${JSON.stringify(params)}]]`);
  expect(invoice.body.includes("Invoices for account 8844")).toBe(true);
  expect(invoice.body.includes("2701")).toBe(false);
  expect(invoice.activity?.reasoning).toBeUndefined();
  expect(invoice.activity?.steps).toContainEqual(
    expect.objectContaining({
      verb: "called",
      target: "Local ledger · list_invoices",
      outcome: expect.objectContaining({ kind: "ok" }),
    }),
  );
}
