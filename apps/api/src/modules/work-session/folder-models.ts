import { canonicalJson, POOL_PROVIDER_OF_RUNTIME, type RuntimeId } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sha256Hex } from "../../lib/crypto";
import { type PoolAccountRow, previewProxyAccount } from "../account-pool";
import type { PermissionService } from "../organization";
import { loadControlsContext } from "./context";
import { buildRuntimeControls } from "./controls";

export function proxyPayerHash(row: Pick<PoolAccountRow, "id" | "kind" | "provider">) {
  return sha256Hex(canonicalJson({ id: row.id, kind: row.kind, provider: row.provider }));
}
export async function folderModels(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  deviceId: string,
  runtime: RuntimeId,
  pinned?: string,
) {
  const context = await loadControlsContext(tx, perms, { userId, deviceId, runtime, inSession: false });
  if (!context?.ctx.catalog || context.revoked) return null;
  const { ctx } = context;
  const models = buildRuntimeControls(runtime, ctx).models.filter(
    (m) =>
      m.available &&
      !m.legacy &&
      buildRuntimeControls(runtime, ctx, m.id).permissionModes.some(
        (mode) => mode.value === "default" && mode.available,
      ),
  );
  if (!models.length) return null;
  const payer = await previewProxyAccount(
    tx,
    deviceId,
    POOL_PROVIDER_OF_RUNTIME[runtime],
    new Date(),
    pinned,
  );
  if (!payer) return null;
  return {
    models: models.map((m) => m.id),
    version: context.ctx.catalog.runtimeVersion,
    payerHash: proxyPayerHash(payer),
  };
}
