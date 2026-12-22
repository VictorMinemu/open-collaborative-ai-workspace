import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type BridgeTool, CONNECTOR_BRIDGE_LIMITS, type ConnectorCallResponse } from "@ocw/contracts";
import { afterEach, expect, it } from "vitest";
import type { ConnectorBridgeSnapshot } from "../runtime.js";
import { createClaudeConnectorsServer } from "./claude-server.js";
import { CONNECTOR_SERVER_INSTRUCTIONS, CONNECTOR_STATUS_TEXT } from "./tools.js";

const tools: BridgeTool[] = [
  {
    name: "linear_list_issues",
    title: "Linear · list_issues",
    description: "Lists issues",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    readOnly: true,
  },
  {
    name: "linear_create_issue",
    title: "Linear · create_issue",
    description: "",
    inputSchema: { type: "object" },
    readOnly: false,
  },
];
const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of clean.splice(0)) await close();
});

async function fixture(respond: (name: string, args: unknown) => ConnectorCallResponse) {
  const invoked: Array<{ name: string; args: unknown }> = [];
  const snapshot: ConnectorBridgeSnapshot = {
    generation: randomUUID(),
    promptId: randomUUID(),
    digest: "a".repeat(64),
    tools,
    invoke: async (name, args) => {
      invoked.push({ name, args });
      return respond(name, args);
    },
  };
  const state: { live: ConnectorBridgeSnapshot | null } = { live: snapshot };
  const config = createClaudeConnectorsServer({
    version: "1.0.0",
    digest: snapshot.digest,
    current: () => state.live,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "synthetic-device", version: "1.0.0" });
  await config.instance.connect(serverSide);
  await client.connect(clientSide);
  clean.push(async () => {
    await client.close();
    await config.instance.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: args });
    return { text: (content as Array<{ text: string }>).map((c) => c.text), isError };
  };
  return { config, client, state, snapshot, invoked, call };
}
const ok = (more: Partial<Extract<ConnectorCallResponse, { status: "ok" }>> = {}): ConnectorCallResponse => ({
  status: "ok",
  content: "Synthetic answer",
  truncated: false,
  isError: false,
  ...more,
});

it("lists exactly the granted tools, deferred, with the device's timeout", async () => {
  const { config, client } = await fixture(() => ok());
  expect(config).toMatchObject({
    type: "sdk",
    name: "ocw_connectors",
    timeout: CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs,
  });
  expect(client.getInstructions()).toBe(CONNECTOR_SERVER_INSTRUCTIONS);
  // No `_meta`: `anthropic/alwaysLoad` would put every third-party tool in the prompt (R-05).
  expect((await client.listTools()).tools).toEqual([
    {
      name: "linear_list_issues",
      title: "Linear · list_issues",
      description: "Lists issues",
      inputSchema: tools[0]?.inputSchema,
      annotations: { readOnlyHint: true },
    },
    {
      name: "linear_create_issue",
      title: "Linear · create_issue",
      description: "",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: false },
    },
  ]);
});

it("hands the arguments over and gives the model the API's answer", async () => {
  const answers: ConnectorCallResponse[] = [
    ok(),
    ok({ isError: true, content: "No such issue" }),
    ok({ truncated: true }),
    { status: "refused", code: "plan_mode", message: "Not in plan mode." },
    { status: "denied" },
    { status: "unknown" },
  ];
  const { call, invoked } = await fixture(() => answers.shift() ?? { status: "invalid" });
  expect(await call("linear_list_issues", { query: "open" })).toEqual({
    text: ["Synthetic answer"],
    isError: false,
  });
  expect(invoked).toEqual([{ name: "linear_list_issues", args: { query: "open" } }]);
  expect(await call("linear_list_issues")).toEqual({ text: ["No such issue"], isError: true });
  expect((await call("linear_list_issues")).text).toEqual(["Synthetic answer", "[The answer was cut.]"]);
  // Only the sentence: the code is for the timeline, not for the model.
  expect(await call("linear_create_issue")).toEqual({ text: ["Not in plan mode."], isError: true });
  expect(await call("linear_create_issue")).toEqual({ text: [CONNECTOR_STATUS_TEXT.denied], isError: true });
  expect(await call("linear_create_issue")).toEqual({ text: [CONNECTOR_STATUS_TEXT.unknown], isError: true });
  expect(await call("not_granted")).toEqual({ text: [CONNECTOR_STATUS_TEXT.invalid], isError: true });
});

it("lists and runs nothing without a current grant", async () => {
  const { state, client, call, invoked } = await fixture(() => ok());
  state.live = null;
  expect((await client.listTools()).tools).toEqual([]);
  expect(await call("linear_create_issue")).toEqual({
    text: [CONNECTOR_STATUS_TEXT.unavailable],
    isError: true,
  });
  expect(invoked).toHaveLength(0);
});

it("belongs to one tool set: a call left from it never uses the grant of another author", async () => {
  const { state, snapshot, client, call, invoked } = await fixture(() => ok());
  // The next author has the very same tools; the API puts the author in the digest.
  state.live = { ...snapshot, generation: randomUUID(), digest: "b".repeat(64) };
  expect((await client.listTools()).tools).toEqual([]);
  expect((await call("linear_create_issue")).text).toEqual([CONNECTOR_STATUS_TEXT.unavailable]);
  // The same author again: the instance works on.
  state.live = { ...snapshot, generation: randomUUID() };
  expect((await call("linear_create_issue")).text).toEqual(["Synthetic answer"]);
  expect(invoked).toHaveLength(1);
});

it("withholds an answer that arrives after its grant ended, even when the next grant has the same tools", async () => {
  const { state, snapshot, call } = await fixture(() => {
    state.live = { ...snapshot, generation: randomUUID() };
    return ok();
  });
  expect((await call("linear_create_issue")).text).toEqual([CONNECTOR_STATUS_TEXT.unknown]);
  expect((await call("linear_list_issues")).text).toEqual([CONNECTOR_STATUS_TEXT.unavailable]);
});
