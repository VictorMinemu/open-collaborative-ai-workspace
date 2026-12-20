import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysFixture, keysTask } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { privateTransferSource, sourceOf, transferApi, transferChoices } from "../../testing-transfers";

const get = keysFixture();
it("offers only explicit safe visible sender prose in the owner DM, personal chat, own task and shareable AI chat", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  const prior = await transferChoices(f, s.source);
  expect(prior.excerpts).toMatchObject([{ id: s.id, text: "Keep the milestone on Friday." }]);
  for (const actor of [f.luis, f.victor, f.eve])
    expect((await actor.request("POST", `${transferApi}/choices`, { source: s.source })).status).toBe(404);
  const chat = await ok(
    f.sam.request("POST", `/api/v1/agents/${s.agentId}/chats`, { body: "Plain text from the owner." }),
  );
  const own = sourceOf(chat.chat.id);
  expect((await transferChoices(f, own)).excerpts).toMatchObject([{ id: chat.message.id }]);
  const result = await f.su.query("select event_id from app.agent_turns where message_id=$1", [s.id]);
  const taskId = await keysTask(f, {
    organizationId: f.orgA,
    agentId: s.agentId,
    userId: f.samId,
    conversationId: s.dmId,
    messageId: s.id,
    eventId: result.rows[0].event_id,
  });
  const task = { kind: "task" as const, taskId };
  const choices = await transferChoices(f, task);
  expect(choices.excerpts).toMatchObject([{ id: s.id }]);
  expect(JSON.stringify(choices)).not.toContain("Synthetic task");
  expect((await f.marta.request("POST", `${transferApi}/choices`, { source: task })).status).toBe(404);
  await f.su.query(
    "update app.bot_tasks set status='stopped',outcome='stopped_by_person',finished_at=now() where id=$1",
    [taskId],
  );
  expect((await f.sam.request("POST", `${transferApi}/choices`, { source: task })).status).toBe(404);
  const draft = await ok(f.sam.request("POST", "/api/v1/ai-chats/drafts", {}), 201);
  const ai = sourceOf(draft.id);
  expect((await transferChoices(f, ai)).excerpts).toEqual([]);
  await ok(
    f.sam.request("POST", `/api/v1/ai-chats/${draft.id}/grants`, {
      subject: { kind: "user", id: f.luisId },
      level: "chat",
    }),
    201,
  );
  expect((await f.luis.request("POST", `${transferApi}/choices`, { source: ai })).status).toBe(404);
  expect(
    (await f.sam.request("POST", `${transferApi}/choices`, { source: sourceOf(randomUUID()) })).status,
  ).toBe(404);
}, 120000);
