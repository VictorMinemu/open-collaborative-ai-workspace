import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { privateTransferSource, reviewTransfer, transferApi } from "../../testing-transfers";

const get = keysFixture();
it("uses a real participant grant on a clean AI chat and never confers access through a roster row", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  const { confirm } = await reviewTransfer(f, s.draft());
  const { conversationId: id } = await ok(f.sam.request("POST", `${transferApi}/confirm`, confirm));
  const read = () => f.luis.request("GET", `/api/v1/ai-chats/${id}`);
  expect((await read()).status).toBe(200);
  expect((await f.eve.request("GET", `/api/v1/ai-chats/${id}`)).status).toBe(404);
  expect((await f.luis.request("GET", `/api/v1/conversations/${s.dmId}/messages`)).status).toBe(404);
  const [chat] = (
    await f.su.query(
      `select c.name,a.title_source,a.use_personal_instructions,a.instructions,a.tools,a.last_model
 from app.conversations c join app.ai_chats a on a.conversation_id=c.id where c.id=$1`,
      [id],
    )
  ).rows;
  expect(chat).toEqual({
    name: "Shared conversation",
    title_source: "user",
    use_personal_instructions: false,
    instructions: "",
    tools: { web: false },
    last_model: null,
  });
  const [grant] = (
    await f.su.query(
      "select id,subject_id,level from app.ai_chat_grants where conversation_id=$1 and revoked_at is null",
      [id],
    )
  ).rows;
  expect(grant).toMatchObject({ subject_id: f.luisId, level: "chat" });
  const grants = `/api/v1/ai-chats/${id}/grants`;
  expect((await f.sam.request("DELETE", `${grants}/${grant.id}`)).status).toBe(204);
  expect((await read()).status).toBe(404);
  expect((await f.sam.request("POST", `${transferApi}/confirm`, confirm)).status).toBe(404);
  await f.su.query(
    `insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id,role)
 values ($1,$2,'user',$3,'member') on conflict do nothing`,
    [f.orgA, id, f.luisId],
  );
  expect((await read()).status).toBe(404);
  const again = await ok(
    f.sam.request("POST", grants, { subject: { kind: "user", id: f.luisId }, level: "chat" }),
    201,
  );
  expect(again.id).not.toBe(grant.id);
  expect((await read()).status).toBe(200);
}, 120000);
