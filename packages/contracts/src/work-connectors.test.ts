import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConnectorCallSurface } from "./connector-accounts";
import {
  CapabilitiesFrame,
  DeviceToServerFrame,
  HelloFrame,
  PromptCommandPayload,
  PromptPayload,
  ServerToDeviceFrame,
  SessionStartPayload,
} from "./device-link";
import { SERVER_ONLY_SESSION_EVENTS, SessionEvent } from "./session-events";
import {
  BridgeToolName,
  CONNECTOR_BRIDGE_LIMITS,
  CONNECTOR_BRIDGE_SERVER,
  ConnectorBridgeCapability,
  ConnectorBridgeGrant,
  ConnectorBridgeRefusal,
  ConnectorCallFrame,
  ConnectorCallResponse,
  ConnectorResultFrame,
  ConnectorRevokeFrame,
  WorkConnectorCallCode,
  WorkConnectorCallsResponse,
  WorkConnectorCallView,
} from "./work-connectors";

const lease = { sessionId: randomUUID(), promptId: randomUUID(), generation: randomUUID() };
const requestId = randomUUID();

const tool = (name = "linear_create_issue") => ({
  name,
  title: "Linear · create_issue",
  description: "Create an issue.",
  inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  readOnly: false,
});
const grant = (tools: unknown[] = [tool()]) => ({
  version: 1,
  generation: lease.generation,
  digest: "a".repeat(64),
  tools,
});
const call = (args: Record<string, unknown> = { title: "Hello" }) => ({
  type: "connector.call",
  ...lease,
  requestId,
  name: "linear_create_issue",
  arguments: args,
});
const result = (response: unknown = { status: "ok", content: "done", truncated: false, isError: false }) => ({
  type: "connector.result",
  ...lease,
  requestId,
  response,
});
const revoke = () => ({
  type: "connector.revoke",
  sessionId: lease.sessionId,
  generation: lease.generation,
});

const hello = () => ({
  type: "hello",
  protocolVersion: 1,
  device: { name: "Laptop", platform: "darwin" },
  runtimes: [],
});
const capabilities = () => ({ type: "capabilities", catalogs: [], fullAccessOptIn: false });
const prompt = () => ({ promptId: randomUUID(), text: "Fix the login" });
const start = () => ({
  projectLocalId: "local-1",
  runtime: "claude-code" as const,
  permissionMode: "default" as const,
});
const bridge = () => ({ version: 1, runtimes: ["claude-code", "codex"] });

const FORBIDDEN_KEYS = [
  "url",
  "host",
  "token",
  "secret",
  "serverId",
  "accountId",
  "label",
  "audience",
  "accessToken",
  "refreshToken",
  "headers",
];

