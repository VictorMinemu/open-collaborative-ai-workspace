import { randomUUID } from "node:crypto";
import {
  ExternalMcpScope,
  type OcwMcpName,
  OcwMcpResponse,
  OcwMcpScope,
  WorkspaceMcpResultFrame,
  workspaceCatalog,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import { buildApp } from "../../app";
import { sdkWorkspace } from "../../testing-mcp-client";
import { toolsFixture } from "../../testing-mcp-tools";
import { ok } from "../../testing-tool-approvals";
import { CLAUDE_BRIDGE } from "../../testing-work-connectors";
import { mcpFixture } from "../../testing-workspace-mcp";

const external = toolsFixture();
const paired = mcpFixture(() => external().f, { connectorBridge: CLAUDE_BRIDGE });
it("runs the same member through a live Device Link and an explicitly linked client, including replay on a new process", async () => {
  const { f, grant, revoke, channel, taskId, noteId, scopeId } = external();
  const { owner, open, device } = paired();
  await ok(
    f.victor.request("POST", `/api/v1/channels/${channel}/members`, { kind: "user", id: owner.userId }),
  );
  const lease = await open();
  const { sdk, call, token, id } = await grant();
  const local = async (name: OcwMcpName, args: Record<string, unknown>) => {
    const requestId = randomUUID();
    device.send({ type: "workspace.mcp.call", ...lease, requestId, call: { name, arguments: args } });
    const frame = WorkspaceMcpResultFrame.parse(
      await device.next((m) => m.type === "workspace.mcp.result" && m.requestId === requestId),
    );
    return frame.response;
  };
  const same = async (name: OcwMcpName, args: Record<string, unknown>) => {
    const [reply, externalReply] = await Promise.all([local(name, args), call(name, args)]);
    expect(reply.status).toBe("ok");
    expect(externalReply).toEqual(reply);
    return reply;
  };
  const compare = async (name: OcwMcpName, base: Record<string, unknown>, key: string, expected: string) => {
    const a = await local(name, { ...base, [key]: randomUUID() });
    const b = OcwMcpResponse.parse(await call(name, { ...base, [key]: randomUUID() }));
    for (const reply of [a, b])
      expect(reply).toMatchObject({ name, status: "ok", result: { state: expected } });
    return [a, b] as const;
  };
  try {
    // The same tools for both, but for the two that only a session's own device has (ADR-0117 §6).
    const member = { status: "ok", name: "whoami" };
    expect(await local("whoami", {})).toEqual({
      ...member,
      result: { memberId: f.samId, operations: OcwMcpScope.options },
    });
    expect(await call("whoami", {})).toEqual({
      ...member,
      result: { memberId: f.samId, operations: ExternalMcpScope.options },
    });
    expect((await sdk.listTools()).tools).toEqual(workspaceCatalog(ExternalMcpScope.options));
    const list = { action: "list", service: "Notion" };
    expect(await local("connections", list)).toMatchObject({ status: "ok", result: { state: "done" } });
    for (const [name, args] of [
      ["connections", list],
      ["connect", { service: "Notion" }],
    ] as const)
      expect(await call(name, args)).not.toMatchObject({ status: "ok" });
    const message = { conversationId: channel, body: "Transport comparison" };
    const [devicePost, externalPost] = await compare("post", message, "clientMessageId", "accepted");
    for (const [reply, kind] of [
      [devicePost, "work_session"],
      [externalPost, "workspace_mcp"],
    ] as const) {
      if (reply.status !== "ok" || reply.name !== "post") throw Error("No transport receipt");
      const thread = await ok(f.victor.request("GET", `/api/v1/messages/${reply.result.messageId}/thread`));
      expect(thread.root).toMatchObject({ authorKind: "user", authorId: f.samId, origin: { kind } });
    }
    const repeat = { ...message, clientMessageId: randomUUID() };
    const first = await call("post", repeat);
    expect(first).toMatchObject({ status: "ok" });
    const worker = await buildApp(f.stack.env, {
      logger: false,
      secretStore: f.stack.built.core.secretStore,
    });
    try {
      const baseUrl = await worker.app.listen({ host: "127.0.0.1", port: 0 });
      const again = await sdkWorkspace({ ...f, stack: { ...f.stack, baseUrl } }, token);
      try {
        expect((await again.callTool({ name: "post", arguments: repeat })).structuredContent).toEqual(first);
      } finally {
        await again.close();
      }
    } finally {
      worker.app.server.closeAllConnections();
      await worker.close();
    }
    const saved = await f.su.query("select id from app.messages where client_message_id=$1", [
      repeat.clientMessageId,
    ]);
    expect(saved.rowCount).toBe(1);
    const proposal = { op: "propose", scopeId, noteId, revision: 1, change: "append", body: "Shared change" };
    await compare("memory", proposal, "requestId", "pending");
    const privateAsk = {
      conversationId: f.dm,
      agentId: f.keeperId,
      question: "Review this?",
      clientMessageId: randomUUID(),
    };
    // The device session has extra readers. None of them may see the personal DM.
    expect(await local("ask_agent", privateAsk)).toMatchObject({ status: "denied" });
    expect(await call("ask_agent", privateAsk)).toMatchObject({ status: "ok", result: { state: "pending" } });
    await same("tasks", { op: "inspect", taskId });
    const stop = { op: "stop", taskId };
    const localStop = await local("tasks", { ...stop, requestId: randomUUID() });
    expect(localStop).toMatchObject({ status: "ok", result: { task: { state: "stopped" } } });
    expect(await call("tasks", { ...stop, requestId: randomUUID() })).toEqual(localStop);
    await same("tasks", { op: "list", conversationId: channel });
    await same("read", { conversationId: channel });
    await same("search", { kind: "message", query: "comparison" });
    await same("memory", { op: "read", scopeId, noteId, revision: 1 });
    await same("memory", { op: "search", scopeId, query: "review" });
    const listing = await same("files", { op: "list", source: "memory", scopeId });
    if (listing.status !== "ok" || listing.name !== "files" || listing.result.op !== "list")
      throw Error("Missing shared files");
    const file = listing.result.items.find((r) => r.ref.root === "memory" && r.ref.fileId === noteId);
    if (!file) throw Error("Missing memory reference");
    for (const op of ["inspect", "read"]) await same("files", { op, ref: file.ref, version: file.version });
    expect((await revoke(id)).status).toBe(200);
    await expect(sdk.listTools()).rejects.toThrow();
    expect((await local("whoami", {})).status).toBe("ok");
    const history = await f.su.query(
      "select actor_id,metadata from app.audit_events where action='workspace_mcp.call' and organization_id=$1",
      [f.orgA],
    );
    expect(history.rows.length).toBeGreaterThan(15);
    expect(history.rows.every((r) => r.actor_id === f.samId)).toBe(true);
    expect(JSON.stringify(history.rows)).not.toContain(message.body);
  } finally {
    await sdk.close();
  }
}, 60000);
