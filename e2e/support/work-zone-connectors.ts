import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { DeviceLink, type DeviceLinkOptions } from "../../apps/local-runtime/src/device-link.ts";
import {
  type EventFrame,
  PromptCommandPayload,
  SessionStartPayload,
} from "../../packages/contracts/src/device-link.ts";
import { OCW_MCP_PROTOCOL, OcwMcpCall, type OcwMcpResponse } from "../../packages/contracts/src/ocw-mcp.ts";
import {
  CONNECTOR_BRIDGE_SERVER,
  type ConnectorBridgeGrant,
  type ConnectorCallResponse,
} from "../../packages/contracts/src/work-connectors.ts";

/**
 * Phase 07.42-17 (ADR-0117): the two far ends of a connector call in a Work Zone session, for the browser proof.
 *
 * - `connectorPeer`: a signed service device whose Claude Code does what the spec says. It announces the connector
 *   bridge and the workspace tools, keeps the grants of the running prompt, and sends the real frames: `connector.call`
 *   and `workspace.mcp.call`, with the runtime's own `tool.started` and `tool.completed` around each, as a daemon does.
 * - `startTicketService`: a remote MCP server on loopback, reached by the API through its egress guard. It counts what
 *   arrives, so a spec can say that a change was made once, or never.
 */

type Event = EventFrame["event"];
type Turn = {
  promptId: string;
  text: string;
  connectors: ConnectorBridgeGrant | null;
  workspace: { generation: string } | null;
  /** ADR-0186: the session may only read its project. */
  readOnly: boolean;
};
const BRIDGE = { version: 1 as const, runtimes: ["claude-code" as const] };
const WORKSPACE = { ...BRIDGE, protocol: OCW_MCP_PROTOCOL } as const;
const WAIT_MS = 30_000;

/** What the spec makes the runtime do in one session. */
export interface RuntimeControls {
  /** The next prompt the session received, already started. */
  turn(sessionId: string): Promise<Turn>;
  say(sessionId: string, text: string): void;
  /** One connector tool by the title its grant gives it. The answer comes when the API gives it, a person's wait included. */
  call(sessionId: string, title: RegExp, args?: Record<string, unknown>): Promise<ConnectorCallResponse>;
  /** One of the workspace's own tools (`connect`). */
  workspace(sessionId: string, call: OcwMcpCall): Promise<OcwMcpResponse>;
  finish(sessionId: string): void;
}

