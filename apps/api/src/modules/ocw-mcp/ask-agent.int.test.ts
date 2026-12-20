import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workspaceFixture } from "../../testing-ocw-mcp";

const setup = workspaceFixture();
it("asks one eligible agent as the member and reports a pending reference only after admission", async () => {
  const { f, dispatch, client } = await setup();
  await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
  const request = {
    conversationId: f.dm,
    agentId: f.keeperId,
    question: "Which room is free?",
    clientMessageId: randomUUID(),
  };
  const actor = client([
    { kind: "conversation", id: f.dm },
    { kind: "agent", id: f.keeperId },
  ]);
  const result = await dispatch("ask_agent", request, actor);
  expect(result).toEqual({
    status: "ok",
    name: "ask_agent",
    result: { state: "pending", messageId: expect.any(String) },
  });
  if (result.status !== "ok" || result.name !== "ask_agent") throw Error("No admitted turn");
  const stored = (
    await f.su.query(
      "select agent_id,user_id,conversation_id,tainted from app.agent_turns where message_id=$1",
      [result.result.messageId],
    )
  ).rows;
  expect(stored).toEqual([{ agent_id: f.keeperId, user_id: f.samId, conversation_id: f.dm, tainted: true }]);
  const inbox = (
    await f.su.query("select author_kind,author_id,body from app.messages where id=$1", [
      result.result.messageId,
    ])
  ).rows;
  expect(inbox).toEqual([{ author_kind: "user", author_id: f.samId, body: request.question }]);
  expect(JSON.stringify(result)).not.toContain(request.question);
});
it("refuses the wrong conversation, secondary mentions, unsupported model or delivery outside the chosen targets", async () => {
  const { f, id, dispatch, client } = await setup();
  const absent = randomUUID();
  const targets = [
    { kind: "conversation" as const, id: f.dm },
    { kind: "conversation" as const, id },
    { kind: "agent" as const, id: f.keeperId },
    { kind: "agent" as const, id: absent },
  ];
  const actor = client(targets);
  const request = {
    conversationId: f.dm,
    agentId: f.keeperId,
    question: "A short question",
    clientMessageId: randomUUID(),
  };
  const ask = (patch: object = {}, auth = actor) => dispatch("ask_agent", { ...request, ...patch }, auth);
  const denied = { status: "denied" };
  await f.su.query("update app.agents set status='disabled' where id=$1", [f.keeperId]);
  expect(await ask()).toEqual(denied);
  await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
  for (const patch of [
    { agentId: absent },
    { conversationId: id },
    { question: "Ask @anotherperson in the room" },
    { question: "@keeper and @keeper" },
    { question: "@everyone Ask now" },
  ])
    expect(await ask(patch)).toEqual(denied);
  for (const auth of [
    client(targets, f.luisId),
    client(targets, undefined, ["chat:post"]),
    client(targets.slice(0, 2)),
    client(targets.slice(2)),
  ])
    expect(await ask({}, auth)).toEqual(denied);
  await f.su.query("update app.agents set model_id='not-in-catalog' where id=$1", [f.keeperId]);
  expect(await ask()).toEqual(denied);
  expect(
    (await f.su.query("select id from app.messages where client_message_id=$1", [request.clientMessageId]))
      .rows,
  ).toEqual([]);
});
