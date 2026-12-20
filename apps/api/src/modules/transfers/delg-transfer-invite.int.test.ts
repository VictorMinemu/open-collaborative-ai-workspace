import { TransferResult } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { inviteText, privateTransferSource, reviewTransfer, transferApi } from "../../testing-transfers";

const get = keysFixture();
it("confirms once across races, excludes the private source and posts only reviewed text without a model", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  const { confirm } = await reviewTransfer(f, s.draft());
  const send = () => f.sam.request("POST", `${transferApi}/confirm`, confirm);
  expect(
    (await f.sam.request("POST", `${transferApi}/confirm`, { ...confirm, text: "A different message." }))
      .status,
  ).toBe(409);
  const [left, right] = await Promise.all([ok(send()), ok(send())]);
  expect(left).toEqual(right);
  const result = TransferResult.parse(left);
  expect(result.kind).toBe("invite");
  const id = result.conversationId;
  expect(id).not.toBe(s.dmId);
  expect(await ok(send())).toEqual(left);
  const inspect = await f.su.query(
    `select m.author_id,m.body,m.mentions,c.addressed,c.shared,o.untrusted
 from app.messages m join app.ai_message_context c on c.message_id=m.id join app.transfer_origins o on o.message_id=m.id
 where m.conversation_id=$1`,
    [id],
  );
  expect(inspect.rows).toEqual([
    { author_id: f.samId, body: inviteText, mentions: [], addressed: false, shared: true, untrusted: true },
  ]);
  const counts = await f.su.query(
    `select (select count(*)::int from app.ai_generations where conversation_id=$1) generations,
 (select count(*)::int from app.agent_turns where conversation_id=$1) wakes,
 (select count(*)::int from app.notifications where conversation_id=$1 and kind='ai_chat_shared' and user_id=$2) invitations,
 (select count(*)::int from app.conversation_members where conversation_id=$1) readers,
 (select count(*)::int from app.messages where conversation_id=$1 and author_kind='user') posts,
 (select count(*)::int from app.conversation_members where conversation_id=$3 and member_id=$2) leaked,
 (select count(*)::int from app.transfer_origins where organization_id=$4) deliveries`,
    [id, f.luisId, s.dmId, f.orgA],
  );
  expect(counts.rows[0]).toEqual({
    generations: 0,
    wakes: 0,
    invitations: 1,
    readers: 2,
    posts: 1,
    leaked: 0,
    deliveries: 1,
  });
  const snapshot = JSON.stringify(await ok(f.luis.request("GET", `/api/v1/ai-chats/${id}`)));
  expect(snapshot).toContain(inviteText);
  expect(snapshot).not.toContain(s.dmId);
  expect(snapshot).not.toContain("Keep the milestone");
  const expired = await reviewTransfer(f, s.draft());
  const retired = await f.su.query<{ id: string }>(
    `insert into app.transfer_receipts
      select prior.* from app.transfer_receipts r,
      lateral jsonb_populate_record(null::app.transfer_receipts,to_jsonb(r)||jsonb_build_object(
        'id',gen_random_uuid(),'delivery_id',gen_random_uuid(),'created_at',now()-interval '6 minutes',
        'expires_at',now()-interval '1 minute','retain_until',now()+interval '23 hours')) prior
      where r.id=$1 returning id`,
    [expired.confirm.receiptId],
  );
  expect(
    (
      await f.sam.request("POST", `${transferApi}/confirm`, {
        ...expired.confirm,
        receiptId: retired.rows[0]?.id,
      })
    ).status,
  ).toBe(409);
  expect(
    (await f.su.query("select id from app.transfer_origins where organization_id=$1", [f.orgA])).rowCount,
  ).toBe(1);
}, 120000);
