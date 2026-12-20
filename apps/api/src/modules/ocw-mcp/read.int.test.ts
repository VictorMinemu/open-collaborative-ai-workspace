import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workspaceFixture } from "../../testing-ocw-mcp";

const setup = workspaceFixture();
it("binds a visible page to every actual reader, refuses a hidden conversation and strips rich fields", async () => {
  const { dispatch, post, id, f, client, sessionId } = await setup();
  const root = await post("First shared sentence");
  const reply = await post("Visible reply", root);
  const nested = await post("Another response", root);
  const privateId = await post("Private", undefined, f.dm);
  const unsafe = await post("Visible only in the main chat");
  await f.su.query("update app.messages set body=$2 where id=$1", [
    unsafe,
    "Synthetic file:///tmp/fixture-only.txt",
  ]);
  const denied = { status: "denied" };
  const topic = { conversationId: id };
  for (const target of [
    randomUUID(),
    f.dm,
    (await f.su.query("select conversation_id from app.work_sessions where id=$1", [sessionId])).rows[0]
      .conversation_id,
  ]) {
    expect(await dispatch("read", { conversationId: target })).toEqual(denied);
  }
  for (const parentId of [randomUUID(), reply, privateId])
    expect(await dispatch("read", { ...topic, parentId })).toEqual(denied);
  expect(await dispatch("read", topic, client([]))).toEqual(denied);
  expect(await dispatch("read", topic)).toEqual({
    status: "ok",
    name: "read",
    result: { items: [{ messageId: root, body: "First shared sentence" }], cursor: null },
  });
  expect(await dispatch("read", { ...topic, parentId: root })).toEqual({
    status: "ok",
    name: "read",
    result: {
      items: [
        { messageId: reply, body: "Visible reply" },
        { messageId: nested, body: "Another response" },
      ],
      cursor: null,
    },
  });
  const rows = await f.su.query(
    "select source_id,source_version,tainted from app.workspace_mcp_sources where work_session_id=$1",
    [sessionId],
  );
  expect(rows.rows.map((r) => r.source_id).sort()).toEqual([id, root, reply, nested].sort());
  expect(rows.rows.every((r) => r.tainted)).toBe(true);
  const edited = await f.sam.request("PATCH", `/api/v1/messages/${root}`, { body: "New shared sentence" });
  expect(edited.status).toBe(200);
  expect((await f.sam.request("GET", `/api/v1/work-sessions/${sessionId}`)).status).toBe(404);
  expect(await dispatch("read", topic)).toEqual(denied);
});

it("refuses the entire Saved area of a multi-reader work session", async () => {
  const { dispatch } = await setup();
  expect(await dispatch("files", { op: "list", source: "saved" })).toEqual({ status: "denied" });
});