export function connectorPeer(
  options: Pick<DeviceLinkOptions, "url" | "getSignedCredential"> & {
    name: string;
    projectName: string;
    localId: string;
  },
) {
  let link: DeviceLink | undefined;
  const sessions = new Map<string, { seq: number; turn: Turn | null; readOnly: boolean }>();
  const answers = new Map<string, (response: never) => void>();
  const arrived: Array<[string, Turn]> = [];
  const waiting = new Map<string, (turn: Turn) => void>();

  const sessionOf = (id: string) => {
    const session = sessions.get(id);
    if (!session || !link?.connected) throw Error("The peer does not run this session");
    return session;
  };
  const running = (id: string) => {
    const { turn } = sessionOf(id);
    if (!turn) throw Error("No prompt is running");
    return turn;
  };
  const record = (sessionId: string, event: Event) => {
    const session = sessionOf(sessionId);
    link?.send({ type: "event", sessionId, localSeq: ++session.seq, event });
  };
  function ask<T>(send: (requestId: string) => void): Promise<T> {
    const requestId = randomUUID();
    return new Promise<T>((resolve) => {
      answers.set(requestId, resolve as (response: never) => void);
      send(requestId);
    });
  }
  /** The runtime's own row of a tool, as the daemon reports it: the name, and whether it worked. */
  async function asTool<T>(
    sessionId: string,
    name: string,
    run: () => Promise<T>,
    ok: (answer: T) => boolean,
  ) {
    const toolUseId = randomUUID();
    record(sessionId, { type: "tool.started", toolUseId, name, summary: name });
    const answer = await run();
    record(sessionId, {
      type: "tool.completed",
      toolUseId,
      ok: ok(answer),
      summary: ok(answer) ? "Completed" : "Failed",
    });
    return answer;
  }

  const controls: RuntimeControls = {
    turn: (sessionId) => {
      const at = arrived.findIndex(([id]) => id === sessionId);
      const [found] = at < 0 ? [] : arrived.splice(at, 1);
      if (found) return Promise.resolve(found[1]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(sessionId);
          reject(Error("No prompt arrived"));
        }, WAIT_MS);
        waiting.set(sessionId, (turn) => {
          clearTimeout(timer);
          waiting.delete(sessionId);
          resolve(turn);
        });
      });
    },
    say: (sessionId, text) => record(sessionId, { type: "assistant.message", messageId: randomUUID(), text }),
    call: (sessionId, title, args = {}) => {
      const { promptId, connectors } = running(sessionId);
      const tool = connectors?.tools.find((t) => title.test(t.title));
      if (!connectors || !tool)
        throw Error(
          `The prompt was not granted this tool: ${connectors?.tools.map((t) => t.title) ?? "no bridge"}`,
        );
      return asTool(
        sessionId,
        `mcp__${CONNECTOR_BRIDGE_SERVER}__${tool.name}`,
        () =>
          ask<ConnectorCallResponse>((requestId) =>
            link?.send({
              type: "connector.call",
              sessionId,
              promptId,
              generation: connectors.generation,
              requestId,
              name: tool.name,
              arguments: args,
            }),
          ),
        (answer) => answer.status === "ok" && !answer.isError,
      );
    },
    workspace: (sessionId, call) => {
      const { promptId, workspace } = running(sessionId);
      if (!workspace) throw Error("The prompt was not granted the workspace's tools");
      // Report an invalid fixture here, before waiting for a reply to a discarded frame.
      const request = OcwMcpCall.parse(call);
      return asTool(
        sessionId,
        `mcp__ocw__${call.name}`,
        () =>
          ask<OcwMcpResponse>((requestId) =>
            link?.send({
              type: "workspace.mcp.call",
              sessionId,
              promptId,
              generation: workspace.generation,
              requestId,
              call: request,
            }),
          ),
        (answer) => answer.status === "ok",
      );
    },
    finish: (sessionId) => {
      const { promptId } = running(sessionId);
      record(sessionId, {
        type: "prompt.completed",
        promptId,
        usage: { inputTokens: 1200, outputTokens: 180 },
      });
      record(sessionId, { type: "session.state", status: "idle" });
      sessionOf(sessionId).turn = null;
    },
  };

  async function disconnect() {
    const prior = link;
    link = undefined;
    await prior?.stop();
  }
  async function start() {
    if (link) throw Error("The peer is already running");
    const ready = Promise.withResolvers<void>();
    const socket: DeviceLink = new DeviceLink({
      url: options.url,
      getSignedCredential: options.getSignedCredential,
      onOpenFrames: () => [
        {
          type: "hello",
          protocolVersion: 1,
          controlTargets: 1,
          device: { name: options.name, platform: "linux", host: "service", daemonVersion: "0.0.0-test" },
          runtimes: [{ id: "claude-code", installed: true, version: "2.1.332", loggedIn: true }],
          connectorBridge: BRIDGE,
          workspaceMcp: WORKSPACE,
          readOnly: 1,
        },
        {
          type: "capabilities",
          catalogs: [
            {
              runtime: "claude-code",
              runtimeVersion: "2.1.332",
              models: [
                {
                  id: "opus",
                  displayName: "Claude Opus 5.5",
                  description: null,
                  legacy: false,
                  isDefault: true,
                  badge: null,
                  efforts: [{ value: "medium", description: null }],
                  defaultEffort: "medium",
                  contextWindows: [],
                  defaultContextWindow: 1_000_000,
                  fastMode: { supported: false, reason: "model_not_allowed" },
                  supportsAutoMode: false,
                },
              ],
              permissionModes: ["plan", "default", "acceptEdits"],
              fastModeCost: null,
              collectedAt: new Date().toISOString(),
            },
          ],
          fullAccessOptIn: false,
          // A report without a bridge takes it away.
          connectorBridge: BRIDGE,
          workspaceMcp: WORKSPACE,
        },
        {
          type: "projects.sync",
          projects: [
            { name: options.projectName, localId: options.localId, gitRemote: null, defaultBranch: "main" },
          ],
        },
      ],
      onResumeSessions: () => [...sessions.keys()],
      onReady: () => ready.resolve(),
      onRevoked: () => ready.reject(Error("The peer was revoked")),
      onServerFrame: (frame) => {
        if (frame.type !== "connector.result" && frame.type !== "workspace.mcp.result") return;
        const settle = answers.get(frame.requestId);
        answers.delete(frame.requestId);
        settle?.(frame.response as never);
      },
      onCommand: (command, reply, current) => {
        if (!current() || link !== socket) return;
        const { id, kind, sessionId } = command;
        const ack = (ok: boolean) =>
          reply({ type: "ack", commandId: id, ok, ...(ok ? {} : { error: "unavailable" }) });
        if (kind === "session.stop") {
          sessions.delete(sessionId);
          return ack(true);
        }
        if (kind === "session.start") {
          const payload = SessionStartPayload.safeParse(command.payload).data;
          if (payload?.projectLocalId !== options.localId || payload.runtime !== "claude-code")
            return ack(false);
          sessions.set(sessionId, { seq: 0, turn: null, readOnly: payload.readOnly === true });
          ack(true);
          record(sessionId, {
            type: "session.started",
            runtime: payload.runtime,
            runtimeSessionId: randomUUID(),
          });
          record(sessionId, { type: "session.state", status: "idle" });
          return;
        }
        if (kind !== "prompt") return ack(false);
        const session = sessions.get(sessionId);
        const payload = PromptCommandPayload.safeParse(command.payload).data;
        if (!session || session.turn || !payload || "hostFileRefs" in payload) return ack(false);
        const turn: Turn = {
          promptId: payload.promptId,
          text: payload.text,
          connectors: payload.connectors ?? null,
          workspace: payload.workspaceMcp ?? null,
          readOnly: session.readOnly,
        };
        session.turn = turn;
        ack(true);
        record(sessionId, { type: "prompt.started", promptId: turn.promptId });
        const taker = waiting.get(sessionId);
        if (taker) taker(turn);
        else arrived.push([sessionId, turn]);
      },
    });
    link = socket;
    const timer = setTimeout(() => ready.reject(Error("The peer did not connect")), 10_000);
    socket.start();
    try {
      await ready.promise;
    } catch (error) {
      await disconnect();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    controls,
    start,
    disconnect,
    reconnect: async () => {
      await disconnect();
      await start();
    },
    connected: () => link?.connected === true,
  };
}

