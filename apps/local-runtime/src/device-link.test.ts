// The Device Link's server → device frame limit (06.1-03, P-01): the socket's `maxPayload` is pinned to the shared
// `DEVICE_LINK_MAX_COMMAND_FRAME_BYTES`, so a frame above it closes the link (1009) and the link reconnects, while a
// frame up to it reaches `onCommand`. Against a real local `ws` server; nothing listens on the device side.

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
  type CommandFrame,
  DEVICE_LINK_MAX_COMMAND_FRAME_BYTES,
  DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
  DEVICE_PARK_TIMEOUT_MS,
  DEVICE_RESUME_TIMEOUT_MS,
  type DeviceToServerFrame,
  RUNTIME_COMPATIBILITY_MANIFEST,
  type ServerToDeviceFrame,
} from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { DeviceLink, type DeviceLinkOptions } from "./device-link.js";
import type { Logger } from "./logger.js";
import { signedDeviceFixture } from "./testing-signed-device.js";

class LinkServer {
  readonly wss: WebSocketServer;
  readonly sockets: WebSocket[] = [];
  readonly closeCodes: number[] = [];
  automaticWelcome?: ReturnType<typeof welcome>;
  fixture!: Awaited<ReturnType<typeof signedDeviceFixture>>;
  omitChallenge = false;
  private readonly listeners: Array<(ws: WebSocket) => void> = [];
  onPeer(accept: (ws: WebSocket) => void) {
    this.listeners.push(accept);
  }

  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1", maxPayload: 1024 * 1024 });
    this.wss.on("connection", (ws, req) => {
      this.sockets.push(ws);
      if (!this.omitChallenge) {
        const admit = this.fixture.prove(ws, req);
        ws.once("message", (data) => {
          admit(JSON.parse(String(data)));
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.on("message", (msg, isBinary) => {
            if (!this.automaticWelcome || isBinary) return;
            const frame = JSON.parse(String(msg));
            if (frame.type === "hello") ws.send(JSON.stringify(this.automaticWelcome));
            if (frame.type === "resume") ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
          });
          for (const listen of this.listeners) listen(ws);
        });
      }
      ws.on("close", (code) => {
        this.closeCodes.push(code);
      });
    });
  }
  get url(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/runtime/ws`;
  }
  async ready(): Promise<void> {
    await new Promise<void>((resolve) => this.wss.once("listening", () => resolve()));
    this.fixture = await signedDeviceFixture(new URL(this.url.replace(/^ws:/, "http:")).origin);
  }
  /** Polls `fn` until it returns a value (state changes come from both the server and the link). */
  async waitFor<T>(fn: () => T | undefined, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = fn();
      if (v !== undefined) return v;
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

/** A serialized command frame of exactly `bytes` bytes (ASCII padding in the payload). */
function commandOfSize(bytes: number, id = "c1"): string {
  const empty = JSON.stringify({
    type: "command",
    id,
    kind: "prompt",
    sessionId: "s1",
    payload: { pad: "" },
  });
  return JSON.stringify({
    type: "command",
    id,
    kind: "prompt",
    sessionId: "s1",
    payload: { pad: "a".repeat(bytes - empty.length) },
  });
}

let server: LinkServer;
let link: DeviceLink | null;
let commands: CommandFrame[];

beforeEach(async () => {
  server = new LinkServer();
  await server.ready();
  link = null;
  commands = [];
});

afterEach(async () => {
  await link?.stop();
  await server.close();
});

function startLink(maxPayload?: number, drain = false): DeviceLink {
  server.automaticWelcome = welcome(drain);
  link = new DeviceLink({
    url: server.url,
    getSignedCredential: server.fixture.credential,
    onOpenFrames: () => [hello()],
    onCommand: (c) => commands.push(c),
    backoffMinMs: 10,
    backoffMaxMs: 20,
    heartbeatMs: 60_000,
    ...(maxPayload === undefined ? {} : { maxPayload }),
  });
  link.start();
  return link;
}

const connected = (n: number) =>
  server.waitFor(() => (server.sockets.length >= n && link?.connected ? true : undefined));

function hello(sessions?: string[]): DeviceToServerFrame {
  return {
    type: "hello",
    protocolVersion: 1,
    device: { name: "Test peer", platform: "linux" },
    runtimes: [],
    sessions,
  };
}

function welcome(drain = true) {
  return {
    type: "welcome",
    deviceId: server.fixture.binding.deviceId,
    organizationId: server.fixture.binding.organizationId,
    resume: 1,
    eventReceipts: 1,
    ...(drain ? { drain: 1 } : {}),
  };
}

it("requires a signed source even if an obsolete caller supplies a connection credential", () => {
  const open = vi.fn();
  for (const legacy of [{ token: "synthetic-old" }, { getAccessToken: vi.fn() }, {}]) {
    const options = {
      url: server.url,
      onOpenFrames: () => [hello()],
      onCommand: () => {},
      createSocket: open,
      ...legacy,
    };
    expect(() => new DeviceLink(options as unknown as DeviceLinkOptions)).toThrow(/signed/i);
  }
  expect(open).not.toHaveBeenCalled();
});

describe("a link that takes its time (ADR-0210)", () => {
  it("prepares before it opens a socket, so the server never waits for it", async () => {
    server.automaticWelcome = welcome();
    const gate = Promise.withResolvers<void>();
    const open = vi.fn(() => [hello()]);
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      prepare: () => gate.promise,
      onOpenFrames: open,
      onCommand: () => {},
      backoffMinMs: 10,
      backoffMaxMs: 20,
    });
    link.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.sockets).toHaveLength(0);
    gate.resolve();
    await connected(1);
    expect(open).toHaveBeenCalledOnce();
  });

  /** A credential that the link renews `ms` after it got it. */
  const brief = async (ms: number) => ({
    ...(await server.fixture.credential()),
    refreshAtMs: Date.now() + ms,
  });

  it("gets the next credential before it closes, and says that it is only that", async () => {
    server.automaticWelcome = welcome();
    const gate = Promise.withResolvers<void>();
    const reasons: string[] = [];
    let asked = 0;
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: async () => {
        if (++asked === 1) return brief(50);
        await gate.promise;
        return server.fixture.credential();
      },
      onOpenFrames: () => [hello()],
      onRenewing: () => reasons.push(`renewing while ${link?.connected ? "open" : "closed"}`),
      onDisconnect: (reason) => reasons.push(reason),
      onCommand: () => {},
      // The next link does not wait for any backoff.
      backoffMinMs: 60_000,
    });
    link.start();
    await connected(1);
    await server.waitFor(() => asked === 2 || undefined);
    expect(link.connected).toBe(true);
    expect(reasons).toEqual([]);
    gate.resolve();
    await connected(2);
    expect(reasons).toEqual(["renewing while open", "renew"]);
    expect(asked).toBe(2);
  });

  it("keeps a working link when the next credential fails", async () => {
    server.automaticWelcome = welcome();
    let asked = 0;
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: async () => {
        if (++asked === 1) return brief(50);
        throw new Error("no answer");
      },
      onOpenFrames: () => [hello()],
      onCommand: () => {},
    });
    link.start();
    await connected(1);
    await server.waitFor(() => asked === 2 || undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(link.connected).toBe(true);
    expect(server.sockets).toHaveLength(1);
  });
});

describe("connection authority", () => {
  it("isolates a failed artifact ACK from replay, a replacement socket and the final drain", async () => {
    const clients: WebSocket[] = [];
    const replies: Parameters<DeviceLinkOptions["onCommand"]>[1][] = [];
    const received: DeviceToServerFrame[] = [];
    const offers = { checkout: 1, sessionFiles: 1, sessionArtifacts: 1 } as const;
    const negotiated = { ...welcome(), ...offers };
    server.automaticWelcome = negotiated;
    server.onPeer((ws) =>
      ws.on("message", (chunk) => {
        const frame = JSON.parse(chunk.toString()) as DeviceToServerFrame;
        if (frame.type === "ack" || frame.type === "drain") received.push(frame);
        if (frame.type === "drain")
          ws.send(JSON.stringify({ type: "drain.ack", requestId: frame.requestId }));
      }),
    );
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      onOpenFrames: () => [{ ...hello(), ...offers }],
      onCommand: (_command, reply) => replies.push(reply),
      backoffMinMs: 10,
      backoffMaxMs: 20,
      createSocket: (url, headers) => {
        const client = new WebSocket(url, { headers });
        clients.push(client);
        return client;
      },
    });
    const id = randomUUID(),
      sessionId = randomUUID();
    const command = JSON.stringify({
      type: "command",
      id,
      kind: "session.artifact.publish",
      sessionId,
      payload: {
        transferId: id,
        sessionId,
        selectionIdentity: "a".repeat(43),
        checkoutGeneration: randomUUID(),
        policyRevision: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const ack = {
      type: "ack",
      commandId: id,
      ok: true,
      artifactReceipt: { transferId: id, receiptId: randomUUID() },
    } as const;
    link.start();
    await connected(1);
    server.sockets[0]!.send(command);
    const stale = await server.waitFor(() => replies[0]);
    vi.spyOn(clients[0]!, "send").mockImplementationOnce(() => {
      throw Error("fixture send failed");
    });
    stale(ack);
    await connected(2);
    expect(link.queuedFrames).toBe(0);
    stale(ack);
    server.sockets[1]!.send(command);
    const current = await server.waitFor(() => replies[1]);
    expect(received).toEqual([]);
    current(ack);
    const stopping = link.stop({ drain: true });
    current(ack);
    await stopping;
    expect(received).toEqual([ack, { type: "drain", requestId: expect.any(String) }]);
  });

  it("ignores a late 4403 on a superseded socket and seals a live rejection permanently", async () => {
    const sockets: WebSocket[] = [];
    const revoked = vi.fn();
    let reply: Parameters<DeviceLinkOptions["onCommand"]>[1] | undefined;
    server.automaticWelcome = welcome();
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      onOpenFrames: () => [hello()],
      onCommand: (_cmd, ack) => {
        reply = ack;
      },
      createSocket: (url, headers) => {
        const ws = new WebSocket(url, { headers });
        sockets.push(ws);
        return ws;
      },
      onRevoked: revoked,
      backoffMinMs: 10,
      backoffMaxMs: 20,
    });
    link.start();
    await connected(1);
    server.sockets[0]!.terminate();
    await connected(2);
    sockets[0]!.emit("close", 4403, Buffer.alloc(0));
    expect(link.connected).toBe(true);
    expect(revoked).not.toHaveBeenCalled();
    server.sockets[1]!.send(commandOfSize(256));
    await server.waitFor(() => reply);
    server.sockets[1]!.close(4403);
    await server.waitFor(() => (revoked.mock.calls.length ? true : undefined), 500);
    reply!({ type: "ack", commandId: "c1", ok: true });
    link.send({ type: "projects.sync", projects: [] });
    expect(link.sendBinary(new Uint8Array([1]))).toBe(false);
    link.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(link.connected).toBe(false);
    expect(link.queuedFrames).toBe(0);
    expect(revoked).toHaveBeenCalledOnce();
    expect(sockets.length).toBe(2);
  });

  it("sends no hello or queued data to an old server when a signed challenge is required", async () => {
    const received: string[] = [];
    server.omitChallenge = true;
    server.wss.on("connection", (ws) => {
      ws.on("message", (d) => received.push(JSON.parse(d.toString()).type));
      ws.send(JSON.stringify(welcome()));
    });
    const sign = vi.fn(() => {
      throw new Error("No challenge expected");
    });
    const open = vi.fn(() => [hello()]);
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: async () => ({
        token: "synthetic",
        expiresAtMs: Date.now() + 600_000,
        refreshAtMs: Date.now() + 540_000,
        deviceId: randomUUID(),
        organizationId: randomUUID(),
        sign,
      }),
      onOpenFrames: open,
      onCommand: () => {},
      backoffMinMs: 5000,
    });
    link.send({ type: "projects.sync", projects: [] });
    link.start();
    await server.waitFor(() => server.closeCodes[0], 500);
    expect(received).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(link.connected).toBe(false);
  });
});

describe("Device Link resume", () => {
  async function pending(sessions?: string[], options: Partial<DeviceLinkOptions> = {}) {
    const received: DeviceToServerFrame[] = [];
    server.onPeer((ws) => {
      ws.on("message", (data) => received.push(JSON.parse(String(data))));
    });
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      onOpenFrames: () => [hello([randomUUID()])],
      onResumeSessions: () => sessions,
      onCommand: (cmd) => commands.push(cmd),
      backoffMinMs: 20,
      backoffMaxMs: 20,
      ...options,
    });
    link.send({ type: "projects.sync", projects: [] });
    link.start();
    await server.waitFor(() => received[0]);
    return { received, socket: server.sockets[0]!, client: link };
  }

  function durable(sessionId: string, localSeq: number): DeviceToServerFrame {
    return {
      type: "event",
      sessionId,
      localSeq,
      event: { type: "assistant.message", messageId: "test", text: "Synthetic text ✓" },
    };
  }

  async function flushReplies(socket: WebSocket) {
    const pong = once(socket, "pong");
    socket.ping();
    await pong;
  }

  function checkoutStart(sessionId: string, localSeq: number): DeviceToServerFrame {
    return {
      type: "event",
      sessionId,
      localSeq,
      event: {
        type: "session.started",
        runtime: "claude-code",
        startCommandId: randomUUID(),
        checkout: { kind: "unborn" },
      },
    };
  }
  const ordinaryStart = { type: "session.started", runtime: "claude-code" };

  it.each([true, false])(
    "gates the first checkout report on reconciliation and redacts its replay (next offer %s)",
    async (modern) => {
      const id = randomUUID();
      const seen = vi.fn();
      const { client, received, socket } = await pending([id], {
        onOpenFrames: () => [{ ...hello(), checkout: 1 as const }],
        onServerFrame: seen,
      });
      const owner = welcome();
      const selected = { ...owner, resume: 1, eventReceipts: 1, checkout: 1 };
      socket.send(JSON.stringify(selected));
      expect(await server.waitFor(() => received[1])).toMatchObject({ type: "resume" });
      socket.send(JSON.stringify(owner));
      client.send(checkoutStart(id, 1));
      await flushReplies(socket);
      expect(seen).not.toHaveBeenCalled();
      expect(received).toHaveLength(2);
      socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      await connected(1);
      expect(seen).toHaveBeenCalledExactlyOnceWith(selected);
      expect(await server.waitFor(() => received[3])).toEqual({
        type: "event",
        sessionId: id,
        localSeq: 1,
        event: ordinaryStart,
      });
      const live = checkoutStart(id, 2);
      client.send(live);
      expect(await server.waitFor(() => received[4])).toEqual(live);
      socket.terminate();
      await server.waitFor(() => received[5]);
      const next = server.sockets[1]!;
      next.send(JSON.stringify(modern ? selected : owner));
      expect(await server.waitFor(() => received[6])).toMatchObject({ type: "resume", retained: [id] });
      next.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId: id, localSeq: 1 }] }));
      await connected(2);
      expect(await server.waitFor(() => received[7])).toEqual({
        type: "event",
        sessionId: id,
        localSeq: 2,
        event: ordinaryStart,
      });
      const fresh = checkoutStart(id, 3);
      client.send(fresh);
      expect(await server.waitFor(() => received[8])).toEqual(
        modern ? fresh : { ...fresh, event: ordinaryStart },
      );
    },
  );

  it.each([true, false])(
    "requires matching offers and ignores duplicate welcomes (local offer %s)",
    async (offered) => {
      const seen = vi.fn();
      const { client, received, socket } = await pending([], {
        onOpenFrames: () => (offered ? [{ ...hello(), checkout: 1 as const }] : [hello()]),
        onServerFrame: seen,
      });
      const owner = welcome();
      const selected = { ...owner, checkout: 1 };
      socket.send(JSON.stringify({ ...owner, checkout: 2 }));
      await flushReplies(socket);
      expect(seen).not.toHaveBeenCalled();
      socket.send(JSON.stringify(offered ? owner : selected));
      socket.send(JSON.stringify(selected));
      expect(await server.waitFor(() => received[1])).toMatchObject({ type: "resume" });
      socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      await flushReplies(socket);
      expect(seen).toHaveBeenCalledExactlyOnceWith(owner);
      const frame = checkoutStart(randomUUID(), 1);
      client.send(frame);
      expect(await server.waitFor(() => received[3])).toEqual({ ...frame, event: ordinaryStart });
      const ack = {
        type: "ack" as const,
        ok: false,
        commandId: randomUUID(),
        checkoutConflict: { reason: "checkout_busy" as const, committed: true },
      };
      client.send(ack);
      expect(await server.waitFor(() => received[4])).toEqual({
        type: "ack",
        ok: false,
        commandId: ack.commandId,
        error: "checkout_busy",
      });
    },
  );

  it("rejects a different owner before replay after checkout negotiation", async () => {
    const { client, received, socket } = await pending([], {
      onOpenFrames: () => [{ ...hello(), checkout: 1 as const }],
    });
    socket.send(JSON.stringify({ ...welcome(), checkout: 1 }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    await server.waitFor(() => received[2]);
    socket.terminate();
    await server.waitFor(() => received[3]);
    client.send(checkoutStart(randomUUID(), 1));
    const next = server.sockets[1]!;
    next.send(JSON.stringify({ ...welcome(), deviceId: randomUUID(), checkout: 1 }));
    await server.waitFor(() => server.closeCodes[1] ?? received[4]);
    expect(received.filter((frame) => frame.type === "event")).toHaveLength(0);
    expect(server.closeCodes[1]).toBe(1011);
  });

  it("adds checkout support without adding an observation to a previously queued start", async () => {
    const owner = welcome(false);
    const ready = vi.fn();
    const { socket, client, received } = await pending([], {
      onOpenFrames: () => [{ ...hello(), checkout: 1 as const }],
      onServerFrame: ready,
    });
    socket.send(JSON.stringify(owner));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    await server.waitFor(() => received[2]);
    const initialSession = randomUUID();
    const earlier = checkoutStart(initialSession, 1);
    client.send(earlier);
    expect(await server.waitFor(() => received[3])).toEqual({ ...earlier, event: ordinaryStart });
    socket.send(JSON.stringify({ type: "event.ack", sessionId: initialSession, localSeq: 1 }));
    await server.waitFor(() => client.queuedFrames === 0 || undefined);
    socket.terminate();
    await server.waitFor(() => received[4]);
    const waiting = checkoutStart(randomUUID(), 2);
    client.send(waiting);
    const next = server.sockets[1]!;
    const selected = { ...owner, checkout: 1 };
    next.send(JSON.stringify(selected));
    expect(await server.waitFor(() => received[5])).toMatchObject({ type: "resume" });
    next.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(2);
    expect(await server.waitFor(() => received[6])).toEqual({ ...waiting, event: ordinaryStart });
    expect(ready.mock.calls.map(([ack]) => ack)).toEqual([owner, selected]);
    const current = checkoutStart(randomUUID(), 3);
    client.send(current);
    expect(await server.waitFor(() => received[7])).toEqual(current);
  });
  it("never logs terminal output offline, on downgrade, or after a socket replacement", async () => {
    const id = randomUUID();
    const chunk = {
      type: "event" as const,
      sessionId: id,
      event: {
        type: "command.output" as const,
        commandId: randomUUID(),
        attemptId: randomUUID(),
        origin: "codex" as const,
        stream: "combined" as const,
        offset: 0,
        text: "Transient",
        truncated: false,
      },
    };
    const { client, received, socket } = await pending([id], {
      onOpenFrames: () => [{ ...hello(), terminalOutput: 1 as const, controlTargets: 1 as const }],
    });
    // pending() queues one projects.sync before opening the socket.
    expect(client.queuedFrames).toBe(1);
    client.send(chunk);
    expect(client.queuedFrames).toBe(1);
    socket.send(JSON.stringify({ ...welcome(), terminalOutput: 1, controlTargets: 1 }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    client.send(chunk);
    await flushReplies(socket);
    expect(received.filter((f) => f.type === "event")).toEqual([chunk]);
    expect(client.queuedFrames).toBe(0);
    socket.terminate();
    const next = await server.waitFor(() => server.sockets[1]);
    await server.waitFor(() => received.filter((f) => f.type === "hello")[1]);
    client.send(chunk);
    next.send(JSON.stringify({ ...welcome(), controlTargets: 1 }));
    await server.waitFor(() => received.filter((f) => f.type === "resume")[1]);
    next.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(2);
    client.send(chunk);
    await flushReplies(next);
    expect(client.queuedFrames).toBe(0);
    expect(received.filter((f) => f.type === "event")).toEqual([chunk]);
  });

  it("replays only retained assistant segments on the negotiated socket before a delayed final", async () => {
    const id = randomUUID();
    const attemptId = randomUUID();
    const messageId = "answer";
    const { client, received, socket } = await pending([id], {
      onOpenFrames: () => [{ ...hello(), assistantSegments: 1 as const, controlTargets: 1 as const }],
    });
    const selection = { ...welcome(), assistantSegments: 1, controlTargets: 1 };
    socket.send(JSON.stringify(selection));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    await server.waitFor(() => received[2]);
    const first = {
      type: "event" as const,
      sessionId: id,
      localSeq: 1,
      event: {
        type: "assistant.segment" as const,
        attemptId,
        messageId,
        start: 0,
        end: 2,
        text: "á",
      },
    };
    const last = { ...first, localSeq: 2, event: { ...first.event, start: 2, end: 3, text: "x" } };
    const request = { type: "assistant.resend", sessionId: id, attemptId, messageId, start: 0 };
    client.send(first);
    client.send(last);
    await server.waitFor(() => received[4]);
    socket.send(JSON.stringify({ ...request, attemptId: randomUUID() }));
    await flushReplies(socket);
    expect(received.slice(3)).toEqual([first, last]);
    socket.send(JSON.stringify(request));
    await flushReplies(socket);
    expect(received.slice(3)).toEqual([first, last, first, last]);
    expect(client.queuedFrames).toBe(2);
    socket.terminate();
    const next = await server.waitFor(() => server.sockets[1]);
    await server.waitFor(() => received.filter((f) => f.type === "hello")[1]);
    next.send(JSON.stringify(selection));
    await server.waitFor(() => received.filter((f) => f.type === "resume")[1]);
    next.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId: id, localSeq: 1 }] }));
    await connected(2);
    await server.waitFor(() => (received.at(-1)?.type === "event" ? true : undefined));
    expect(received.at(-1)).toEqual(last);
    expect(client.queuedFrames).toBe(1);
    next.send(JSON.stringify({ type: "event.ack", sessionId: id, localSeq: 2 }));
    await server.waitFor(() => (client.queuedFrames === 0 ? true : undefined));
  });

  it("discards a broken assistant suffix on pressure and keeps the complete answer", async () => {
    const id = randomUUID();
    const attemptId = randomUUID();
    const messageId = "answer";
    const lost = vi.fn();
    const { client, socket, received } = await pending([id], {
      onOpenFrames: () => [{ ...hello(), assistantSegments: 1 as const, controlTargets: 1 as const }],
      maxOfflineFrames: 2,
      onAssistantGap: lost,
    });
    const selected = { ...welcome(), assistantSegments: 1, controlTargets: 1 };
    socket.send(JSON.stringify(selected));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    for (let start = 0; start < 3; start++)
      client.send({
        type: "event",
        sessionId: id,
        localSeq: start + 1,
        event: { type: "assistant.segment", messageId, attemptId, start, end: start + 1, text: "a" },
      });
    expect(lost).toHaveBeenCalledExactlyOnceWith(id, attemptId, messageId);
    expect(client.queuedFrames).toBe(0);
    expect(client.droppedFrames).toBe(3);
    const final = {
      type: "event" as const,
      sessionId: id,
      localSeq: 4,
      event: { type: "assistant.message" as const, attemptId, messageId, text: "aaa" },
    };
    client.send(final);
    const next = await server.waitFor(() => server.sockets[1]);
    await server.waitFor(() => received.filter((f) => f.type === "hello")[1]);
    next.send(JSON.stringify(selected));
    await server.waitFor(() => received.filter((f) => f.type === "resume")[1]);
    next.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId: id, localSeq: 0 }] }));
    await connected(2);
    await server.waitFor(() => (received.at(-1)?.type === "event" ? true : undefined));
    expect(received.at(-1)).toEqual(final);
    expect(client.queuedFrames).toBe(1);
  });

  it("withholds assistant segments on a downgrade, including an unsolicited capability", async () => {
    const id = randomUUID();
    const attemptId = randomUUID();
    const messageId = "answer";
    const ready = vi.fn();
    const { client, received, socket } = await pending([id], { onServerFrame: ready });
    client.send({
      type: "event",
      sessionId: id,
      localSeq: 1,
      event: {
        type: "assistant.segment",
        attemptId,
        messageId,
        start: 0,
        end: 1,
        text: "x",
      },
    });
    const final = {
      type: "event" as const,
      sessionId: id,
      localSeq: 2,
      event: { type: "assistant.message" as const, attemptId, messageId, text: "x" },
    };
    client.send(final);
    socket.send(JSON.stringify({ ...welcome(), assistantSegments: 1, controlTargets: 1 }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    await server.waitFor(() => received[3]);
    await flushReplies(socket);
    expect(ready.mock.calls[0]![0]).not.toHaveProperty("assistantSegments");
    expect(received.slice(3)).toEqual([
      { ...final, event: { type: "assistant.message", messageId, text: "x" } },
    ]);
    expect(client.queuedFrames).toBe(1);
  });

  it("orders an overlapping log and seeds from both server and retained high-water marks", async () => {
    const a = randomUUID(),
      b = randomUUID();
    const seeded = vi.fn();
    const { client, received, socket } = await pending([a, b], { onEventSequences: seeded });
    for (const n of [8, 6, 7, 7]) client.send(durable(a, n));
    client.send(durable(b, 1));
    expect(received[0]).toMatchObject({ replayBoundary: 1 });
    socket.send(JSON.stringify({ ...welcome(), resume: 1, eventReceipts: 1, replayBoundary: 1 }));
    expect(await server.waitFor(() => received[1])).toMatchObject({
      type: "resume",
      retained: [a, b],
      retainedThrough: [
        { sessionId: a, localSeq: 8 },
        { sessionId: b, localSeq: 1 },
      ],
    });
    // Neither a missing list nor duplicate cursors can finish the negotiated exchange.
    socket.send(JSON.stringify({ type: "resume.ack" }));
    socket.send(
      JSON.stringify({
        type: "resume.ack",
        cursors: [
          { sessionId: a, localSeq: 99 },
          { sessionId: a, localSeq: 6 },
        ],
      }),
    );
    await flushReplies(socket);
    expect(client.connected).toBe(false);
    socket.send(
      JSON.stringify({
        type: "resume.ack",
        cursors: [
          { sessionId: b, localSeq: 42 },
          { sessionId: a, localSeq: 6 },
        ],
      }),
    );
    await server.waitFor(() => received[4]);
    expect(seeded).toHaveBeenCalledExactlyOnceWith(
      new Map([
        [a, 8],
        [b, 42],
      ]),
    );
    expect(received.slice(3)).toEqual([durable(a, 7), durable(a, 8)]);
    for (const [sessionId, localSeq] of [
      [b, 7],
      [a, 99],
      [a, 8],
      [a, 8],
    ])
      socket.send(JSON.stringify({ type: "event.ack", sessionId, localSeq }));
    await flushReplies(socket);
    expect(client.queuedFrames).toBe(1);
    socket.send(JSON.stringify({ type: "event.ack", sessionId: a, localSeq: 7 }));
    await flushReplies(socket);
    expect(client.queuedFrames).toBe(0);
  });

  it.each(["bytes", "frames"])(
    "reports a history gap and requests reconciliation at the %s limit",
    async (limit) => {
      const id = randomUUID();
      const warn = vi.fn();
      const { client, received, socket } = await pending([id], {
        ...(limit === "bytes"
          ? { maxOfflineBytes: Buffer.byteLength(JSON.stringify(durable(id, 1))) * 2 }
          : { maxOfflineFrames: 2 }),
        logger: { warn, debug() {}, info() {}, error() {} },
      });
      const offer = { ...welcome(), resume: 1, eventReceipts: 1 };
      socket.send(JSON.stringify(offer));
      await server.waitFor(() => received[1]);
      socket.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId: id, localSeq: 0 }] }));
      await connected(1);
      for (const n of [1, 2, 3]) client.send(durable(id, n));
      expect(client.queuedFrames).toBe(2);
      expect(client.droppedFrames).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/gap/), { dropped: 1 });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("Synthetic text");
      expect(client.connected).toBe(false);
      const next = await server.waitFor(() => server.sockets[1]);
      await server.waitFor(() => received.filter((f) => f.type === "hello")[1]);
      next.send(JSON.stringify(offer));
      await server.waitFor(() => received.filter((f) => f.type === "resume")[1]);
      next.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId: id, localSeq: 1 }] }));
      await server.waitFor(() =>
        received.at(-1)?.type === "event" &&
        received.filter((f) => f.type === "event" && f.localSeq === 3).length
          ? true
          : undefined,
      );
      expect(received.slice(-2)).toEqual([durable(id, 2), durable(id, 3)]);
    },
  );

  it("retries an interrupted send, retaining across stop and restart and ignoring retired callbacks", async () => {
    const id = randomUUID();
    const sockets: WebSocket[] = [];
    const { client, received, socket } = await pending([id], {
      createSocket: (url, headers) => {
        const ws = new WebSocket(url, { headers });
        sockets.push(ws);
        return ws;
      },
    });
    const offer = { ...welcome(), resume: 1, eventReceipts: 1 };
    const ack = { type: "resume.ack", cursors: [{ sessionId: id, localSeq: 0 }] };
    socket.send(JSON.stringify(offer));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify(ack));
    await connected(1);
    let failed: ((err: Error) => void) | undefined;
    const old = sockets[0]!;
    vi.spyOn(old, "send").mockImplementationOnce((_data, callback: unknown) => {
      if (typeof callback === "function") failed = callback as (err: Error) => void;
    });
    client.send(durable(id, 1));
    expect(failed).toBeTypeOf("function");
    failed!(new Error("send interrupted"));
    expect(client.connected).toBe(false);
    await client.stop();
    expect(client.queuedFrames).toBe(1);
    client.start();
    await server.waitFor(() => received.filter((f) => f.type === "hello")[1]);
    const next = server.sockets[1]!;
    next.send(JSON.stringify(offer));
    await server.waitFor(() => received.filter((f) => f.type === "resume")[1]);
    next.send(JSON.stringify(ack));
    expect(await server.waitFor(() => received.find((f) => f.type === "event"))).toEqual(durable(id, 1));
    failed!(new Error("late failure"));
    old.emit("message", JSON.stringify({ type: "event.ack", sessionId: id, localSeq: 1 }), false);
    expect(client.connected).toBe(true);
    expect(client.queuedFrames).toBe(1);
    next.send(JSON.stringify({ type: "event.ack", sessionId: id, localSeq: 1 }));
    await flushReplies(next);
    expect(client.queuedFrames).toBe(0);
  });

  it("prunes a lost receipt at resume, then replays only the outstanding durable event", async () => {
    const sessionId = randomUUID();
    const { received, socket, client } = await pending([sessionId]);
    const offer = { ...welcome(), resume: 1, eventReceipts: 1 };
    expect(received[0]).toMatchObject({ type: "hello", resume: 1, eventReceipts: 1 });
    socket.send(JSON.stringify(offer));
    expect(await server.waitFor(() => received[1])).toEqual({ type: "resume", sessions: [sessionId] });
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId, localSeq: 3 }] }));
    await connected(1);
    for (const localSeq of [4, 5])
      client.send({ type: "event", sessionId, localSeq, event: { type: "session.state", status: "idle" } });
    await server.waitFor(() => received[4]);
    expect(client.queuedFrames).toBe(2);
    socket.terminate();
    await server.waitFor(() => received[5]);
    const current = server.sockets[1]!;
    current.send(JSON.stringify(offer));
    expect(await server.waitFor(() => received[6])).toEqual({
      type: "resume",
      sessions: [sessionId],
      retained: [sessionId],
    });
    current.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId, localSeq: 4 }] }));
    expect(await server.waitFor(() => received[7])).toMatchObject({ type: "event", sessionId, localSeq: 5 });
    expect(client.queuedFrames).toBe(1);
    current.send(JSON.stringify({ type: "event.ack", sessionId, localSeq: 5 }));
    await server.waitFor(() => (client.queuedFrames === 0 ? true : undefined));
    expect(received.slice(7)).toHaveLength(1);
  });

  it("keeps unknown and empty inventories distinct when a retired peer delivers a late command", async () => {
    const clients: WebSocket[] = [];
    let inventory: string[] | undefined;
    const { received, socket } = await pending(undefined, {
      onResumeSessions: () => inventory,
      createSocket: (url, headers) => {
        const peer = new WebSocket(url, { headers });
        clients.push(peer);
        return peer;
      },
    });
    const offer = JSON.stringify({ ...welcome(), resume: 1 });
    socket.send(offer);
    expect(await server.waitFor(() => received[1])).toStrictEqual({ type: "resume" });
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    inventory = [];
    socket.terminate();
    await server.waitFor(() => received.filter((f) => f.type === "hello")[1]);
    const next = server.sockets[1]!;
    next.send(offer);
    expect(await server.waitFor(() => received.filter((f) => f.type === "resume")[1])).toStrictEqual({
      type: "resume",
      sessions: [],
    });
    clients[0]!.emit("message", JSON.stringify({ type: "resume.ack", cursors: [] }), false);
    clients[0]!.emit("message", commandOfSize(300, "old"), false);
    next.send(commandOfSize(300, "early"));
    next.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    next.send(commandOfSize(300, "current"));
    await server.waitFor(() => commands[0]);
    expect(commands.map((c) => c.id)).toEqual(["current"]);
  });

  it("sends only hello, confirms a fresh inventory, then initializes and replays in order", async () => {
    const sessionId = randomUUID();
    const received: DeviceToServerFrame[] = [];
    const delivered: string[] = [];
    server.onPeer((ws) => {
      ws.on("message", (data) => received.push(JSON.parse(String(data))));
    });
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      onOpenFrames: () => [hello([]), { type: "projects.sync", projects: [] }],
      onResumeSessions: () => [sessionId],
      onCommand: (cmd) => commands.push(cmd),
      onServerFrame: (frame) => delivered.push(frame.type),
      onReady: () => delivered.push("ready"),
    });
    link.send({ type: "event", sessionId, localSeq: 1, event: { type: "session.state", status: "idle" } });
    link.start();
    expect(await server.waitFor(() => received[0])).toMatchObject({ type: "hello", resume: 1, sessions: [] });
    expect(link.connected).toBe(false);
    expect(link.queuedFrames).toBe(1);
    const ws = server.sockets[0]!;
    ws.send(JSON.stringify({ ...welcome(), resume: 1 }));
    expect(await server.waitFor(() => received[1])).toEqual({
      type: "resume",
      sessions: [sessionId],
      retained: [sessionId],
    });
    expect(delivered).toEqual([]);
    expect(link.sendBinary(new Uint8Array([1]))).toBe(false);
    expect(link.queuedFrames).toBe(1);
    ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    ws.send(commandOfSize(300));
    await server.waitFor(() => received[3]);
    await server.waitFor(() => commands[0]);
    expect(received.map((frame) => frame.type)).toEqual(["hello", "resume", "projects.sync", "event"]);
    expect(delivered).toEqual(["welcome", "ready"]);
    expect(link.connected).toBe(true);
    expect(link.queuedFrames).toBe(1);
    ws.send(JSON.stringify({ type: "event.ack", sessionId, localSeq: 1 }));
    await server.waitFor(() => link?.queuedFrames === 0 || undefined);
    expect(link.queuedFrames).toBe(0);
  });

  it.each(["resume", "eventReceipts"] as const)(
    "refuses a welcome without %s before exposing queued events",
    async (missing) => {
      const { client, received, socket } = await pending([], { backoffMinMs: 5000 });
      const offer = welcome();
      socket.send(JSON.stringify({ ...offer, [missing]: undefined }));
      expect(await server.waitFor(() => server.closeCodes[0])).toBe(1011);
      expect(received.map((frame) => frame.type)).toEqual(["hello"]);
      expect(client.connected).toBe(false);
      expect(client.signedBearer()).toBeUndefined();
      expect(client.queuedFrames).toBe(1);
      expect(server.fixture.counts.proofs).toBe(1);
    },
  );

  it("does not treat a premature command, invalid welcome or malformed acknowledgement as readiness", async () => {
    const { received, socket, client } = await pending();
    socket.send(commandOfSize(300, "early"));
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    socket.send(JSON.stringify({ ...welcome(), resume: 2 }));
    socket.send(JSON.stringify({ ...welcome(), resume: 1 }));
    expect(await server.waitFor(() => received[1])).toEqual({ type: "resume" });
    socket.send(JSON.stringify(welcome(false)));
    socket.send(JSON.stringify({ type: "resume", sessions: [] }));
    socket.send(JSON.stringify({ type: "resume.ack", extra: 1 }));
    socket.send(Buffer.from(JSON.stringify({ type: "resume.ack", cursors: [] })));
    socket.send(commandOfSize(300, "waiting"));
    const pong = once(socket, "pong");
    socket.ping();
    await pong;
    expect(client.connected).toBe(false);
    expect(client.queuedFrames).toBe(1);
    expect(commands).toEqual([]);
    expect(received.map((f) => f.type)).toEqual(["hello", "resume"]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    socket.send(commandOfSize(300, "ready"));
    await server.waitFor(() => commands[0]);
    await server.waitFor(() => received[2]);
    expect(commands.map((c) => c.id)).toEqual(["ready"]);
    expect(received.map((f) => f.type)).toEqual(["hello", "resume", "projects.sync"]);
  });

  it("parks once behind the last event and resumes only after fresh signed inventory and committed cursors", async () => {
    const id = randomUUID();
    const requestId = randomUUID();
    const disconnected = vi.fn();
    const { received, socket, client } = await pending([id], { onDisconnect: disconnected });
    expect(received[0]).toMatchObject({ type: "hello", park: 1 });
    socket.send(JSON.stringify({ ...welcome(), park: { version: 1, requestId } }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    client.send(durable(id, 1));
    const done = vi.fn();
    const parked = client.suspend().then(done);
    const again = client.suspend();
    expect(client.connected).toBe(false);
    expect(client.signedBearer()).toBeUndefined();
    expect(client.sendBinary(new Uint8Array([1]))).toBe(false);
    client.send(durable(id, 2));
    expect(await server.waitFor(() => received[4])).toEqual({ type: "park", requestId });
    expect(received[3]).toEqual(durable(id, 1));
    socket.send(commandOfSize(300, "after-park"));
    socket.send(JSON.stringify({ type: "park.ack", requestId: randomUUID() }));
    socket.send(JSON.stringify({ type: "park.ack", requestId, extra: true }));
    socket.send(Buffer.from(JSON.stringify({ type: "park.ack", requestId })));
    await flushReplies(socket);
    expect(done).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(client.queuedFrames).toBe(2);
    socket.send(JSON.stringify({ type: "park.ack", requestId }));
    await Promise.all([parked, again]);
    await server.waitFor(() => server.closeCodes[0]);
    expect(received.map((f) => f.type)).toEqual(["hello", "resume", "projects.sync", "event", "park"]);
    client.resume();
    client.resume();
    await server.waitFor(() => received[5]);
    const current = server.sockets[1]!;
    current.send(JSON.stringify(welcome(false)));
    expect(await server.waitFor(() => received[6])).toEqual({
      type: "resume",
      sessions: [id],
      retained: [id],
    });
    current.send(commandOfSize(300, "before-cursors"));
    await flushReplies(current);
    expect(commands).toEqual([]);
    expect(client.connected).toBe(false);
    expect(received).toHaveLength(7);
    current.send(JSON.stringify({ type: "resume.ack", cursors: [{ sessionId: id, localSeq: 1 }] }));
    await connected(2);
    client.resume();
    current.send(commandOfSize(300, "fresh"));
    expect(await server.waitFor(() => received[7])).toEqual(durable(id, 2));
    await flushReplies(current);
    expect(commands.map((c) => c.id)).toEqual(["fresh"]);
    expect(client.queuedFrames).toBe(1);
    expect(server.fixture.counts.proofs).toBe(2);
    expect(server.sockets).toHaveLength(2);
    expect(disconnected).toHaveBeenCalledTimes(1);
    // The new peer did not negotiate park. The old offer must not leak across sockets.
    await client.suspend();
    await server.waitFor(() => server.closeCodes[1]);
    expect(received.filter((frame) => frame.type === "park" || frame.type === "drain")).toHaveLength(1);
  });

  it("retires a pending park immediately on wake and ignores old receipts, closes and callbacks", async () => {
    const clients: WebSocket[] = [];
    const requestId = randomUUID();
    const { received, socket, client } = await pending([], {
      createSocket: (url, headers) => {
        const peer = new WebSocket(url, { headers });
        clients.push(peer);
        return peer;
      },
    });
    socket.send(JSON.stringify({ ...welcome(), park: { version: 1, requestId } }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    const waiting = client.suspend();
    await server.waitFor(() => received[3]);
    server.automaticWelcome = welcome();
    client.resume();
    client.resume();
    await connected(2);
    await waiting;
    clients[0]!.emit("message", JSON.stringify({ type: "park.ack", requestId }), false);
    clients[0]!.emit("message", commandOfSize(300, "stale"), false);
    clients[0]!.emit("close", 4403, Buffer.alloc(0));
    expect(client.connected).toBe(true);
    expect(commands).toEqual([]);
    expect(received.filter((frame) => frame.type === "park")).toHaveLength(1);
    expect(server.fixture.counts.proofs).toBe(2);
  });

  it("honors a real current revocation during park and never replays the suspended log", async () => {
    const revoked = vi.fn();
    const { received, socket, client } = await pending([], { onRevoked: revoked });
    socket.send(JSON.stringify({ ...welcome(), park: { version: 1, requestId: randomUUID() } }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    const parked = client.suspend();
    client.send(durable(randomUUID(), 1));
    await server.waitFor(() => received[3]);
    socket.close(4403);
    await parked;
    client.resume();
    client.start();
    expect(revoked).toHaveBeenCalledOnce();
    expect(client.queuedFrames).toBe(0);
    expect(client.connected).toBe(false);
    expect(server.sockets).toHaveLength(1);
  });

  it("bounds park without a reply, then recovers a missed wake when the shell is gone", async () => {
    const { received, socket, client } = await pending([]);
    socket.send(JSON.stringify({ ...welcome(), park: { version: 1, requestId: randomUUID() } }));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await connected(1);
    const done = vi.fn();
    server.automaticWelcome = welcome();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const parked = client.suspend().then(done);
      await vi.advanceTimersByTimeAsync(DEVICE_PARK_TIMEOUT_MS - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await parked;
      expect(done).toHaveBeenCalledOnce();
      expect(client.connected).toBe(false);
      expect(server.sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(15_000 - DEVICE_PARK_TIMEOUT_MS);
    } finally {
      vi.useRealTimers();
    }
    await connected(2);
    client.resume();
    expect(server.fixture.counts.proofs).toBe(2);
  });

  it("invalidates an apparently live network on a missing suspend or a long clock gap before dispatch", async () => {
    const client = startLink();
    await connected(1);
    client.resume();
    client.resume();
    await connected(2);
    const now = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 180_000);
    try {
      expect(client.signedBearer()).toBeUndefined();
      server.sockets[1]!.send(commandOfSize(300, "stale-clock"));
      await connected(3);
      server.sockets[2]!.send(commandOfSize(300, "fresh"));
      await server.waitFor(() => commands[0]);
      expect(commands.map((c) => c.id)).toEqual(["fresh"]);
      expect(server.fixture.counts.proofs).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });

  it("reauthenticates from the heartbeat alone after an unannounced sleep", async () => {
    server.automaticWelcome = welcome();
    const { client } = await pending([], { heartbeatMs: 100 });
    await connected(1);
    const now = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 180_000);
    try {
      await connected(2);
      expect(client.connected).toBe(true);
      expect(server.fixture.counts.proofs).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("cancels the previous exchange and reconnect timer across a network change", async () => {
    const old = Promise.withResolvers<Awaited<ReturnType<typeof server.fixture.credential>>>();
    const get = vi.fn(server.fixture.credential).mockImplementationOnce(() => old.promise);
    server.automaticWelcome = welcome();
    const client = new DeviceLink({
      url: server.url,
      getSignedCredential: get,
      onOpenFrames: () => [hello()],
      onCommand: () => {},
      backoffMinMs: 10,
      backoffMaxMs: 10,
    });
    link = client;
    client.start();
    await client.suspend();
    client.resume();
    client.resume();
    await connected(1);
    old.resolve(await server.fixture.credential());
    server.sockets[0]!.terminate();
    await server.waitFor(() => !client.connected || undefined);
    await client.suspend();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(get).toHaveBeenCalledTimes(2);
    client.resume();
    await connected(2);
    expect(get).toHaveBeenCalledTimes(3);
    expect(server.fixture.counts.proofs).toBe(2);
  });

  it("keeps park notices out of the ordinary writer and its offline replay queue", async () => {
    const { received, socket, client } = await pending([]);
    client.send({ type: "park", requestId: randomUUID() });
    expect(client.queuedFrames).toBe(1);
    socket.send(JSON.stringify(welcome(false)));
    await server.waitFor(() => received[1]);
    socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
    await server.waitFor(() => received[2]);
    client.send({ type: "park", requestId: randomUUID() });
    client.send({ type: "projects.sync", projects: [] });
    await server.waitFor(() => received[3]);
    expect(received.map((frame) => frame.type)).toEqual([
      "hello",
      "resume",
      "projects.sync",
      "projects.sync",
    ]);
    expect(client.queuedFrames).toBe(0);
  });

  it("abandons a partial exchange on stop without replaying a handshake marker to a new peer", async () => {
    const { received, socket, client } = await pending([]);
    socket.send(JSON.stringify({ ...welcome(), resume: 1 }));
    expect(await server.waitFor(() => received[1])).toEqual({ type: "resume", sessions: [] });
    client.send({ type: "drain", requestId: randomUUID() });
    client.send({ type: "resume", sessions: [] });
    await client.stop({ drain: true });
    expect(client.queuedFrames).toBe(1);
    server.automaticWelcome = welcome(false);
    client.start();
    await connected(2);
    await server.waitFor(() => received[4]);
    expect(received.map((f) => f.type)).toEqual(["hello", "resume", "hello", "resume", "projects.sync"]);
    expect(client.queuedFrames).toBe(0);
  });

  it("refuses an oversized live inventory instead of truncating it or replaying offline work", async () => {
    const { received, socket, client } = await pending(Array.from({ length: 1001 }, () => randomUUID()));
    socket.send(JSON.stringify({ ...welcome(), resume: 1 }));
    expect(await server.waitFor(() => server.closeCodes[0])).toBe(1011);
    expect(received.some((frame) => frame.type !== "hello")).toBe(false);
    expect(client.queuedFrames).toBe(1);
  });

  it(
    "times out without downgrading when the peer withholds resume.ack",
    async () => {
      const { received, socket, client } = await pending([]);
      socket.send(JSON.stringify({ ...welcome(), resume: 1 }));
      await server.waitFor(() => received[1]);
      expect(await server.waitFor(() => server.closeCodes[0], DEVICE_RESUME_TIMEOUT_MS + 2_000)).toBe(4400);
      expect(client.connected).toBe(false);
      expect(client.queuedFrames).toBe(1);
      expect(received.some((frame) => frame.type === "projects.sync")).toBe(false);
    },
    DEVICE_RESUME_TIMEOUT_MS + 5_000,
  );

  it("drains once per negotiated socket with a fresh id, even after a later unnegotiated welcome", async () => {
    const { received, socket, client } = await pending([]);
    const ids = new Set<string>();
    for (const n of [0, 1]) {
      if (n) {
        client.start();
        await server.waitFor(() => received.filter((f) => f.type === "hello").length === 2 || undefined);
      }
      const ws = n ? server.sockets[1]! : socket;
      const offset = received.length;
      ws.send(JSON.stringify({ ...welcome(), resume: 1 }));
      expect(await server.waitFor(() => received[offset])).toMatchObject({ type: "resume" });
      ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      ws.send(JSON.stringify(welcome(false)));
      ws.send(commandOfSize(300, `after-${n}`));
      await server.waitFor(() => commands[n]);
      client.send({
        type: "event",
        sessionId: randomUUID(),
        event: { type: "session.state", status: "completed" },
      });
      const stopping = client.stop({ drain: true });
      const first = offset + (n ? 1 : 2);
      const marker = await server.waitFor(() => received[first + 1]);
      expect(received[first]).toMatchObject({ type: "event", event: { status: "completed" } });
      if (marker.type !== "drain") throw new Error("Expected a drain marker");
      ids.add(marker.requestId);
      ws.send(JSON.stringify({ type: "drain.ack", requestId: marker.requestId }));
      await stopping;
      expect(client.queuedFrames).toBe(0);
    }
    expect(ids.size).toBe(2);
    expect(received.filter((frame) => frame.type === "drain")).toHaveLength(2);
  });
});

describe("ordered shutdown of the Device Link", () => {
  async function ready(support: boolean) {
    const l = startLink(undefined, support);
    await connected(1);
    const socket = server.sockets[0]!;
    // This real command is a receipt that the earlier welcome was processed.
    socket.send(commandOfSize(300));
    await server.waitFor(() => commands[0]);
    return { socket, l };
  }

  it("places the drain after the last session event and ignores mismatched or malformed replies", async () => {
    const { socket, l } = await ready(true);
    const received: unknown[] = [];
    socket.on("message", (data) => received.push(JSON.parse(data.toString())));
    const sessionId = randomUUID();
    l.send({
      type: "event",
      sessionId,
      localSeq: 4,
      event: { type: "session.state", status: "completed" },
    });
    await server.waitFor(() => received[0]);
    expect(l.queuedFrames).toBe(1);
    socket.send(JSON.stringify({ type: "event.ack", sessionId, localSeq: 4 }));
    await server.waitFor(() => l.queuedFrames === 0 || undefined);
    const stopping = l.stop({ drain: true });
    const request = await server.waitFor(() => received[1] ?? (server.closeCodes.length ? false : undefined));
    expect(received[0]).toMatchObject({ type: "event", localSeq: 4 });
    expect(request).toMatchObject({ type: "drain", requestId: expect.any(String) });
    const { requestId } = request as { requestId: string };
    socket.send(JSON.stringify({ type: "drain.ack", requestId: randomUUID() }));
    socket.send(JSON.stringify({ type: "drain.ack", requestId, extra: true }));
    socket.send(commandOfSize(300, "late"));
    // A ping after all three frames must still get an answer on this same socket.
    let receivedPong = false;
    socket.once("pong", () => {
      receivedPong = true;
    });
    socket.ping();
    await server.waitFor(() => receivedPong || server.closeCodes.length || undefined);
    expect(receivedPong).toBe(true);
    expect(server.closeCodes).toEqual([]);
    expect(commands).toHaveLength(1);
    socket.send(JSON.stringify({ type: "drain.ack", requestId }));
    await stopping;
    expect(await server.waitFor(() => server.closeCodes[0])).toBe(1000);
    expect(l.queuedFrames).toBe(0);
  });

  it("closes after the bounded drain if the live peer never acknowledges", async () => {
    const { socket, l } = await ready(true);
    const requests: unknown[] = [];
    socket.on("message", (data) => requests.push(JSON.parse(data.toString())));
    const stopping = l.stop({ drain: true });
    expect(await server.waitFor(() => requests[0])).toMatchObject({ type: "drain" });
    expect(server.closeCodes).toEqual([]);
    await stopping;
    expect(await server.waitFor(() => server.closeCodes[0])).toBe(1000);
    expect(requests).toHaveLength(1);
    expect(l.queuedFrames).toBe(0);
  }, 10_000);

  it.each([
    [false, true],
    [true, false],
  ])(
    "preserves immediate shutdown for a peer without drain or a handover (%s, %s)",
    async (support, drain) => {
      const { socket, l } = await ready(support);
      let received = 0;
      socket.on("message", () => {
        received++;
      });
      await l.stop({ drain });
      expect(await server.waitFor(() => server.closeCodes[0])).toBe(1000);
      expect(received).toBe(0);
    },
  );

  it("never replays the shutdown request on a new connection after the transport closes", async () => {
    const { socket, l } = await ready(true);
    let received = 0;
    socket.on("message", () => {
      received++;
      socket.terminate();
    });
    await l.stop({ drain: true });
    expect(received).toBe(1);
    expect(l.queuedFrames).toBe(0);
    server.automaticWelcome = welcome(false);
    l.start();
    await connected(2);
    const second = server.sockets[1]!;
    const frames: unknown[] = [];
    second.on("message", (data) => frames.push(JSON.parse(data.toString())));
    second.send(commandOfSize(300, "next"));
    await server.waitFor(() => commands[1]);
    await l.stop({ drain: true });
    expect(frames).toHaveLength(0);
  });
});

describe("DeviceLink frame limit (P-01)", () => {
  it("a server message above the configured limit closes the socket with 1009 and the link reconnects", async () => {
    startLink(4096);
    await connected(1);
    server.sockets[0]?.send(commandOfSize(4097));
    await server.waitFor(() => (server.closeCodes.length > 0 ? true : undefined));
    expect(server.closeCodes[0]).toBe(1009);
    await connected(2);
    expect(commands).toEqual([]);
  });

  it("a message at the configured limit reaches onCommand", async () => {
    startLink(4096);
    await connected(1);
    const frame = commandOfSize(4096);
    expect(Buffer.byteLength(frame)).toBe(4096);
    server.sockets[0]?.send(frame);
    await server.waitFor(() => (commands.length > 0 ? true : undefined));
    expect(commands[0]).toMatchObject({ id: "c1", kind: "prompt", sessionId: "s1" });
    expect(server.closeCodes).toEqual([]);
  });

  it("with no override the limit is DEVICE_LINK_MAX_COMMAND_FRAME_BYTES (32 MiB): one byte more closes with 1009", async () => {
    startLink();
    await connected(1);
    server.sockets[0]?.send(commandOfSize(DEVICE_LINK_MAX_COMMAND_FRAME_BYTES, "at-limit"));
    await server.waitFor(() => (commands.length > 0 ? true : undefined));
    expect(commands[0]?.id).toBe("at-limit");
    server.sockets[0]?.send(commandOfSize(DEVICE_LINK_MAX_COMMAND_FRAME_BYTES + 1, "over"));
    await server.waitFor(() => (server.closeCodes.length > 0 ? true : undefined));
    expect(server.closeCodes[0]).toBe(1009);
    expect(commands.map((c) => c.id)).toEqual(["at-limit"]);
    await connected(2);
  });
});

describe("DeviceLink server frames (07.11, PD-03)", () => {
  it("a runtime.config frame reaches onServerFrame parsed; a malformed one is ignored with a debug log; commands are unchanged", async () => {
    server.automaticWelcome = welcome(false);
    const frames: ServerToDeviceFrame[] = [];
    const debug: string[] = [];
    const logger: Logger = {
      debug: (msg) => debug.push(msg),
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      onOpenFrames: () => [hello()],
      onCommand: (c) => commands.push(c),
      onServerFrame: (f) => frames.push(f),
      logger,
      backoffMinMs: 10,
      backoffMaxMs: 20,
      heartbeatMs: 60_000,
    });
    link.start();
    await connected(1);
    const ws = server.sockets[0];
    ws?.send(JSON.stringify({ type: "runtime.config", policy: "off", manifest: { nope: true } }));
    ws?.send(
      JSON.stringify({
        type: "runtime.config",
        policy: "automatic",
        manifest: RUNTIME_COMPATIBILITY_MANIFEST,
      }),
    );
    ws?.send(commandOfSize(400, "after"));
    await server.waitFor(() => (commands.length > 0 && frames.length > 0 ? true : undefined));
    expect(frames).toEqual([
      server.automaticWelcome,
      { type: "runtime.config", policy: "automatic", manifest: RUNTIME_COMPATIBILITY_MANIFEST },
    ]);
    expect(commands.map((c) => c.id)).toEqual(["after"]);
    expect(debug).toContain("ignoring server frame");
  });
});

describe("DeviceLink offline log (07.11 review ME-05)", () => {
  it("a full offline log evicts other frames first, never a runtime.update.run (its audit record)", async () => {
    server.automaticWelcome = welcome(false);
    const received: Array<{ type: string }> = [];
    server.onPeer((ws) => {
      ws.on("message", (data) => received.push(JSON.parse(String(data)) as { type: string }));
    });
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: server.fixture.credential,
      onOpenFrames: () => [hello()],
      onCommand: (c) => commands.push(c),
      backoffMinMs: 10,
      backoffMaxMs: 20,
      heartbeatMs: 60_000,
      maxOfflineFrames: 3,
    });
    const run = {
      type: "runtime.update.run",
      runId: "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f",
      runtime: "claude-code",
      trigger: "automatic",
      phase: "started",
      fromVersion: "2.1.290",
      toVersion: null,
      candidate: "2.1.300",
      method: "native",
      at: "2026-10-28T12:00:00.000Z",
    } as never;
    link.send(run);
    for (let i = 0; i < 5; i++) link.send({ type: "projects.sync", projects: [] } as never);
    expect(link.queuedFrames).toBe(3);
    link.start();
    await server.waitFor(() => (received.length >= 5 ? true : undefined));
    expect(received.map((f) => f.type)).toEqual([
      "hello",
      "resume",
      "runtime.update.run",
      "projects.sync",
      "projects.sync",
    ]);
  });
});

describe("DeviceLink binary frames (07.13 D-15, PD-12)", () => {
  it("sends bytes only while connected and within the device frame limit; nothing is kept offline", async () => {
    const binary: Buffer[] = [];
    server.wss.on("connection", (ws) => {
      ws.on("message", (data, isBinary) => {
        if (isBinary) binary.push(data as Buffer);
      });
    });
    const l = startLink();
    // Not open yet: refused, and not queued for later.
    expect(l.sendBinary(new Uint8Array([1, 2, 3]))).toBe(false);
    expect(l.queuedFrames).toBe(0);
    await server.waitFor(() => (l.connected ? true : undefined));
    expect(l.sendBinary(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(l.sendBinary(new Uint8Array(DEVICE_LINK_MAX_DEVICE_FRAME_BYTES))).toBe(true);
    expect(l.sendBinary(new Uint8Array(DEVICE_LINK_MAX_DEVICE_FRAME_BYTES + 1))).toBe(false);
    await server.waitFor(() => (binary.length >= 2 ? true : undefined));
    expect(binary.map((b) => b.length)).toEqual([3, DEVICE_LINK_MAX_DEVICE_FRAME_BYTES]);
    expect([...(binary[0] ?? [])]).toEqual([1, 2, 3]);
    await l.stop();
    expect(l.sendBinary(new Uint8Array([4]))).toBe(false);
    expect(l.queuedFrames).toBe(0);
  });
});

describe("legacy transition mode (unbound device JWT)", () => {
  const legacyCredential = (deviceId?: string, organizationId?: string) => async () => ({
    legacy: true as const,
    token: "legacy-jwt-fixture",
    expiresAtMs: Date.now() + 600_000,
    refreshAtMs: Date.now() + 540_000,
    ...(deviceId ? { deviceId } : {}),
    ...(organizationId ? { organizationId } : {}),
  });

  function legacyServer(challenge = false) {
    server.omitChallenge = true;
    const seen: Array<{ auth?: string; first?: Record<string, unknown> }> = [];
    server.wss.on("connection", (ws, req) => {
      const entry: (typeof seen)[number] = { auth: req.headers.authorization };
      seen.push(entry);
      if (challenge) ws.send(JSON.stringify({ type: "socket.challenge", challenge: {} }));
      ws.on("message", (msg) => {
        const frame = JSON.parse(String(msg));
        entry.first ??= frame;
        if (frame.type === "hello") ws.send(JSON.stringify(welcome()));
        if (frame.type === "resume") ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      });
    });
    return seen;
  }

  it("sends hello first without a socket proof and serves its bearer for HTTP", async () => {
    const seen = legacyServer();
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: legacyCredential(server.fixture.binding.deviceId),
      onOpenFrames: () => [hello()],
      onCommand: () => {},
      backoffMinMs: 10,
      backoffMaxMs: 20,
      heartbeatMs: 60_000,
    });
    link.start();
    await server.waitFor(() => (link?.connected ? true : undefined));
    expect(seen[0]?.auth).toBe("Bearer legacy-jwt-fixture");
    expect(seen[0]?.first?.type).toBe("hello");
    expect(link.signedBearer()).toBe("legacy-jwt-fixture");
    expect(link.signedConnection()).toBe(false);
  });

  it("refuses a welcome for another device it knows", async () => {
    legacyServer();
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: legacyCredential(randomUUID()),
      onOpenFrames: () => [hello()],
      onCommand: () => {},
      backoffMinMs: 10,
      backoffMaxMs: 20,
      heartbeatMs: 60_000,
    });
    link.start();
    await server.waitFor(() => (server.closeCodes.length ? true : undefined));
    expect(link.connected).toBe(false);
  });

  it("closes a legacy socket that receives a socket challenge", async () => {
    legacyServer(true);
    link = new DeviceLink({
      url: server.url,
      getSignedCredential: legacyCredential(),
      onOpenFrames: () => [hello()],
      onCommand: () => {},
      backoffMinMs: 10,
      backoffMaxMs: 20,
      heartbeatMs: 60_000,
    });
    link.start();
    await server.waitFor(() => (server.closeCodes.includes(4426) ? true : undefined));
    expect(link.connected).toBe(false);
  });
});
