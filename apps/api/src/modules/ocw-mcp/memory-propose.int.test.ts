import { randomUUID } from "node:crypto";
import { ApprovalDetail } from "@ocw/contracts";
import { expect, it } from "vitest";
import { workspaceFixture } from "../../testing-ocw-mcp";
import { ok } from "../../testing-tool-approvals";

const setup = workspaceFixture();
async function prepare() {
  const w = await setup(),
    { f, core } = w;
  const memory = f.stack.built.memory;
  const actor = { organizationId: f.orgA, userId: f.victorId };
  const { noteId, scopeId } = await core.db.withTenant(actor, async (tx) => {
    const scope = await memory.ensureScope(tx, { kind: "org" });
    const file = await memory.writeFile(
      tx,
      { kind: "user", userId: f.victorId },
      { op: "create", scopeId: scope.id, path: `shared-${randomUUID()}.md`, content: "First edition" },
    );
    if (!file) throw Error("Failed to seed the ordinary note");
    return { scopeId: scope.id, noteId: file.id };
  });
  const args = {
    op: "propose",
    change: "append",
    scopeId,
    noteId,
    revision: 1,
    body: "Second paragraph",
    requestId: randomUUID(),
  };
  const current = async () =>
    (await f.su.query("select content,version from app.memory_files where id=$1", [noteId])).rows[0];
  const update = () =>
    core.db.withTenant(actor, (tx) =>
      memory.writeFile(
        tx,
        { kind: "user", userId: f.victorId },
        { op: "update", fileId: noteId, expectedVersion: 1, content: "Another edition" },
      ),
    );
  async function decide(id: string) {
    const detail = ApprovalDetail.parse(await ok(f.victor.request("GET", `/api/v1/approvals/${id}`)));
    return f.victor.request("POST", `/api/v1/approvals/${id}/decision`, {
      outcome: "approved",
      actionHash: detail.actionHash,
    });
  }
  return { ...w, noteId, scopeId, args, current, update, decide };
}
it("proposes once and writes only the reviewed revision after the existing approval decision", async () => {
  const { f, args, current, decide, dispatch } = await prepare();
  const res = await dispatch("memory", args);
  expect(res).toMatchObject({
    status: "ok",
    name: "memory",
    result: { op: "propose", state: "pending", approvalId: expect.any(String) },
  });
  if (res.status !== "ok" || res.name !== "memory" || res.result.op !== "propose") throw Error("No proposal");
  expect(JSON.stringify(res)).not.toContain(args.body);
  expect(await dispatch("memory", args)).toEqual(res);
  expect(await dispatch("memory", { ...args, body: "Changed text" })).toEqual({ status: "conflict" });
  expect(await current()).toMatchObject({ content: "First edition", version: 1 });
  const rows = (
    await f.su.query(
      "select file_id,base_version,requested_for_user_id,requested_by_agent_id from app.memory_proposals where file_id=$1",
      [args.noteId],
    )
  ).rows;
  expect(rows).toEqual([
    { file_id: args.noteId, base_version: 1, requested_for_user_id: f.samId, requested_by_agent_id: null },
  ]);
  expect((await decide(res.result.approvalId)).body).toMatchObject({ status: "applied" });
  expect(await current()).toMatchObject({ content: expect.stringContaining(args.body), version: 2 });
  expect((await dispatch("memory", args)).status).not.toBe("ok");
});
it("rejects a forged reviewer, a stale base, a protected value and writes after a tainted read", async () => {
  const { args, dispatch, update, decide, current, id } = await prepare();
  for (const patch of [{ approverId: randomUUID() }, { body: "password=synthetic-memory-fixture" }])
    expect(await dispatch("memory", { ...args, ...patch })).toEqual({ status: "invalid" });
  expect(await dispatch("memory", { ...args, scopeId: randomUUID() })).toEqual({ status: "denied" });
  expect(await dispatch("memory", { ...args, revision: 2 })).toEqual({ status: "conflict" });
  const res = await dispatch("memory", args);
  if (res.status !== "ok" || res.name !== "memory" || res.result.op !== "propose") throw Error("No proposal");
  await dispatch("read", { conversationId: id });
  expect(await dispatch("memory", { ...args, requestId: randomUUID() })).toEqual({ status: "denied" });
  await update();
  const result = await decide(res.result.approvalId);
  expect(result.body?.status).not.toBe("applied");
  expect(await current()).toMatchObject({ content: "Another edition", version: 2 });
});