/** Every key at any depth of what actually crosses the wire. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysOf(child)]);
}
const onTheWire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

describe("old peers", () => {
  it("parses a hello, capabilities, prompt and start without the new fields exactly as before", () => {
    for (const [schema, value] of [
      [HelloFrame, hello()],
      [CapabilitiesFrame, capabilities()],
      [PromptPayload, prompt()],
      [SessionStartPayload, start()],
    ] as const) {
      expect(onTheWire(schema.parse(value))).toStrictEqual(value);
    }
    expect(DeviceToServerFrame.parse(hello())).toEqual(hello());
    expect(onTheWire(SessionStartPayload.parse({ projectLocalId: "local-1" }))).toStrictEqual(start());
  });

  it("keeps the announced capability and the grant when they are valid", () => {
    expect(HelloFrame.parse({ ...hello(), connectorBridge: bridge() }).connectorBridge).toEqual(bridge());
    expect(CapabilitiesFrame.parse({ ...capabilities(), connectorBridge: bridge() }).connectorBridge).toEqual(
      bridge(),
    );
    expect(PromptPayload.parse({ ...prompt(), connectors: grant() }).connectors).toEqual(grant());
    expect(SessionStartPayload.parse({ ...start(), connectors: grant() }).connectors).toEqual(grant());
  });

  it("reads an unknown or malformed bridge capability as absent, with the handshake intact", () => {
    for (const connectorBridge of [
      { version: 2, runtimes: [] },
      { version: 1 },
      { version: 1, runtimes: ["claude-code", "claude-code"] },
      { version: 1, runtimes: ["opencode"] },
      { version: 1, runtimes: [], extra: true },
      "yes",
      null,
      7,
    ]) {
      const parsed = HelloFrame.parse({ ...hello(), connectorBridge });
      expect(parsed.connectorBridge).toBeUndefined();
      expect(onTheWire(parsed)).toStrictEqual(hello());
      const refreshed = CapabilitiesFrame.parse({ ...capabilities(), connectorBridge });
      expect(refreshed.connectorBridge).toBeUndefined();
      expect(onTheWire(refreshed)).toStrictEqual(capabilities());
    }
  });

  it("reads an unknown or malformed grant as absent, with the command intact", () => {
    const sent = prompt();
    for (const connectors of [
      { ...grant(), version: 2 },
      { ...grant(), url: "https://canary-mcp.example.test" },
      grant([tool("bad name")]),
      { tools: [] },
      [],
      null,
    ]) {
      expect(onTheWire(PromptPayload.parse({ ...sent, connectors }))).toStrictEqual(sent);
      expect(onTheWire(PromptCommandPayload.parse({ ...sent, connectors }))).toStrictEqual(sent);
      expect(onTheWire(SessionStartPayload.parse({ ...start(), connectors }))).toStrictEqual(start());
    }
  });

  it("announces the bridge with no usable runtime (R-05)", () => {
    expect(ConnectorBridgeCapability.parse({ version: 1, runtimes: [] })).toEqual({
      version: 1,
      runtimes: [],
    });
  });
});

describe("frames", () => {
  it("carries each frame in its own direction only", () => {
    expect(DeviceToServerFrame.parse(call())).toEqual(call());
    expect(ServerToDeviceFrame.parse(result())).toEqual(result());
    expect(ServerToDeviceFrame.parse(revoke())).toEqual(revoke());
    expect(ServerToDeviceFrame.safeParse(call()).success).toBe(false);
    expect(DeviceToServerFrame.safeParse(result()).success).toBe(false);
    expect(DeviceToServerFrame.safeParse(revoke()).success).toBe(false);
  });

  it.each(FORBIDDEN_KEYS)("refuses an extra %s key everywhere", (key) => {
    const extra = { [key]: "x" };
    expect(ConnectorBridgeGrant.safeParse({ ...grant(), ...extra }).success).toBe(false);
    expect(ConnectorBridgeGrant.safeParse(grant([{ ...tool(), ...extra }])).success).toBe(false);
    expect(ConnectorCallFrame.safeParse({ ...call(), ...extra }).success).toBe(false);
    expect(ConnectorResultFrame.safeParse({ ...result(), ...extra }).success).toBe(false);
    expect(ConnectorRevokeFrame.safeParse({ ...revoke(), ...extra }).success).toBe(false);
    for (const response of [
      { status: "ok", content: "", truncated: false, isError: false },
      { status: "refused", code: "blocked", message: "Not allowed." },
      { status: "denied" },
    ]) {
      expect(ConnectorResultFrame.safeParse(result(response)).success).toBe(true);
      expect(ConnectorResultFrame.safeParse(result({ ...response, ...extra })).success).toBe(false);
    }
  });

  it("answers with one closed response shape", () => {
    for (const status of ["invalid", "denied", "unavailable", "unknown"]) {
      expect(ConnectorCallResponse.parse({ status })).toEqual({ status });
      expect(ConnectorCallResponse.safeParse({ status, message: "why" }).success).toBe(false);
    }
    for (const code of ConnectorBridgeRefusal.options) {
      expect(ConnectorCallResponse.safeParse({ status: "refused", code, message: "No." }).success).toBe(true);
    }
    for (const response of [
      { status: "refused", code: "other", message: "No." },
      { status: "refused", code: "blocked", message: "x".repeat(301) },
      { status: "refused", code: "blocked" },
      { status: "ok", content: "x" },
      { status: "conflict" },
    ]) {
      expect(ConnectorCallResponse.safeParse(response).success).toBe(false);
    }
  });

  it("never carries a canary URL, token or identifying key", () => {
    // What the API holds next to a tool when it mints the grant and answers a call.
    const account = {
      url: "https://canary-mcp.example.test/mcp",
      host: "canary-mcp.example.test",
      accessToken: "CANARY-ACCESS-TOKEN",
      refreshToken: "CANARY-REFRESH-TOKEN",
      serverId: randomUUID(),
      accountId: randomUUID(),
      label: "CANARY-LABEL",
      audience: { kind: "company" },
    };
    const held = { ...account, ...tool() };

    // Forwarding the row as it is held is refused, never stripped and sent.
    expect(ConnectorBridgeGrant.safeParse(grant([held])).success).toBe(false);
    expect(ConnectorCallFrame.safeParse({ ...account, ...call() }).success).toBe(false);
    expect(ConnectorResultFrame.safeParse({ ...account, ...result() }).success).toBe(false);
    expect(ConnectorRevokeFrame.safeParse({ ...account, ...revoke() }).success).toBe(false);

    const { name, title, description, inputSchema, readOnly } = held;
    const connectors = ConnectorBridgeGrant.parse(
      grant([{ name, title, description, inputSchema, readOnly }]),
    );
    const frames = [
      { type: "command", kind: "prompt", payload: PromptPayload.parse({ ...prompt(), connectors }) },
      {
        type: "command",
        kind: "session.start",
        payload: SessionStartPayload.parse({ ...start(), connectors }),
      },
      DeviceToServerFrame.parse(call()),
      ServerToDeviceFrame.parse(result()),
      ServerToDeviceFrame.parse(
        result({ status: "refused", code: "needs_reconnect", message: "Connect Linear again." }),
      ),
      ServerToDeviceFrame.parse(revoke()),
    ];
    const canaries = [...Object.values(account).filter((v) => typeof v === "string"), "canary", "CANARY"];
    for (const frame of frames) {
      const text = JSON.stringify(frame);
      for (const canary of canaries) expect(text).not.toContain(canary);
      expect(keysOf(onTheWire(frame)).filter((key) => FORBIDDEN_KEYS.includes(key))).toEqual([]);
    }
    expect(JSON.stringify(frames[0])).toContain("linear_create_issue");
  });
});

describe("bounds", () => {
  it("keeps the runtime's qualified tool name within 64 characters", () => {
    const max = "a".repeat(CONNECTOR_BRIDGE_LIMITS.nameChars);
    expect(CONNECTOR_BRIDGE_LIMITS.nameChars).toBe(40);
    expect(`mcp__${CONNECTOR_BRIDGE_SERVER}__`).toBe("mcp__ocw_connectors__");
    expect(`mcp__${CONNECTOR_BRIDGE_SERVER}__${max}`.length).toBeLessThanOrEqual(64);
    expect(BridgeToolName.safeParse(max).success).toBe(true);
    for (const name of [`${max}a`, "linear.create", "linear create", "", "créer", "linear\n"]) {
      expect(BridgeToolName.safeParse(name).success).toBe(false);
      expect(ConnectorBridgeGrant.safeParse(grant([tool(name)])).success).toBe(false);
      expect(ConnectorCallFrame.safeParse({ ...call(), name }).success).toBe(false);
    }
  });

  it("refuses two tools with one name in a grant", () => {
    expect(ConnectorBridgeGrant.safeParse(grant([tool("a"), tool("b")])).success).toBe(true);
    expect(ConnectorBridgeGrant.safeParse(grant([tool("a"), tool("a")])).success).toBe(false);
  });

  it("refuses a grant over the tool cap or over the byte cap", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => tool(`t${i}`));
    expect(ConnectorBridgeGrant.safeParse(grant(many(CONNECTOR_BRIDGE_LIMITS.tools))).success).toBe(true);
    expect(ConnectorBridgeGrant.safeParse(grant(many(CONNECTOR_BRIDGE_LIMITS.tools + 1))).success).toBe(
      false,
    );

    // Each tool is within its own bounds; only the sum is too big.
    const heavy = (n: number) =>
      many(n).map((t) => ({ ...t, inputSchema: { type: "object", description: "x".repeat(15_000) } }));
    expect(ConnectorBridgeGrant.safeParse(grant(heavy(30))).success).toBe(true);
    const over = grant(heavy(40));
    expect(JSON.stringify(over).length).toBeGreaterThan(CONNECTOR_BRIDGE_LIMITS.grantBytes);
    expect(ConnectorBridgeGrant.safeParse(over).success).toBe(false);
  });

  it("refuses an input schema that is not a bounded object schema", () => {
    const withSchema = (inputSchema: unknown) => grant([{ ...tool(), inputSchema }]);
    expect(ConnectorBridgeGrant.safeParse(withSchema({ type: "object" })).success).toBe(true);
    for (const inputSchema of [
      {},
      { type: "string" },
      { type: ["object", "null"] },
      { oneOf: [{ type: "object" }] },
      [],
      "object",
      { type: "object", description: "x".repeat(CONNECTOR_BRIDGE_LIMITS.schemaBytes) },
    ]) {
      expect(ConnectorBridgeGrant.safeParse(withSchema(inputSchema)).success).toBe(false);
    }
  });

  it("refuses call arguments over 32 KiB, counted in bytes", () => {
    const wrapper = JSON.stringify({ q: "" }).length;
    const fits = "x".repeat(CONNECTOR_BRIDGE_LIMITS.argumentsBytes - wrapper);
    expect(CONNECTOR_BRIDGE_LIMITS.argumentsBytes).toBe(32 * 1024);
    expect(ConnectorCallFrame.safeParse(call({ q: fits })).success).toBe(true);
    expect(ConnectorCallFrame.safeParse(call({ q: `${fits}x` })).success).toBe(false);
    expect(ConnectorCallFrame.safeParse(call({ q: "é".repeat(20_000) })).success).toBe(false);
    expect(ConnectorCallFrame.safeParse({ ...call(), arguments: ["x"] }).success).toBe(false);
  });

  it("refuses deeply nested arguments without throwing", () => {
    const depth = 15_000;
    const nested: unknown = JSON.parse(`${"[".repeat(depth)}${"]".repeat(depth)}`);
    expect(() => DeviceToServerFrame.safeParse(call({ nested }))).not.toThrow();
  });

  it("refuses a result content over 32 KiB, counted in the text's own bytes", () => {
    const ok = (content: string) => result({ status: "ok", content, truncated: true, isError: false });
    const max = CONNECTOR_BRIDGE_LIMITS.contentBytes;
    expect(max).toBe(32 * 1024);
    expect(ConnectorResultFrame.safeParse(ok("x".repeat(max))).success).toBe(true);
    // The connector call core cuts by raw bytes, so quotes and new lines must not make a full answer unsendable.
    expect(ConnectorResultFrame.safeParse(ok('"'.repeat(max))).success).toBe(true);
    expect(ConnectorResultFrame.safeParse(ok("x".repeat(max + 1))).success).toBe(false);
    expect(ConnectorResultFrame.safeParse(ok("é".repeat(max / 2 + 1))).success).toBe(false);
  });

  it("orders the deadlines so an approval never outlives its transport", () => {
    const l = CONNECTOR_BRIDGE_LIMITS;
    expect(l.deviceTimeoutMs).toBeGreaterThanOrEqual(l.serverDeadlineMs);
    expect(l.serverDeadlineMs).toBeGreaterThanOrEqual(l.approvalWaitMs + l.executeMs);
  });
});

it("audits Work Zone connector calls under their own surface", () => {
  expect(ConnectorCallSurface.parse("work_zone")).toBe("work_zone");
});

describe("the timeline of connector calls", () => {
  const callId = randomUUID();
  const events = [
    { type: "connector.call", callId, state: "running" },
    { type: "connector.call", callId, state: "awaiting_approval", approvalId: randomUUID() },
    { type: "connector.card", cardId: randomUUID() },
  ];

  it("has events that only the API writes, with ids and a state", () => {
    for (const event of events) {
      expect(SessionEvent.parse(event)).toEqual(event);
      expect(SERVER_ONLY_SESSION_EVENTS.has(event.type as SessionEvent["type"])).toBe(true);
    }
    expect(SessionEvent.safeParse({ type: "connector.call", callId, state: "done" }).success).toBe(false);
    expect(SessionEvent.safeParse({ type: "connector.call", callId: "crm", state: "ok" }).success).toBe(
      false,
    );
  });

  it.each([
    "accountLabel",
    "label",
    "service",
    "name",
    "tool",
    "arguments",
    "content",
    "code",
    "authorUserId",
  ])("refuses %s in an event", (field) => {
    for (const event of events)
      expect(SessionEvent.safeParse({ ...event, [field]: "x" }).success).toBe(false);
  });

  const view = {
    callId,
    promptId: lease.promptId,
    state: "ok",
    service: "CRM",
    action: "Who am I",
    readOnly: true,
    accountLabel: "Work",
    ownAccount: true,
    approvalId: null,
    refusalCode: null,
    createdAt: "2026-12-22T10:00:00.000Z",
    finishedAt: "2026-12-22T10:00:01.000Z",
  };

  it("lists a prompt's calls for one viewer, without arguments or content", () => {
    expect(WorkConnectorCallView.parse(view)).toEqual(view);
    expect(WorkConnectorCallsResponse.parse({ calls: [view] })).toEqual({ calls: [view] });
    // A name that was not in the grant belongs to no service.
    const unnamed = {
      ...view,
      state: "refused",
      refusalCode: "invalid",
      service: null,
      action: null,
      readOnly: null,
      accountLabel: null,
      ownAccount: false,
    };
    expect(WorkConnectorCallView.parse(unnamed)).toEqual(unnamed);
    for (const field of ["arguments", "content", "accountId", "serverId", "requestId", "message"])
      expect(WorkConnectorCallView.safeParse({ ...view, [field]: "x" }).success).toBe(false);
    for (const long of [
      { service: "x".repeat(121) },
      { action: "x".repeat(121) },
      { accountLabel: "x".repeat(61) },
    ])
      expect(WorkConnectorCallView.safeParse({ ...view, ...long }).success).toBe(false);
  });

  it("can say every refusal a device can be told", () => {
    for (const code of ConnectorBridgeRefusal.options) expect(WorkConnectorCallCode.options).toContain(code);
  });
});
