import {
  AGENT_CHANNEL_BASE_PATH,
  AgentChannelClientFrame,
  type AgentChannelServerFrame,
  cellTopic,
  type DurableFrame,
  type PrivateTurns,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { markDecided } from "../../authz";
import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";
import type { CellAuth, CellPrincipal } from "./auth";
import type { ExternalConnections } from "./external";
import type { CellPresence } from "./presence";
import {
  bindPrivateConnection,
  maySendPrivateFrame,
  type PrivateBinding,
  privateFrame,
} from "./private-capabilities";

const HEARTBEAT_MS = 20_000;

/** Every durable cell event carries its own seq inside `data` too (the plugin's resume cursor). */
function withSeq(frame: DurableFrame): DurableFrame {
  const data = typeof frame.data === "object" && frame.data !== null ? frame.data : {};
  return { ...frame, data: { ...data, seq: frame.seq } };
}

/**
 * `GET /agent-channel/v1/ws` — one outbound WebSocket per OpenClaw cell (A2.1). Bearer cell token checked
 * BEFORE the upgrade; requests carrying a browser `Origin` are refused (no cross-site use). Frames reuse the
 * browser envelope: `sub{topic:'cell:<cellId>', afterSeq?}` → replay from PostgreSQL then live, exactly once
 * per seq; `ping` → `pong`. `sub` WITHOUT afterSeq starts live (no replay). The authenticated cell is then
 * decided as a principal (`cell.sync`) before the upgrade.
 */
export function registerCellGateway(
  app: App,
  core: Core,
  auth: CellAuth,
  presence: CellPresence,
  perms: PermissionService,
  external: ExternalConnections,
) {
  app.get(
    `${AGENT_CHANNEL_BASE_PATH}/ws`,
    {
      websocket: true,
      config: { authz: "cell" },
      schema: { hide: true },
      onRequest: async (req, reply) => {
        if (req.headers.origin) {
          return reply
            .code(403)
            .send({ error: { code: "forbidden_origin", message: "Browsers cannot open the cell channel" } });
        }
        try {
          const cell = await auth.authenticate(req.headers.authorization);
          if (!cell) {
            await auth.auditFailure(req);
            return reply
              .code(401)
              .send({ error: { code: "invalid_cell_token", message: "A valid cell token is required" } });
          }
          req.cell = cell;
          const decision = await core.db.withTenant(
            { organizationId: cell.organizationId, userId: null },
            (tx) => perms.decide(tx, { kind: "cell", cellId: cell.cellId }, "cell.sync"),
          );
          markDecided(req);
          if (!decision.allowed) {
            return reply.code(403).send({
              error: { code: "forbidden", message: "This cell may not sync", details: decision.denial },
            });
          }
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode ?? 500;
          return reply.code(status).send({ error: { code: "unavailable", message: (err as Error).message } });
        }
      },
    },
    (socket: WebSocket, req: FastifyRequest) => {
      const cell = req.cell as CellPrincipal;
      const topic = cellTopic(cell.cellId);
      const ctx = { organizationId: cell.organizationId, userId: null };
      let phase: "idle" | "replaying" | "live" = "idle";
      let buffer: DurableFrame[] = [];
      let lastSent = 0;
      let generation = 0;
      let stopListening: (() => Promise<void>) | null = null;
      let alive = true;
      let binding: PrivateBinding | null = null;
      let offered = false;
      let privateAfter = Number.MAX_SAFE_INTEGER;
      let outbound = Promise.resolve();
      let subscriptions = Promise.resolve();
      let detach: (() => void) | undefined;

      const send = (frame: AgentChannelServerFrame) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
      };
      const conn = presence.connect(cell.organizationId).catch((err: unknown) => {
        req.log.warn({ err }, "cell presence connect failed");
        return null;
      });

      // One ordered exit for history, events buffered during replay and live
      // events. Never serialize an assignment into another socket's buffer.
      const enqueue = (gen: number, event: DurableFrame) => {
        outbound = outbound
          .then(async () => {
            if (gen !== generation || socket.readyState !== socket.OPEN) return;
            const frame = withSeq(event);
            if (privateFrame(frame)) {
              const active = binding;
              if (
                !active ||
                frame.seq <= privateAfter ||
                !(await maySendPrivateFrame({ core, perms }, cell, active, frame)) ||
                !(await active.current()) ||
                active !== binding ||
                gen !== generation
              )
                return;
            }
            send(frame);
          })
          .catch(() => {
            req.log.warn("Cell delivery withheld");
          });
      };
      const release = () => {
        const old = binding;
        binding = null;
        void old?.release().catch(() => {});
      };
      // Same as the browser gateway: frames lost while Redis was away come back by the plugin's own cursor.
      const stopGaps = core.realtime.onGap(() => socket.close(1012, "resume"));
      const heartbeat = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
        void conn.then((c) => c?.touch()).catch(() => {});
      }, HEARTBEAT_MS);
      socket.on("pong", () => {
        alive = true;
        void binding?.touch().catch(() => {});
      });

      const subscribe = async (afterSeq: number | undefined, offer?: PrivateTurns) => {
        if (socket.readyState !== socket.OPEN) return;
        const gen = ++generation;
        await stopListening?.();
        phase = "replaying";
        buffer = [];
        stopListening = await core.realtime.listen(topic, (frame) => {
          if (gen !== generation || frame.op !== "ev") return;
          if (phase === "replaying") buffer.push(frame);
          else if (frame.seq > lastSent) {
            lastSent = frame.seq;
            enqueue(gen, frame);
          }
        });
        if (gen !== generation) return;

        if (!offer || offer.connectionId !== binding?.offer.connectionId) release();
        const before =
          (offer && !offered) || afterSeq === undefined
            ? await core.db.withTenant(ctx, (tx) => core.realtime.lastSeq(tx, topic))
            : 0;
        if (gen !== generation) return;
        if (offer && !offered) {
          offered = true;
          const c = await conn;
          if (c && gen === generation) {
            const lease = await bindPrivateConnection(core, cell, c.id, offer).catch(() => null);
            if (gen !== generation) {
              await lease?.release();
              return;
            }
            binding = lease;
            privateAfter = before;
          }
        }
        let replayLast = 0;
        if (afterSeq === undefined) {
          // Live only: never re-deliver history to a plugin that has no cursor.
          replayLast = before;
          lastSent = replayLast;
        } else {
          lastSent = afterSeq;
          const replay = await core.realtime.replay(ctx, topic, afterSeq);
          if (gen !== generation) return;
          replayLast = replay.lastSeq;
          if (replay.truncated) {
            lastSent = replay.lastSeq;
            send({ op: "resync", topic });
          } else {
            for (const ev of replay.events) {
              lastSent = ev.seq;
              enqueue(gen, ev);
            }
          }
        }
        for (const ev of buffer.sort((a, b) => a.seq - b.seq)) {
          if (ev.seq > lastSent) {
            lastSent = ev.seq;
            enqueue(gen, ev);
          }
        }
        buffer = [];
        phase = "live";
        const lastSeq = Math.max(lastSent, replayLast);
        outbound = outbound.then(() => {
          if (gen === generation) send({ op: "subscribed", topic, lastSeq });
        });
      };

      // Attach synchronously so early frames are never dropped (Pitfall 8).
      socket.on("message", (raw) => {
        alive = true;
        let frame: AgentChannelClientFrame;
        try {
          const parsed = AgentChannelClientFrame.safeParse(JSON.parse(String(raw)));
          if (!parsed.success) return send({ op: "err", code: "bad_frame" });
          frame = parsed.data;
        } catch {
          return send({ op: "err", code: "bad_frame" });
        }
        if (frame.op === "ping") {
          void conn.then((c) => c?.touch()).catch(() => {});
          return send({ op: "pong" });
        }
        if (frame.topic !== topic) {
          return send({
            op: "err",
            code: "forbidden",
            topic: frame.topic,
            message: "This token may only subscribe to its own cell topic",
          });
        }
        detach?.();
        detach = frame.external
          ? external.attach(frame.external.connectionId, cell, () => socket.readyState === socket.OPEN)
          : undefined;
        const caps = frame.caps;
        void conn.then((c) => c?.subscribed(caps)).catch(() => {});
        subscriptions = subscriptions
          .then(() => subscribe(frame.afterSeq, frame.privateTurns))
          .catch((err: unknown) => {
            req.log.error({ err }, "cell subscribe failed");
            send({ op: "err", code: "subscribe_failed", topic });
          });
      });

      socket.on("close", () => {
        stopGaps();
        detach?.();
        clearInterval(heartbeat);
        release();
        generation++;
        void stopListening?.();
        void conn.then((c) => c?.disconnect()).catch(() => {});
      });
    },
  );
}