/** The tools of the ticket service: one that reads and one that changes something. */
const TOOLS = [
  {
    name: "search_tickets",
    description: "Find support tickets by their words.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "create_ticket",
    description: "Open a support ticket.",
    inputSchema: {
      type: "object",
      properties: {
        subject: { type: "string" },
        priority: { type: "string", enum: ["low", "normal", "high"] },
        message: { type: "string" },
      },
      required: ["subject"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

const bodyOf = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    id?: number | string;
    method: string;
    params?: { name?: string; protocolVersion?: string; arguments?: Record<string, unknown> };
  };
};

/** `calls`: every tool call that arrived, with its arguments. Anybody with a key is let in; none is kept. */
export async function startTicketService() {
  const calls: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (!req.headers.authorization) return send(401, { error: "unauthorized" });
    if (req.method !== "POST") return send(405);
    const { id, method, params } = await bodyOf(req);
    if (id === undefined) return send(202);
    const answer = (result: unknown) => send(200, { jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return answer({
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "tickets", version: "1.0.0" },
      });
    if (method === "tools/list") return answer({ tools: TOOLS });
    if (method !== "tools/call" || !TOOLS.some((tool) => tool.name === params?.name))
      return send(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } });
    calls.push({ tool: params?.name ?? "", arguments: params?.arguments ?? {} });
    const text = params?.name === "create_ticket" ? "Ticket 4821 created" : "3 tickets found";
    return answer({ content: [{ type: "text", text }] });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    /** As the API reaches it (`OCW_EGRESS_TEST_HOSTS`, scripts/e2e-isolated.sh). */
    url: `http://fake-mcp:${port}/mcp`,
    calls,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
