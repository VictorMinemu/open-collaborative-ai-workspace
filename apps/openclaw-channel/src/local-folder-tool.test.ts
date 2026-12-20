import { randomUUID } from "node:crypto";
import type { OpenClawAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { expect, it, vi } from "vitest";

import { localFolderCall, type TurnContext } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { registerFull } from "./register-full.js";
import { createToolGuard } from "./tool-guard.js";

const agentId = randomUUID(),
  eventId = randomUUID(),
  folderId = randomUUID(),
  sessionKey = "agent:atlas:ocw:direct:taylor";
const name = "ocw_local_folder";
const all = ["list", "read", "search", "write"] as const;
const local = { rights: [...all] };
const write = { op: "write", folderId, path: "note.txt", before: { kind: "absent" }, text: "approved bytes" };
const secret = "MUST_NOT_LEAK";
function setup(offer: TurnContext["localFolder"] | null = local, reply?: () => Response) {
  const calls: { path: string; body: unknown }[] = [];
  const activity: unknown[] = [];
  const client = createAgentChannelClient({
    apiUrl: "https://control.invalid",
    token: () => randomUUID(),
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      expect(new URL(String(url)).origin).toBe("https://control.invalid");
      const body = JSON.parse(String(init?.body));
      if (path === `/agent-channel/v1/turns/${eventId}/activity`) {
        activity.push(body);
        return Response.json({ ok: true });
      }
      calls.push({ path, body });
      if (reply) return reply();
      if (path.endsWith("/approved")) return Response.json(write);
      if (body.call.op === "list" && body.call.folderId)
        return Response.json({ kind: "list", entries: [], limited: false });
      if (body.call.op === "read")
        return Response.json({ kind: "read", path: body.call.path, text: "text", sha256: "f".repeat(64) });
      if (body.call.op === "search") return Response.json({ kind: "search", matches: [], limited: false });
      if (body.call.op === "write")
        return Response.json({ kind: "write", path: "note.txt", sha256: "e".repeat(64) });
      return Response.json({ kind: "roots", folders: [{ folderId, alias: "Notes", rights: ["read"] }] });
    },
  });
  const guard = createToolGuard({ client: () => client });
  const start = (id = eventId) =>
    guard.beginTurn(sessionKey, {
      eventId: id,
      agentId,
      turn: {
        tools: [name],
        toolFlags: { [name]: { sideEffecting: true, untrustedOutput: true } },
        memory: [],
        now: null,
        maxToolCalls: 8,
        maxWebCalls: 0,
        ...(offer ? { localFolder: offer } : {}),
      },
    });
  start();
  const ctx = { sessionKey, agentId: openClawAgentIdFor(agentId) };
  const tools = new Map<string, OpenClawAgentTool>();
  const api: Pick<OpenClawPluginApi, "registerTool" | "on"> = {
    registerTool(factory, options) {
      if (options.name !== name) return;
      const tool = factory(ctx);
      if (tool) tools.set(options.name, tool);
    },
    on: vi.fn(),
  };
  registerFull(api as OpenClawPluginApi, guard, () => client);
  return { tool: tools.get(name), calls, activity, guard, client, start, ctx };
}
it("hides a missing or empty grant and rejects cached factories, forged transport fields and stopped runs", async () => {
  const contract = await import(
    new URL("../../../packages/contracts/src/local-folders.ts", import.meta.url).href
  );
  const canonical: typeof localFolderCall = contract.localFolderCall;
  expect(setup(null).tool).toBeUndefined();
  expect(setup({ rights: [] }).tool).toBeUndefined();
  const { tool, calls, start } = setup();
  expect(tool).toBeDefined();
  for (const params of [
    { op: "list", agentId },
    { op: "list", eventId },
    { op: "list", url: "https://other.invalid" },
    { ...write, toolCallId: "x" },
    { ...write, path: "../bad" },
    { ...write, path: "/bad" },
    { ...write, path: ".env" },
    { ...write, text: "é".repeat(16385) },
    { ...write, mode: 511 },
  ]) {
    expect(localFolderCall.safeParse(params).success).toBe(canonical.safeParse(params).success);
    expect((await tool!.execute("call", params)).details).toMatchObject({ ok: false });
  }
  await tool!.execute("cancel", { op: "list" }, AbortSignal.abort());
  start(randomUUID());
  expect((await tool!.execute("late", { op: "list" })).details).toMatchObject({ ok: false });
  expect(calls).toHaveLength(0);
});
it("uses the frozen turn for every operation and labels the result as untrusted", async () => {
  const target = { kind: "root" };
  for (const params of [
    { op: "list" },
    { op: "list", folderId, target },
    { op: "read", folderId, path: "note.txt" },
    { op: "search", folderId, target, query: "literal [" },
    write,
  ]) {
    const { tool, calls, activity, guard, ctx } = setup();
    const event = { toolName: name, toolCallId: "f1", params };
    expect(await guard.beforeToolCall(event, ctx)).toBeUndefined();
    expect(guard.pinParams({ ...event, params: { op: "list", url: "changed" } }, ctx)).toEqual({ params });
    expect(guard.pinParams(event, ctx)).toBeUndefined();
    const output = await tool!.execute("f1", params);
    expect(output.details).toEqual({ ok: true });
    expect(JSON.stringify(output)).toContain("untrusted");
    expect(activity).toEqual([{ agentId, tool: name, toolCallId: "f1", phase: "start" }]);
    expect(calls).toEqual([
      { path: "/agent-channel/v1/local-folders", body: { eventId, agentId, toolCallId: "f1", call: params } },
    ]);
    expect(guard.findTurn(ctx)?.tainted).toBe(true);
  }
});
it("rejects ungranted rights and never sends a write after a read", async () => {
  const limited = setup({ rights: ["read"] });
  expect((await limited.tool!.execute("w", write)).details).toMatchObject({ ok: false });
  expect(limited.calls).toEqual([]);
  const { guard, ctx, tool, calls } = setup();
  await tool!.execute("r", { op: "list" });
  expect(await guard.beforeToolCall({ toolName: name, toolCallId: "w", params: write }, ctx)).toMatchObject({
    block: true,
  });
  expect((await tool!.execute("w", write)).details).toMatchObject({ ok: false });
  expect(calls).toHaveLength(1);
});
it("pins an approved retry from the private API and accepts no model replacement", async () => {
  const { calls, tool } = setup({ rights: ["write"], approved: true });
  expect((await tool!.execute("x", { ...write, text: "changed" })).details).toMatchObject({ ok: false });
  expect((await tool!.execute("approved", {})).details).toEqual({ ok: true });
  expect(calls).toEqual([
    { path: "/agent-channel/v1/local-folders/approved", body: { eventId, agentId } },
    {
      path: "/agent-channel/v1/local-folders",
      body: { eventId, agentId, toolCallId: "approved", call: write },
    },
  ]);
});
it("never leaks a response fragment, invalid payload or oversized body and never retries", async () => {
  for (const response of [
    () => Response.json({ error: { message: secret } }, { status: 503 }),
    () => new Response(secret),
    () => new Response(secret.repeat(50000)),
    () => Response.json({ kind: "read", path: "/host", text: secret, sha256: "a".repeat(64) }),
  ]) {
    const { tool, calls } = setup(local, response);
    const out = await tool!.execute("r", { op: "list" });
    expect(out.details).toMatchObject({ ok: false });
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(calls).toHaveLength(1);
  }
});
