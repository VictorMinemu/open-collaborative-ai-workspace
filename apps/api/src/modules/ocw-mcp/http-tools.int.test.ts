import { randomUUID } from "node:crypto";
import { ApprovalDetail, ExternalMcpScope, OcwMcpResponse, workspaceCatalog } from "@ocw/contracts";
import { expect, it } from "vitest";
import { setMcpAccess } from "../../testing-external-mcp";
import { toolsFixture } from "../../testing-mcp-tools";
import { ok } from "../../testing-tool-approvals";

const setup = toolsFixture();

it("uses all owner modules and the same catalog, keeps origins and refuses unsupported targets", async () => {
  const { policy, channel, f, scopeId, noteId, taskId, grant, revoke } = setup();
  const { sdk, call, id } = await grant();
  try {
    expect((await sdk.listTools()).tools.map((t) => t.name)).toEqual(
      workspaceCatalog(ExternalMcpScope.options).map((t) => t.name),
    );
    expect(await call("whoami", {})).toMatchObject({ status: "ok", result: { memberId: f.samId } });
    const blank = { conversationId: channel };
    const post = { ...blank, clientMessageId: randomUUID(), body: "Synthetic account review" };
    const first = await call("post", post);
    expect(first).toMatchObject({ status: "ok", result: { state: "accepted" } });
    expect(await call("post", post)).toEqual(first);
    expect(await call("post", { ...post, body: "Changed" })).toMatchObject({ status: "conflict" });
    expect(await call("read", blank)).toMatchObject({ status: "ok" });
    expect(await call("read", { conversationId: randomUUID() })).toMatchObject({ status: "denied" });
    expect(await call("search", { kind: "message", query: "review" })).toMatchObject({ status: "ok" });
    expect(
      await call("ask_agent", {
        conversationId: f.dm,
        agentId: f.keeperId,
        clientMessageId: randomUUID(),
        question: "Which room is free?",
      }),
    ).toMatchObject({ status: "ok", result: { state: "pending" } });
    expect(await call("tasks", { op: "inspect", taskId })).toMatchObject({ status: "ok" });
    expect(await call("tasks", { op: "stop", taskId, requestId: randomUUID() })).toMatchObject({
      status: "ok",
    });
    expect(await call("files", { op: "list", source: "memory", scopeId })).toMatchObject({ status: "ok" });
    expect(await call("memory", { op: "read", noteId, scopeId, revision: 1 })).toMatchObject({
      status: "ok",
    });
    const proposal = await call("memory", {
      op: "propose",
      change: "append",
      scopeId,
      noteId,
      revision: 1,
      body: "Second paragraph",
      requestId: randomUUID(),
    });
    expect(proposal).toMatchObject({ status: "ok", result: { state: "pending" } });
    const accepted = OcwMcpResponse.parse(proposal);
    if (accepted.status !== "ok" || accepted.name !== "memory" || accepted.result.op !== "propose")
      throw Error("Missing proposal");
    const { approvalId } = accepted.result;
    const path = `/api/v1/approvals/${approvalId}`;
    const detail = ApprovalDetail.parse(await ok(f.victor.request("GET", path)));
    expect((await revoke(id)).status).toBe(200);
    expect(
      (
        await f.victor.request("POST", `${path}/decision`, {
          outcome: "approved",
          actionHash: detail.actionHash,
        })
      ).body,
    ).toMatchObject({ status: "failed", resultCode: "stale_base" });
    const note = await f.su.query("select version from app.memory_files where id=$1", [noteId]);
    expect(note.rows[0].version).toBe(1);
    expect(
      (
        await setMcpAccess(f, {
          ...policy,
          expectedRevision: 1,
          scopes: ["identity:read", "chat:read"],
          resources: [{ kind: "conversation", id: channel }],
        })
      ).status,
    ).toBe(200);
  } finally {
    await sdk.close();
  }
});
