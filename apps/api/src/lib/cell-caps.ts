import type { CellCaps } from "@ocw/contracts";
import type { Core } from "../core";

/** Only authenticated subscriptions count. Presence refreshes the lease, including on other API instances. */
export const cellCapsKey = (org: string) => `ocw:cell:${org}:steer`;
export const CELL_LEASE_MS = 60_000;
type Redis = Core["bus"]["pub"];
export async function recordCellCaps(redis: Redis, org: string, id: string, caps: CellCaps | undefined) {
  // Store legacy subscriptions too. A rolling upgrade cannot target a capable connection on a shared stream.
  await redis.zAdd(cellCapsKey(org), { score: Date.now(), value: `${id}:${caps?.steer ?? 0}` });
  await redis.expire(cellCapsKey(org), 120);
}
export async function clearCellCaps(redis: Redis, org: string, id: string) {
  await redis.zRem(cellCapsKey(org), [`${id}:0`, `${id}:1`]);
}
export async function cellSteerable(core: Core, org: string) {
  try {
    const redis = core.bus.pub,
      key = cellCapsKey(org);
    await redis.zRemRangeByScore(key, "-inf", Date.now() - CELL_LEASE_MS);
    const entries = await redis.zRange(key, 0, -1);
    return entries.length > 0 && entries.every((value) => value.endsWith(":1"));
  } catch {
    return false;
  }
}
