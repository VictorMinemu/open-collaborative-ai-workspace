import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { privateTransferSource, reviewTransfer, transferApi } from "../../testing-transfers";

const get = keysFixture();
it("keeps source coordinates out of snapshots and notifications, drops links and hides the result after grant loss", async () => {
  const f = get(),
    src = await privateTransferSource(f);
  const reviewed = await reviewTransfer(f, src.draft());
  const { conversationId } = await ok(f.sam.request("POST", `${transferApi}/confirm`, reviewed.confirm));
  const [{ message_id: id }] = (
    await f.su.query("select message_id from app.transfer_origins where conversation_id=$1", [conversationId])
  ).rows;
  const read = `${transferApi}/links/${id}`;
  const chat = `/api/v1/ai-chats/${conversationId}`;
  for (const person of [f.sam, f.luis]) {
    expect(await ok(person.request("GET", read))).toEqual({ links: [] });
    const body = JSON.stringify(await ok(person.request("GET", chat)));
    expect(body).toContain('"plainText":true');
    for (const item of [src.dmId, src.id, reviewed.confirm.receiptId, "Keep the milestone"])
      expect(body).not.toContain(item);
  }
  for (const person of [f.eve, f.marta, f.victor])
    expect((await person.request("GET", read)).status).toBe(404);
  const notices = await f.su.query(
    "select to_jsonb(n) as notice from app.notifications n where conversation_id=$1 and user_id=$2",
    [conversationId, f.luisId],
  );
  expect(notices.rowCount).toBeGreaterThan(0);
  for (const item of [src.id, src.dmId, reviewed.confirm.receiptId, "Keep the milestone"])
    expect(JSON.stringify(notices.rows)).not.toContain(item);
  const [grant] = (
    await f.su.query("select id from app.ai_chat_grants where conversation_id=$1 and revoked_at is null", [
      conversationId,
    ])
  ).rows;
  expect((await f.sam.request("DELETE", `${chat}/grants/${grant.id}`)).status).toBe(204);
  expect((await f.luis.request("GET", read)).status).toBe(404);
  expect((await f.luis.request("GET", chat)).status).toBe(404);
  expect((await f.sam.request("GET", read)).status).toBe(200);
}, 120000);
