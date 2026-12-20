import { TransferResult } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import {
  inviteText,
  privateTransferSource,
  readyTeam,
  reviewTransfer,
  transferApi,
} from "../../testing-transfers";

const get = keysFixture();
it("delivers one tainted, separately billed thread and preserves the source owner, even with an earlier team DM", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  await readyTeam(f);
  const draft = s.draft({ kind: "handoff", agentId: f.keeperId });
  const { confirm } = await reviewTransfer(f, draft);
  const send = () => ok(f.sam.request("POST", `${transferApi}/confirm`, confirm));
  const [left, right] = await Promise.all([send(), send()]);
  expect(left).toEqual(right);
  const result = TransferResult.parse(left);
  if (result.kind !== "handoff") throw new Error("Missing hand-off");
  const { conversationId: id, threadRootId: messageId } = result;
  expect([s.dmId, f.dm]).not.toContain(id);
  const posts = await f.su.query(
    `select m.body,m.author_id,m.mentions,t.agent_id,t.user_id,t.tainted,t.task_id,t.chain_id,o.untrusted
 from app.messages m join app.agent_turns t on t.message_id=m.id join app.transfer_origins o on o.message_id=m.id
 where m.conversation_id=$1 and m.id=$2`,
    [id, messageId],
  );
  expect(posts.rows).toEqual([
    {
      body: inviteText,
      author_id: f.samId,
      mentions: [],
      agent_id: f.keeperId,
      user_id: f.samId,
      tainted: true,
      task_id: null,
      chain_id: null,
      untrusted: true,
    },
  ]);
  for (const [conversation, ids] of [
    [id, [f.samId, f.keeperId]],
    [s.dmId, [f.samId, s.agentId]],
  ] as const) {
    const members = await f.su.query(
      "select member_id from app.conversation_members where conversation_id=$1",
      [conversation],
    );
    expect(members.rows.map((row) => row.member_id).sort()).toEqual([...ids].sort());
  }
  expect((await f.luis.request("GET", `/api/v1/channels/${id}`)).status).toBe(404);
  expect(await send()).toEqual(left);
}, 120000);
