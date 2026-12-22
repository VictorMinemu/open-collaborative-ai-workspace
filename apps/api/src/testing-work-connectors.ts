import { randomUUID } from "node:crypto";
import {
  type ConnectorBridgeCapability,
  ConnectorBridgeGrant,
  type ConnectorCallResponse,
  ConnectorResultFrame,
  type WorkspaceMcpCapability,
} from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import type { TestClient } from "./testing";
import {
  type ConnectorsStack,
  connectOAuth,
  type Json,
  join,
  ok,
  registerConnector,
  startConnectorsStack,
} from "./testing-connectors";
import { eventually, FakeDevice } from "./testing-device";
import { CLAUDE_CATALOG, grantWorkHost, pairDevice, shareDevice, startSession } from "./testing-workzone";

/**
 * Phase 07.42-06 (ADR-0117): the API half of the Work Zone connector bridge over a real signed Device Link. The fake
 * OAuth MCP server is the service, its tools are the ones the API discovered, and nothing of the API is replaced.
 */
export const CLAUDE_BRIDGE: ConnectorBridgeCapability = { version: 1, runtimes: ["claude-code"] };

export interface BridgeHost {
  device: FakeDevice;
  deviceId: string;
  projectId: string;
  /** The device's pairing, to open another link of the same device. */
  token: string;
  /** Every text frame the API sent after the handshake, as it came. `device.frames` loses those a test waited for. */
  frames: string[];
}

export interface BridgeLease {
  sessionId: string;
  promptId: string;
  generation: string;
}

export interface BridgePrompt {
  sessionId: string;
  promptId: string;
  /** The payload the device received. */
  payload: Json;
}

export interface HostOptions {
  /** What the hello announces. Null = a daemon from before the bridge. */
  bridge?: ConnectorBridgeCapability | null;
  workspaceMcp?: WorkspaceMcpCapability;
}

