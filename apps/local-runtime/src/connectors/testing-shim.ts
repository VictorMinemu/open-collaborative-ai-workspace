import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BridgeTool,
  ConnectorBridgeGrant,
  type ConnectorCallFrame,
  type ConnectorCallResponse,
} from "@ocw/contracts";
import { ControlSocketServer, controlSocketPath } from "../control-socket.js";
import { ConnectorShimRegistry, connectorShimEnv } from "../ocw-mcp/shim-token.js";
import { ConnectorBridgeRelay } from "./relay.js";

export const READ_TOOL = "crm__whoami";
export const WRITE_TOOL = "crm__create_record";
export const bridgeTools: BridgeTool[] = [
  {
    name: READ_TOOL,
    title: "CRM · whoami",
    description: "Says who asked",
    inputSchema: { type: "object", properties: { $id: { type: "string" } } },
    readOnly: true,
  },
  {
    name: WRITE_TOOL,
    title: "CRM · create_record",
    description: "",
    inputSchema: { type: "object" },
    readOnly: false,
  },
];
export const ANA = "a".repeat(64);
export const BEN = "b".repeat(64);
export const bridgeGrant = (digest = ANA, tools = bridgeTools) =>
  ConnectorBridgeGrant.parse({ version: 1, generation: randomUUID(), digest, tools });

/** The relay, the registry and the private control socket of one synthetic session. The API is `answer`. */
export async function connectorShimFixture(
  clean: Array<() => Promise<void>>,
  answer: (frame: ConnectorCallFrame) => ConnectorCallResponse | null = () => ({
    status: "ok",
    content: "Synthetic answer",
    truncated: false,
    isError: false,
  }),
) {
  // Short: the control socket's path has a hard limit.
  const home = await mkdtemp(join(tmpdir(), "ocw-cs-"));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const session = randomUUID();
  let localId = `lp_${randomUUID()}`;
  const frames: ConnectorCallFrame[] = [];
  const relay = new ConnectorBridgeRelay({
    send: (frame) => {
      frames.push(frame);
      const response = answer(frame);
      const { type: _type, name: _name, arguments: _arguments, ...lease } = frame;
      if (response) relay.onServerFrame({ ...lease, type: "connector.result", response });
      return true;
    },
  });
  const registry = new ConnectorShimRegistry(home, (id) => (id === session ? localId : null));
  const handle = registry.handle(session, localId, relay.forSession(session));
  /** A running prompt with its grant (null = the author has no connector tools). */
  const prompt = (grant: ConnectorBridgeGrant | null = bridgeGrant()) => {
    const promptId = randomUUID();
    relay.onPrompt(session, promptId, grant ?? undefined);
    relay.onTurnStarted(session, promptId);
    return { promptId, grant, end: () => relay.onTurnEnded(session, promptId) };
  };
  const issue = async () => {
    const shim = await handle.shim?.();
    if (!shim) throw new Error("no synthetic shim");
    return { shim, env: connectorShimEnv(home, shim) };
  };
  const socket = new ControlSocketServer(controlSocketPath(home), (req, signal) =>
    registry.control(req, signal),
  );
  await socket.listen();
  clean.push(async () => {
    await socket.close();
    await registry.stop();
    relay.stop();
  });
  return {
    home,
    session,
    relay,
    registry,
    handle,
    frames,
    prompt,
    issue,
    move: () => {
      localId = `lp_${randomUUID()}`;
    },
  };
}
