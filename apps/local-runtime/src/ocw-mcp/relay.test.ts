import { randomUUID } from "node:crypto";
import {
  OCW_MCP_PROTOCOL,
  type WorkspaceMcpCallFrame,
  type WorkspaceMcpGrant,
  type WorkspaceMcpResultFrame,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import { DeviceLink } from "../device-link.js";
import { signedDeviceFixture } from "../testing-signed-device.js";
import { WorkspaceMcpRelay } from "./relay.js";

function grant(): WorkspaceMcpGrant {
  return { version: 1, protocol: OCW_MCP_PROTOCOL, generation: randomUUID(), scopes: ["identity:read"] };
}
const who = { name: "whoami", arguments: {} };
function answer({
  sessionId,
  promptId,
  generation,
  requestId,
}: WorkspaceMcpCallFrame): WorkspaceMcpResultFrame {
  return {
    type: "workspace.mcp.result",
    sessionId,
    promptId,
    generation,
    requestId,
    response: {
      name: "whoami",
      status: "ok",
      result: { memberId: randomUUID(), operations: ["identity:read"] },
    },
  };
}
it("correlates a private call to one running prompt, never to an adapter-selected lease", async () => {
  const sent: WorkspaceMcpCallFrame[] = [];
  const relay = new WorkspaceMcpRelay({ send: (frame) => !!sent.push(frame) });
  const [id, second, prompt, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
  const handle = relay.forSession(id);
  expect(handle.snapshot()).toBeNull();
  relay.onPrompt(id, null, grant());
  expect(await handle.snapshot()?.invoke(who)).toEqual({ status: "unavailable" });
  const g = grant();
  relay.onPrompt(id, prompt, g);
  relay.onPrompt(second, other, grant());
  relay.onTurnStarted(id, prompt);
  relay.onTurnStarted(second, other);
  const first = handle.snapshot()!;
  expect(first.scopes).toEqual(["identity:read"]);
  expect(await first.invoke({ ...who, promptId: other })).toEqual({ status: "invalid" });
  expect(await first.invoke({ name: "tasks", arguments: { op: "inspect", taskId: randomUUID() } })).toEqual({
    status: "denied",
  });
  const one = first.invoke(who),
    two = relay.forSession(second).snapshot()!.invoke(who);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toMatchObject({
    type: "workspace.mcp.call",
    sessionId: id,
    promptId: prompt,
    generation: g.generation,
    call: who,
  });
  const a = answer(sent[0]!),
    b = answer(sent[1]!);
  for (const field of ["sessionId", "promptId", "generation", "requestId"])
    relay.onServerFrame({ ...a, [field]: randomUUID(), response: { status: "denied" } });
  relay.onServerFrame(b);
  relay.onServerFrame(a);
  relay.onServerFrame({ ...a, response: { status: "denied" } });
  expect(await one).toEqual(a.response);
  expect(await two).toEqual(b.response);
  const next = randomUUID();
  relay.onPrompt(id, next, grant());
  relay.onTurnStarted(id, next);
  relay.onTurnEnded(id, prompt);
  expect(await first.invoke(who)).toEqual({ status: "unavailable" });
  const active = handle.snapshot()!.invoke(who);
  relay.onServerFrame({ ...a, requestId: sent[2]!.requestId });
  relay.onServerFrame({ ...answer(sent[2]!), response: { status: "denied" } });
  expect(await active).toEqual({ status: "denied" });
  relay.onPrompt(id, other, undefined);
  expect(handle.snapshot()).toBeNull();
  relay.onTurnStarted(id, other);
  expect(handle.snapshot()).toBeNull();
});
it("cannot queue private frames for a later connection, even on the ordinary link path", async () => {
  const peer = await signedDeviceFixture("http://127.0.0.1");
  const link = new DeviceLink({
    url: "ws://127.0.0.1",
    getSignedCredential: peer.credential,
    onOpenFrames: () => [],
    onCommand: () => {},
  });
  const call: WorkspaceMcpCallFrame = {
    type: "workspace.mcp.call",
    sessionId: randomUUID(),
    promptId: randomUUID(),
    generation: randomUUID(),
    requestId: randomUUID(),
    call: { name: "whoami", arguments: {} },
  };
  expect(link.sendWorkspaceCall(call)).toBe(false);
  link.send(call);
  expect(link.queuedFrames).toBe(0);
});
