import { type DurableFrame, PrivateEvent, PrivateTurns } from "@ocw/contracts";
import { agentCredentials as C, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import type { CellPrincipal } from "./auth";

const Lease = z.strictObject({
  socketId: z.uuid(),
  cellId: z.uuid(),
  credentialId: z.union([z.uuid(), z.literal("env")]),
  offer: PrivateTurns,
});
type Dependencies = { core: Core; perms: PermissionService };
const key = (id: string) => `ocw:cell:{${id}}:private`;
const TTL = 60;
const swap = `if redis.call('get',KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2]=='0' then return redis.call('del',KEYS[1]) end
return redis.call('expire',KEYS[1],ARGV[2])`;

/** The plugin nonce is single use. The second, server-owned socket ID is never
 * on the stream. A stale heartbeat or a late disconnect cannot revive or
 * remove a replacement, including on another API instance. */
export async function bindPrivateConnection(
  core: Core,
  cell: CellPrincipal,
  socketId: string,
  offer: PrivateTurns,
) {
  const lease = Lease.parse({ socketId, cellId: cell.cellId, credentialId: cell.credentialId, offer });
  const redis = core.bus.pub;
  const owner = key(cell.organizationId);
  const value = JSON.stringify(lease);
  const claimed = await redis.eval(
    `if not redis.call('set',KEYS[2],'1','NX','EX',86400) then return 0 end
 redis.call('set',KEYS[1],ARGV[1],'EX',ARGV[2])
 return 1`,
    { keys: [owner, `${owner}:used:${offer.connectionId}`], arguments: [value, String(TTL)] },
  );
  if (claimed !== 1) return null;
  const change = (seconds: number) =>
    redis.eval(swap, { keys: [owner], arguments: [value, String(seconds)] });
  return {
    socketId,
    offer,
    current: async () => (await redis.get(owner)) === value,
    touch: () => change(TTL),
    release: () => change(0),
  };
}
export type PrivateBinding = NonNullable<Awaited<ReturnType<typeof bindPrivateConnection>>>;
export type PrivateKind = "helper" | "review";
export async function selectPrivateConnection(
  tx: Tx,
  { core, perms }: Dependencies,
  kind: PrivateKind,
  expected?: { connectionId: string; socketId?: string; credentialId?: string },
): Promise<PrivateTurns | null> {
  const { organizationId } = tenantOf(tx);
  const redis = core.bus.pub;
  const raw = await redis.get(key(organizationId)).catch(() => null);
  if (!raw) return null;
  let value: z.infer<typeof Lease>;
  try {
    value = Lease.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  const { cellId, credentialId, socketId, offer } = value;
  if (
    cellId !== organizationId ||
    !(kind === "helper" ? offer.helpers : offer.reviews) ||
    (expected &&
      (expected.connectionId !== offer.connectionId ||
        (expected.socketId !== undefined && socketId !== expected.socketId) ||
        (expected.credentialId !== undefined && credentialId !== expected.credentialId)))
  )
    return null;
  if (credentialId === "env") {
    if (!core.env.OCW_CELL_TOKEN) return null;
  } else {
    const [active] = await tx
      .select({ id: C.id })
      .from(C)
      .where(
        and(
          eq(C.id, credentialId),
          eq(C.organizationId, organizationId),
          isNull(C.agentId),
          isNull(C.revokedAt),
        ),
      );
    if (!active) return null;
  }
  if (!(await perms.decide(tx, { kind: "cell", cellId }, "cell.sync")).allowed) return null;
  // The authority may have changed while checking the credential and policy.
  return (await redis.get(key(organizationId)).catch(() => null)) === raw ? offer : null;
}

const reserved = (v: unknown) => typeof v === "string" && /^agent\.(helper|background)(?:\.|$)/.test(v);
export function privateFrame(frame: DurableFrame) {
  return (
    reserved(frame.type) ||
    (frame.data !== null &&
      typeof frame.data === "object" &&
      "type" in frame.data &&
      reserved(frame.data.type))
  );
}
export async function maySendPrivateFrame(
  deps: Dependencies,
  cell: CellPrincipal,
  binding: PrivateBinding,
  frame: DurableFrame,
) {
  const parsed = PrivateEvent.safeParse(frame.data);
  if (!parsed.success) return false;
  const e = parsed.data;
  if (
    e.type !== frame.type ||
    e.seq !== frame.seq ||
    e.cellId !== cell.cellId ||
    e.organizationId !== cell.organizationId ||
    e.connectionId !== binding.offer.connectionId
  )
    return false;
  return Boolean(
    await deps.core.db.withTenant({ organizationId: cell.organizationId, userId: null }, (tx) =>
      selectPrivateConnection(tx, deps, e.type === "agent.helper.v1" ? "helper" : "review", {
        connectionId: e.connectionId,
        credentialId: cell.credentialId,
        socketId: binding.socketId,
      }),
    ),
  );
}
