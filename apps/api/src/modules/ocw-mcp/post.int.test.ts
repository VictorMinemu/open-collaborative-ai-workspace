import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workspaceFixture } from "../../testing-ocw-mcp";
import { ok } from "../../testing-tool-approvals";

const setup = workspaceFixture();
it("posts and replies through the checked member path with one event and truthful authorship", async () => {
  const { f, id, dispatch } = await setup();
  const post = async (body: string, parentId?: string) => {
    const result = await dispatch("post", {
      conversationId: id,
      clientMessageId: randomUUID(),
      body,
      ...(parentId ? { parentId } : {}),
    });
    expect(result).toMatchObject({
      status: "ok",
      name: "post",
      result: { state: "accepted", messageId: expect.any(String) },
    });
    if (result.status !== "ok" || result.name !== "post") throw Error("Post not accepted");
    return result.result.messageId;
  };
  const root = await post("The workshop is open");
  const reply = await post("The room is ready", root);
  const thread = await ok(f.victor.request("GET", `/api/v1/messages/${reply}/thread`));
  expect(thread.root).toMatchObject({
    id: root,
    authorKind: "user",
    authorId: f.samId,
    clientKind: "agent",
    origin: { kind: "work_session" },
    replyCount: 1,
  });
  expect(thread.replies).toMatchObject([
    { id: reply, threadId: root, body: "The room is ready", authorId: f.samId },
  ]);
  const events = (
    await f.su.query(
      "select payload from app.stream_events where stream_id=$1 and type='message.created' order by seq",
      [`conv:${id}`],
    )
  ).rows;
  expect(events).toHaveLength(2);
  expect(JSON.stringify(events)).toContain(reply);
  expect(
    (
      await f.su.query("select count(*) n from app.agent_turns where message_id=any($1::uuid[])", [
        [root, reply],
      ])
    ).rows[0].n,
  ).toBe("0");
});
it("does not post protected or forged text, implicit agent work, broadcasts or replies to hidden parents", async () => {
  const { f, id, dispatch, post, client } = await setup();
  const privateId = await post("Private parent", undefined, f.dm);
  const root = await post("Public root");
  const child = await post("One reply", root);
  const data = { conversationId: id, clientMessageId: randomUUID(), body: "Working on it" };
  for (const patch of [
    { parentId: privateId },
    { parentId: child },
    { parentId: randomUUID() },
    { body: "@everyone Reminder" },
    { body: "@channel Reminder" },
    { body: "@here Reminder" },
    { conversationId: f.dm },
  ])
    expect(await dispatch("post", { ...data, ...patch })).toEqual({ status: "denied" });
  for (const patch of [
    { body: "password=synthetic-demonstration" },
    { authorId: f.victorId },
    { attachmentIds: [randomUUID()] },
    { threadRootId: root },
    { body: "/compact" },
  ])
    expect(await dispatch("post", { ...data, ...patch })).toEqual({ status: "invalid" });
  for (const auth of [
    client([]),
    client(undefined, f.luisId),
    client(undefined, undefined, ["chat:read"]),
    client([{ kind: "conversation", id: f.dm }]),
  ])
    expect(await dispatch("post", data, auth)).toEqual({ status: "denied" });
  expect(
    await dispatch("post", { ...data, conversationId: f.dm }, client([{ kind: "conversation", id: f.dm }])),
  ).toEqual({ status: "denied" });
  expect(
    (await f.su.query("select id from app.messages where client_message_id=$1", [data.clientMessageId])).rows,
  ).toEqual([]);
});