/** One more link of a paired device, with its hello. */
export async function openBridgeLink(
  s: ConnectorsStack,
  token: string,
  { bridge = CLAUDE_BRIDGE, workspaceMcp }: HostOptions = {},
  sessions?: string[],
): Promise<Pick<BridgeHost, "device" | "frames">> {
  const device = await FakeDevice.openPaired(s.stack.baseUrl, token);
  const frames: string[] = [];
  device.ws.on("message", (data, binary) => {
    if (!binary) frames.push(data.toString());
  });
  device.send({
    type: "hello",
    protocolVersion: 1,
    controlTargets: 1,
    device: { name: "Service host", platform: "linux", host: "service", daemonVersion: "0.0.0-test" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.332", loggedIn: true }],
    ...(sessions ? { sessions } : {}),
    ...(bridge ? { connectorBridge: bridge } : {}),
    ...(workspaceMcp ? { workspaceMcp } : {}),
  });
  await device.next((f) => f.type === "welcome");
  return { device, frames };
}

/** Pairs a service device of `owner` with one project, and lets `users` start sessions on it. */
export async function bridgeHost(
  s: ConnectorsStack,
  owner: TestClient,
  users: string[] = [],
  options: HostOptions = {},
): Promise<BridgeHost> {
  const { deviceId, token } = await pairDevice(s.stack, owner, "Service host");
  const { device, frames } = await openBridgeLink(s, token, options);
  device.send({
    type: "projects.sync",
    projects: [{ localId: randomUUID(), name: "Synthetic project", gitRemote: null, defaultBranch: "main" }],
  });
  const ack = await device.next((f) => f.type === "projects.ack");
  const projectId = (ack.projects as Array<{ projectId: string }>)[0]?.projectId;
  if (!projectId) throw Error("The project was not registered");
  await s.su.query("update app.devices set runtime_catalog = $2::jsonb where id = $1", [
    deviceId,
    JSON.stringify([CLAUDE_CATALOG]),
  ]);
  for (const userId of users) await shareDevice(owner, deviceId, userId);
  if (users.length)
    await grantWorkHost(s.stack, owner, {
      deviceId,
      projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
  return { device, deviceId, projectId, token, frames };
}

/** A prompt the device received and started, in a new session unless one is given. */
export async function startBridgePrompt(
  s: ConnectorsStack,
  host: BridgeHost,
  author: TestClient,
  sessionId?: string,
): Promise<BridgePrompt> {
  const id = sessionId ?? (await startSession(author, host.device, host.projectId));
  const prompt = await ok(
    author.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Who am I in the CRM?" }),
  );
  const command = await host.device.command("prompt", id);
  host.device.ack(command.id);
  host.device.event(id, { type: "prompt.started", promptId: prompt.id });
  await promptStatus(s, prompt.id, "running");
  return { sessionId: id, promptId: prompt.id, payload: command.payload };
}

export async function completeBridgePrompt(s: ConnectorsStack, host: BridgeHost, lease: BridgeLease) {
  host.device.event(lease.sessionId, {
    type: "prompt.completed",
    promptId: lease.promptId,
    usage: { inputTokens: 1, outputTokens: 1 },
  });
  await promptStatus(s, lease.promptId, "completed");
}

const promptStatus = (s: ConnectorsStack, promptId: string, status: string) =>
  eventually(
    async () =>
      (await s.su.query("select status from app.work_prompts where id = $1", [promptId])).rows[0]?.status ===
      status,
  );

/** The grant of a received prompt, read with the strict schema: a daemon's tolerant one would hide a bad grant. */
export function grantOf(prompt: BridgePrompt): { grant: ConnectorBridgeGrant; lease: BridgeLease } {
  const grant = ConnectorBridgeGrant.parse(prompt.payload.connectors);
  const { sessionId, promptId } = prompt;
  return { grant, lease: { sessionId, promptId, generation: grant.generation } };
}

/** One `connector.call` from the device, and its answer. */
export async function callBridgeTool(
  device: FakeDevice,
  lease: BridgeLease,
  name: string,
  args: Json = {},
): Promise<ConnectorCallResponse> {
  const requestId = randomUUID();
  device.send({ type: "connector.call", ...lease, requestId, name, arguments: args });
  const { response, ...of } = ConnectorResultFrame.parse(
    await device.next((f) => f.type === "connector.result" && f.requestId === requestId),
  );
  expect(of).toEqual({ type: "connector.result", ...lease, requestId });
  return response;
}

/** Connects `client` to a server of the fake and waits until the API discovered its tools. */
export async function connectBridgeAccount(s: ConnectorsStack, client: TestClient, serverId: string) {
  expect((await connectOAuth(s, client, serverId)).status).toBe(302);
  await eventually(
    async () =>
      (await s.su.query("select status from app.mcp_servers where id = $1", [serverId])).rows[0]?.status ===
      "ready",
  );
}

/** Registers the file's stack: Ana, a standard member with her own account of the service `CRM`. */
export function connectorBridgeFixture() {
  let s: ConnectorsStack;
  let ana: TestClient;
  let anaId: string;
  let server: Json;
  const hosts: BridgeHost[] = [];
  beforeAll(async () => {
    s = await startConnectorsStack();
    [ana, anaId] = await join(s, "ana@example.test", "Ana Prieto");
    server = await registerConnector(s, { name: "CRM" });
    await connectBridgeAccount(s, ana, server.id);
  });
  afterEach(() => s.fake.setScenario({}));
  afterAll(async () => {
    await Promise.all(hosts.map(({ device }) => device.close()));
    await s?.stop();
  });
  return () => ({
    s,
    ana,
    anaId,
    server,
    /** The name of one of the service's tools in a grant. */
    tool: (name = "whoami") => `${server.safeName}__${name}`,
    /** A device of `owner` (default Víctor) where Ana may work, closed with the file. */
    async host(options: HostOptions = {}, owner = s.victor, users = [anaId]) {
      const host = await bridgeHost(s, owner, users, options);
      hosts.push(host);
      return host;
    },
  });
}
