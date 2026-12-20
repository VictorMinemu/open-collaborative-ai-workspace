import {
  PublicFilePolicy,
  type PublicFilePolicyChange,
  privateAction,
  publicFileChoices,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { sha256Hex } from "../../lib/crypto";
import { forbidden } from "../../lib/errors";
import { flushShareChanges } from "../../lib/share-changes";
import { confirmPrivateAction } from "../identity";
import { delegationController, lockDelegationEpoch } from "../organization";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { lockFileReview } from "./share-grants";
import { selectionChanged } from "./shared-folders";

export const publicSiteDigest = (origin: string) => sha256Hex(`ocw.public-site.v1\0${origin}`);

export async function publicPolicy(ctx: FilesRouteCtx, tx: Tx, admin = false) {
  const { userId } = tenantOf(tx);
  if (!userId || (admin && !(await delegationController(tx, userId)))) throw forbidden();
  const origin = ctx.storage?.readRange ? ctx.core.env.OCW_PUBLIC_FILE_ORIGIN : null;
  const site = origin ? publicSiteDigest(origin) : null;
  const [row] = (await tx.execute(sql`select * from app.public_file_policy(${site})`)).rows;
  if (!row) throw fileNotFound();
  return PublicFilePolicy.parse({
    origin,
    configured: !!origin,
    enabled: row.enabled,
    maxHours: row.max_hours,
    revision: row.revision,
  });
}

export async function changePublicPolicy(
  ctx: FilesRouteCtx,
  tx: Tx,
  req: FastifyRequest,
  input: PublicFilePolicyChange,
) {
  const { ownerId, organizationId } = await lockFileReview(tx);
  await lockDelegationEpoch(tx, [ownerId]);
  const current = await publicPolicy(ctx, tx, true);
  if (input.revision !== current.revision) throw selectionChanged();
  const { origin } = current;
  const hours = input.enabled ? input.maxHours : current.maxHours;
  if (input.enabled) {
    if (!origin) throw fileNotFound();
    await confirmPrivateAction(
      ctx.core,
      req,
      await privateAction(
        "public_files.policy",
        organizationId,
        current.revision,
        publicFileChoices(origin, hours),
      ),
    );
  }
  const result = await tx.execute(sql`select app.set_public_file_policy(${current.revision},${input.enabled},
      ${hours},${origin ? publicSiteDigest(origin) : null}) as revision`);
  if (result.rows[0]?.revision !== current.revision + 1) throw selectionChanged();
  await flushShareChanges(tx, ctx.core.realtime);
  return publicPolicy(ctx, tx, true);
}
