import { randomUUID } from "node:crypto";
import {
  decodeWorkTerminalOutput,
  INSTALLED_WORKSPACE_ORIGIN,
  type TerminalOp,
  WORK_TERMINAL_CLOSE,
  WORK_TERMINAL_FRAME_MAX_BYTES,
  WORK_TERMINAL_LIMITS,
  WorkTerminalClientFrame,
  type WorkTerminalOutput,
  type WorkTerminalServerFrame,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import { markDecided } from "../../authz";
import type { App, AuthContext, Core } from "../../core";
import { currentDeviceRelay, DeviceRelay, deviceRelay, type VerifiedDeviceSocket } from "../device";
import type { PermissionService } from "../organization";
import { authenticateUpgrade } from "../realtime";
import { endsBecause, ownDevices, terminalRefusal } from "./access";
import { ownTerminal, reaches, TERMINAL_CHANGED_CHANNEL } from "./store";

/**
 * The owner's window on one terminal (ADR-0203): `GET /api/v1/live/work-terminal/:id`, opened like the live view (allowed
 * Origin and the `ocw.auth.<jwt>` subprotocol). Each socket is one connection with its own id: the device sends it the
 * screen, then the output, and stops at `windowBytes` unacknowledged, so nothing piles up here. The frames go through as
 * they came. The device may be on another API instance: then they cross Redis, each naming the link it came from.
 *
 * Whether the person may still have it is decided when the socket opens, on every access change and every
 * `attachEveryMs`. Nothing typed or shown is kept, logged or measured here.
 */

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const outputChannel = (attachmentId: string) => `ocw:wt:out:${attachmentId}`;
/** How long a verdict on a remote link is trusted. A replaced or revoked link sends nothing new to vouch for. */
const RELAY_TRUST_MS = 2_000;
const errorName = (err: unknown) => (err as Error | undefined)?.name ?? "Error";

interface Viewer {
  id: string;
  auth: AuthContext;
  installed: boolean;
  terminalId: string;
  socket: WebSocket;
  deviceId: string | null;
  size: { cols: number; rows: number } | null;
  /** The next output frame's number; null = only a reset will do. */
  seq: number | null;
  /** What the person typed in the current second, in bytes. */
  typed: { at: number; bytes: number };
  lastState: string;
  checking: boolean;
  again: boolean;
  closed: boolean;
  stop: Promise<(() => Promise<void>) | null>;
  chain: Promise<void>;
}

export interface TerminalLiveHub {
  onOutput(device: VerifiedDeviceSocket, bytes: Buffer): void;
  stats(): { viewers: number };
  /** Decides every open socket again now (tests; the timer and the invalidations call it). */
  check(): Promise<void>;
  close(): Promise<void>;
}

export function registerTerminalLive(
  app: App,
  deps: {
    core: Core;
    perms: PermissionService;
    allowedOrigins: Set<string>;
    send(deviceId: string, op: TerminalOp): Promise<void>;
    attachEveryMs?: number;
  },
): TerminalLiveHub {
  const { core, perms, send } = deps;
  const viewers = new Map<string, Viewer>();
  const trusted = new Map<string, { ok: boolean; at: number }>();

  function drop(v: Viewer, code: number, reason: string): void {
    if (v.closed) return;
    v.closed = true;
    v.socket.close(code, reason);
  }

  /** Decides the socket again, tells it the terminal's state, and keeps the device's side of it alive. */
  async function check(v: Viewer): Promise<void> {
    if (v.closed) return;
    if (v.checking) {
      v.again = true;
      return;
    }
    v.checking = true;
    try {
      const { auth } = v;
      const [session, member] = await Promise.all([
        core.identity.isSessionActive(auth.sessionId, v.installed ? auth : undefined),
        core.identity.isMemberActive(auth.organizationId, auth.userId),
      ]);
      if (!session || !member) return drop(v, WORK_TERMINAL_CLOSE.sessionExpired, "session expired");
      const found = await core.db.withTenant(
        { organizationId: auth.organizationId, userId: auth.userId },
        async (tx) => {
          const row = await ownTerminal(tx, auth.userId, v.terminalId);
          const [device] = row ? await ownDevices(tx, auth.userId, row.deviceId) : [];
          return row && device
            ? { row, device, refusal: await terminalRefusal(tx, perms, auth.userId, device) }
            : null;
        },
      );
      if (v.closed) return;
      if (!found) return drop(v, WORK_TERMINAL_CLOSE.done, "ended");
      if (endsBecause(found.refusal)) return drop(v, WORK_TERMINAL_CLOSE.noPermission, "no access");
      v.deviceId = found.device.id;
      const frame: WorkTerminalServerFrame = {
        type: "state",
        state: found.row.state,
        exitCode: found.row.exitCode,
        busy: found.row.busy,
        online: found.device.status === "online",
      };
      const text = JSON.stringify(frame);
      if (text !== v.lastState && v.socket.readyState === v.socket.OPEN) {
        v.lastState = text;
        v.socket.send(text);
      }
      await attach(v);
    } catch (err) {
      // A failed read is not a grant: a new socket gets nothing, an old one is asked again on the next tick.
      core.log.warn({ terminalId: v.terminalId, error: errorName(err) }, "terminal access check failed");
      if (!v.deviceId) drop(v, 1011, "unavailable");
    } finally {
      v.checking = false;
      if (v.again && !v.closed) {
        v.again = false;
        void check(v);
      }
    }
  }

  const attach = async (v: Viewer) => {
    if (v.closed || !v.deviceId || !v.size) return;
    await send(v.deviceId, { op: "attach", terminalId: v.terminalId, attachmentId: v.id, ...v.size });
  };

  function deliver(v: Viewer, deviceId: string, frame: WorkTerminalOutput, bytes: Uint8Array): void {
    if (v.closed || v.deviceId !== deviceId || v.terminalId !== frame.terminalId) return;
    if (frame.kind === "reset") v.seq = 0;
    if (v.seq === null || frame.seq !== v.seq) {
      if (v.seq === null) return;
      // Something was lost on the way: start again from the screen the computer has now.
      v.seq = null;
      void send(deviceId, { op: "detach", terminalId: v.terminalId, attachmentId: v.id })
        .then(() => attach(v))
        .catch(() => {});
      return;
    }
    v.seq++;
    if (v.socket.readyState === v.socket.OPEN) v.socket.send(bytes, { binary: true });
  }

  async function fromPeer(v: Viewer, raw: string): Promise<void> {
    if (v.closed || raw.length > 2 * WORK_TERMINAL_FRAME_MAX_BYTES) return;
    let ref: DeviceRelay;
    let bytes: Buffer;
    try {
      const msg = JSON.parse(raw) as { r?: unknown; b?: unknown };
      ref = DeviceRelay.parse(msg.r);
      if (typeof msg.b !== "string") return;
      bytes = Buffer.from(msg.b, "base64");
    } catch {
      return;
    }
    const frame = decodeWorkTerminalOutput(bytes);
    if (!frame || frame.attachmentId !== v.id || ref.d !== v.deviceId) return;
    const key = `${v.terminalId}:${ref.h}`;
    let seen = trusted.get(key);
    if (!seen || Date.now() - seen.at > RELAY_TRUST_MS) {
      const ok = await core.db.withTenant({ organizationId: v.auth.organizationId, userId: null }, (tx) =>
        currentDeviceRelay(tx, perms, v.terminalId, ref),
      );
      seen = { ok, at: Date.now() };
      if (trusted.size > 500) trusted.clear();
      trusted.set(key, seen);
    }
    if (seen.ok) deliver(v, ref.d, frame, bytes);
  }

  function onMessage(v: Viewer, raw: RawData, isBinary: boolean): void {
    if (isBinary || v.closed || !v.deviceId) return;
    let frame: WorkTerminalClientFrame;
    try {
      const parsed = WorkTerminalClientFrame.safeParse(JSON.parse(String(raw)));
      if (!parsed.success) return;
      frame = parsed.data;
    } catch {
      return;
    }
    const to = { terminalId: v.terminalId, attachmentId: v.id };
    let op: TerminalOp;
    if (frame.type === "resize") {
      const first = !v.size;
      v.size = { cols: frame.cols, rows: frame.rows };
      op = first ? { op: "attach", ...to, ...v.size } : { op: "resize", ...to, ...v.size };
    } else if (frame.type === "input") {
      const now = Date.now();
      if (now - v.typed.at >= 1_000) v.typed = { at: now, bytes: 0 };
      v.typed.bytes += Buffer.byteLength(frame.data);
      if (v.typed.bytes > 2 * WORK_TERMINAL_LIMITS.inputBytesPerSecond) {
        drop(v, 1011, "too fast");
        return;
      }
      op = { op: "input", ...to, data: frame.data };
    } else if (frame.type === "ack") op = { op: "ack", ...to, bytes: frame.bytes };
    else op = { op: "clear", terminalId: v.terminalId };
    void send(v.deviceId, op).catch(() => {});
  }

  const every = (match: (v: Viewer) => boolean = () => true) =>
    Promise.all([...viewers.values()].filter(match).map(check)).then(() => {});
  const timer = setInterval(() => {
    // Said again even when nothing changed: a window that hears nothing knows its connection is dead.
    for (const v of viewers.values()) v.lastState = "";
    void every();
  }, deps.attachEveryMs ?? WORK_TERMINAL_LIMITS.attachEveryMs);
  timer.unref();

  let shared: Promise<Array<() => Promise<void>>> | null = null;
  const ensureShared = () => {
    shared ??= Promise.all([
      core.realtime.onRevocation((ev) => {
        for (const v of viewers.values())
          if (ev.sessionIds?.includes(v.auth.sessionId) || (ev.userId && ev.userId === v.auth.userId))
            drop(v, WORK_TERMINAL_CLOSE.sessionExpired, "session revoked");
      }),
      core.realtime.onSubscriptionInvalidation((ev) => {
        void every((v) =>
          reaches(ev, {
            organizationId: v.auth.organizationId,
            userId: v.auth.userId,
            deviceId: v.deviceId,
          }),
        );
      }),
      // A terminal changed, or its computer came back (`t` absent): read again, attach again.
      core.bus.subscribe(TERMINAL_CHANGED_CHANNEL, (raw) => {
        try {
          const m = JSON.parse(raw) as { u?: unknown; t?: unknown };
          void every((v) => v.auth.userId === m.u && (!Array.isArray(m.t) || m.t.includes(v.terminalId)));
        } catch {
          // Not ours.
        }
      }),
    ]);
    shared.catch(() => {
      shared = null;
    });
    return shared;
  };

  app.get<{ Params: { id: string } }>(
    "/live/work-terminal/:id",
    {
      websocket: true,
      config: { authz: "user" },
      logLevel: "warn",
      schema: { hide: true },
      onRequest: async (req, reply) => {
        const verdict = await authenticateUpgrade(req, {
          identity: core.identity,
          allowedOrigins: deps.allowedOrigins,
        });
        if ("refused" in verdict)
          return reply.code(verdict.refused.status).send({ error: verdict.refused.error });
        const id = (req.params as { id?: string }).id ?? "";
        const { auth } = verdict;
        // Decided before the upgrade: nobody but the owner learns that the id means anything.
        const mine =
          UUID.test(id) &&
          (await core.db.withTenant(
            { organizationId: auth.organizationId, userId: auth.userId },
            async (tx) => !!(await ownTerminal(tx, auth.userId, id)),
          ));
        if (!mine) return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
        await ensureShared();
        req.auth = auth;
      },
    },
    (socket: WebSocket, req: FastifyRequest<{ Params: { id: string } }>) => {
      markDecided(req);
      const terminalId = req.params.id.toLowerCase();
      const v: Viewer = {
        id: randomUUID(),
        auth: req.auth as AuthContext,
        installed: req.headers.origin === INSTALLED_WORKSPACE_ORIGIN,
        terminalId,
        socket,
        deviceId: null,
        size: null,
        seq: null,
        typed: { at: 0, bytes: 0 },
        lastState: "",
        checking: false,
        again: false,
        closed: false,
        stop: Promise.resolve(null),
        chain: Promise.resolve(),
      };
      // The newest window always works: the oldest gives its place up for good (it may ask for it back).
      const open = [...viewers.values()].filter((o) => o.terminalId === terminalId && !o.closed);
      if (open.length >= WORK_TERMINAL_LIMITS.viewers) drop(open[0]!, WORK_TERMINAL_CLOSE.done, "replaced");
      viewers.set(v.id, v);
      v.stop = core.bus
        .subscribe(outputChannel(v.id), (raw) => {
          v.chain = v.chain.then(() => fromPeer(v, raw)).catch(() => {});
        })
        .catch(() => null);
      // Frames that arrive while the first decision is made wait for it, in order.
      const ready = v.stop.then(() => check(v));
      let queue: Promise<void> = ready;
      let pending = 0;
      socket.on("message", (raw, isBinary) => {
        if (++pending > 256) return drop(v, 1011, "too fast");
        queue = queue.then(() => onMessage(v, raw, isBinary)).finally(() => pending--);
      });
      socket.on("close", () => {
        v.closed = true;
        viewers.delete(v.id);
        void v.stop.then((stop) => stop?.()).catch(() => {});
        if (v.deviceId && v.size)
          void send(v.deviceId, { op: "detach", terminalId, attachmentId: v.id }).catch(() => {});
      });
      socket.on("error", () => socket.terminate());
    },
  );

  return {
    onOutput(device, bytes) {
      const frame = decodeWorkTerminalOutput(bytes);
      if (!frame) return;
      const local = viewers.get(frame.attachmentId);
      if (local) {
        if (local.auth.userId === device.ownerUserId && local.auth.organizationId === device.organizationId)
          deliver(local, device.deviceId, frame, bytes);
        return;
      }
      const r = deviceRelay(device, frame.terminalId);
      if (r)
        void core.bus
          .publish(outputChannel(frame.attachmentId), JSON.stringify({ r, b: bytes.toString("base64") }))
          .catch(() => {});
    },
    stats: () => ({ viewers: viewers.size }),
    check: every,
    async close() {
      clearInterval(timer);
      for (const v of viewers.values()) drop(v, 1012, "restarting");
      for (const stop of (await shared?.catch(() => [])) ?? []) await stop().catch(() => {});
    },
  };
}
