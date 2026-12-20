import { randomUUID } from "node:crypto";
import { OCW_MCP_PROTOCOL } from "@ocw/contracts";
import { expect, it } from "vitest";
import { startSecondInstance } from "../../testing-ai";
import { keysBarrier } from "../../testing-keys";
import { workspaceFixture } from "../../testing-ocw-mcp";
import type { McpAuthority } from "./index";

const setup = workspaceFixture();
it("rechecks admission on a fresh API instance and never delivers or bills a retry again", async () => {
  const { f, id, dispatch, client } = await setup();
  await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
  const request = {
    conversationId: f.dm,
    agentId: f.keeperId,
    question: "A question with no response yet",
    clientMessageId: randomUUID(),
  };
  const actor = client([
    { kind: "conversation", id: f.dm },
    { kind: "conversation", id },
    { kind: "agent", id: f.keeperId },
  ]);
  const [first, other] = await Promise.all([
    dispatch("ask_agent", request, actor),
    dispatch("ask_agent", request, actor),
  ]);
  expect(first).toMatchObject({ status: "ok", result: { state: "pending" } });
  expect(other).toEqual(first);
  const second = await startSecondInstance(f.stack);
  try {
    const replay = () =>
      second.built.workspaceMcp.dispatch(
        actor,
        { name: "ask_agent", arguments: request },
        { protocol: OCW_MCP_PROTOCOL },
      );
    expect(await replay()).toEqual(first);
    expect(await dispatch("ask_agent", { ...request, conversationId: id }, actor)).toEqual({
      status: "conflict",
    });
    const turns = (
      await f.su.query(
        "select t.event_id from app.agent_turns t join app.messages m on m.id=t.message_id where m.client_message_id=$1",
        [request.clientMessageId],
      )
    ).rows;
    expect(turns).toHaveLength(1);
    await f.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [turns[0].event_id]);
    expect(await replay()).toEqual({ status: "denied" });
    await f.su.query("update app.agents set status='disabled' where id=$1", [f.keeperId]);
    expect(await replay()).toEqual({ status: "denied" });
  } finally {
    await second.stop();
  }
});
it("rolls back a lost grant or cancelled dispatch and refuses sponsored delivery", async () => {
  const { f, client, deviceAuth } = await setup();
  await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
  const actor = client([
    { kind: "conversation", id: f.dm },
    { kind: "agent", id: f.keeperId },
  ]);
  const clientMessageId = randomUUID();
  const call = {
    name: "ask_agent",
    arguments: {
      conversationId: f.dm,
      agentId: f.keeperId,
      question: "This must not be delivered",
      clientMessageId,
    },
  };
  const run = (authority: McpAuthority, signal?: AbortSignal) =>
    f.stack.built.workspaceMcp.dispatch(authority, call, {
      protocol: OCW_MCP_PROTOCOL,
      ...(signal ? { signal } : {}),
    });
  for (const revoked of [false, true]) {
    const pause = keysBarrier(),
      controller = new AbortController();
    let n = 0,
      live = true;
    const pending = run(
      {
        ...actor,
        resolve: async (tx) => {
          if (++n === 2) await pause.pause();
          return live ? actor.resolve(tx) : null;
        },
      },
      controller.signal,
    );
    await Promise.race([
      pause.entered,
      pending.then(() => {
        throw Error("Did not reach the recheck");
      }),
    ]);
    if (revoked) live = false;
    else controller.abort();
    pause.release();
    expect((await pending).status).not.toBe("ok");
  }
  expect(
    await run({
      ...deviceAuth,
      resolve: async (tx) => {
        const p = await deviceAuth.resolve(tx);
        return p?.source.kind === "device"
          ? { ...p, source: { ...p.source, agentId: f.keeperId, sponsorId: f.samId } }
          : null;
      },
    }),
  ).toEqual({ status: "denied" });
  expect(
    (await f.su.query("select id from app.messages where client_message_id=$1", [clientMessageId])).rows,
  ).toEqual([]);
  expect(
    (await f.su.query("select id from app.mcp_call_receipts where invocation_id=$1", [clientMessageId])).rows,
  ).toEqual([]);
});
