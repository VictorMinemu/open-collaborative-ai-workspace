import { randomUUID } from "node:crypto";
import {
  type AgentCellStatus,
  type CellCaps,
  CellRuntimePause,
  EphemeralTypes,
  IsoDateTime,
} from "@ocw/contracts";
import type { Core } from "../../core";
import { CELL_LEASE_MS, clearCellCaps, recordCellCaps } from "../../lib/cell-caps";

/** A connection that has not refreshed for this long counts as gone (API crash, network split). */
const STALE_MS = CELL_LEASE_MS;
/**
 * A reported pause outlives neither the cell's next connection nor this TTL: the cell re-reports on every retry
 * (back-off at most 5 minutes), so a pause it can no longer refresh falls back to a plain "offline".
 */
const PAUSE_TTL_S = 600;

interface ConnEntry {
  connectedAt: string;
  lastSeenAt: string;
}

const connsKey = (org: string) => `ocw:cell:${org}:conns`;
const lastSeenKey = (org: string) => `ocw:cell:${org}:last_seen`;
const pausedKey = (org: string) => `ocw:cell:${org}:paused`;

const StoredPause = CellRuntimePause.extend({ since: IsoDateTime });

async function readPause(redis: Core["bus"]["pub"], org: string): Promise<AgentCellStatus["paused"]> {
  const raw = await redis.get(pausedKey(org));
  if (!raw) return null;
  try {
    return StoredPause.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * OpenClaw cell presence in Redis (shared by every API instance): one hash field per open plugin
 * WebSocket, refreshed by the gateway heartbeat, plus a durable "last seen" timestamp and, while the cell runs
 * without its channel, the reason it reported (`POST /agent-channel/v1/runtime`). Changes are pushed to browsers
 * as an ephemeral `cell.presence` event on `org:<id>`.
 */
export function createCellPresence(core: Core) {
  const redis = core.bus.pub;

  async function status(org: string, uiTokenCreatedAt: string | null): Promise<AgentCellStatus> {
    const raw = await redis.hGetAll(connsKey(org));
    const now = Date.now();
    const fresh: ConnEntry[] = [];
    const stale: string[] = [];
    for (const [field, value] of Object.entries(raw)) {
      try {
        const entry = JSON.parse(value) as ConnEntry;
        if (now - new Date(entry.lastSeenAt).getTime() < STALE_MS) fresh.push(entry);
        else stale.push(field);
      } catch {
        stale.push(field);
      }
    }
    if (stale.length) await redis.hDel(connsKey(org), stale);
    const lastSeen = await redis.get(lastSeenKey(org));
    const connectedAt = fresh.map((e) => e.connectedAt).sort()[0] ?? null;
    const connected = fresh.length > 0;
    return {
      cellId: org,
      connected,
      connections: fresh.length,
      connectedAt,
      lastSeenAt: lastSeen ?? null,
      envTokenConfigured: !!core.env.OCW_CELL_TOKEN,
      uiTokenCreatedAt,
      // A connected channel is running, whatever an older report said.
      paused: connected ? null : await readPause(redis, org),
    };
  }

  async function broadcast(org: string) {
    const s = await status(org, null);
    // uiTokenCreatedAt is admin detail; browsers refetch the full status on this hint.
    await core.realtime.publishEphemeral(`org:${org}`, EphemeralTypes.cellPresence, {
      connected: s.connected,
      connections: s.connections,
      connectedAt: s.connectedAt,
      lastSeenAt: s.lastSeenAt,
    });
  }

  return {
    status,
    /** The cell's own account of why its channel is not running (`null`: no longer paused). */
    async reportRuntime(org: string, paused: CellRuntimePause | null) {
      if (paused) {
        const since = (await readPause(redis, org))?.since ?? new Date().toISOString();
        await redis.set(pausedKey(org), JSON.stringify({ ...paused, since }), {
          expiration: { type: "EX", value: PAUSE_TTL_S },
        });
      } else {
        await redis.del(pausedKey(org));
      }
      await broadcast(org).catch(() => {});
    },
    /** Register a new plugin connection; returns its handle. */
    async connect(org: string) {
      const id = randomUUID();
      const now = new Date().toISOString();
      await redis.hSet(connsKey(org), id, JSON.stringify({ connectedAt: now, lastSeenAt: now }));
      await redis.set(lastSeenKey(org), now);
      // The channel runs again: its pause is over.
      await redis.del(pausedKey(org));
      await broadcast(org).catch(() => {});
      let subscription: { caps: CellCaps | undefined } | undefined;
      let disconnected = false;
      const refresh = async () => {
        if (!subscription || disconnected) return;
        await recordCellCaps(redis, org, id, subscription.caps);
        if (disconnected) await clearCellCaps(redis, org, id);
      };
      return {
        id,
        async subscribed(caps: CellCaps | undefined) {
          if (subscription || disconnected) return;
          subscription = { caps };
          await refresh();
        },
        async touch() {
          await refresh();
          const t = new Date().toISOString();
          await redis.hSet(connsKey(org), id, JSON.stringify({ connectedAt: now, lastSeenAt: t }));
          await redis.set(lastSeenKey(org), t);
        },
        async disconnect() {
          disconnected = true;
          await clearCellCaps(redis, org, id);
          await redis.hDel(connsKey(org), id);
          await redis.set(lastSeenKey(org), new Date().toISOString());
          await broadcast(org).catch(() => {});
        },
      };
    },
  };
}

export type CellPresence = ReturnType<typeof createCellPresence>;
