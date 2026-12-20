import type { GrowthOrganize, GrowthOrganizeResult, MemoryFile } from "@ocw/contracts";
import type { TenantCtx, Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict, forbidden, notFound } from "../../lib/errors";
import {
  assertNoSecret,
  type CreateMemoryProposalInput,
  decideMemory,
  isPersonalLike,
  lockMemoryScope,
  type ProposalPrescan,
  planRootSpill,
  prepareProposalSpill,
  previewAvailable,
} from "../memory";
import type { GrowthDeps } from "./index";

type Original = Pick<MemoryFile, "id" | "scopeId" | "version" | "content" | "path">;
type Plan = Extract<GrowthOrganizeResult, { kind: "preview" }>;

/** Deterministic UUIDv8 over the authorized snapshot. A dry preview needs no server-side draft.
 * If a name is occupied, the next available slot changes the digest and requires another preview. */
export function organizationPlan(
  userId: string,
  file: Original,
  shared: boolean,
  attempt: number,
): Plan | null {
  const { id, scopeId, path, version: expectedVersion, content } = file;
  const key = canonicalHash([
    "memory.organize/1",
    userId,
    id,
    scopeId,
    path,
    expectedVersion,
    content,
    shared,
    attempt,
  ]);
  const uuid = `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
  const plan = planRootSpill(path, content, `topics/main-${uuid}.md`);
  if (!plan) return null;
  return {
    kind: "preview",
    expectedVersion,
    shared,
    digest: canonicalHash([key, plan.head, plan.spill]),
    ...plan,
  };
}

const stale = () => conflict("This change is out of date. Review a new proposal.", "memory_version_conflict");

function failed(reason: string): never {
  if (reason === "denied" || reason === "not_found") throw notFound();
  if (reason === "scope_full") throw conflict("This memory is full.", "memory_scope_full");
  if (reason === "secret_detected") throw forbidden("This file cannot be moved.", "secret_detected");
  if (reason === "too_many_pending")
    throw conflict("There are too many pending proposals.", "too_many_pending");
  throw stale();
}

export async function organizeMemory(
  deps: GrowthDeps,
  auth: TenantCtx,
  fileId: string,
  body: GrowthOrganize,
): Promise<GrowthOrganizeResult> {
  const { perms, memory, core } = deps;
  const userId = auth.userId;
  if (!userId) throw notFound();
  const actor = { kind: "user" as const, userId };
  const check = async (tx: Tx) => {
    const initial = await memory.readFile(tx, actor, { fileId });
    await lockMemoryScope(tx, initial.scopeId);
    const file = await memory.readFile(tx, actor, { fileId });
    if (initial.scopeId !== file.scopeId || !file.overflow || file.version !== body.expectedVersion)
      throw stale();
    const scope = await memory.scopeFacts(tx, file.scopeId);
    const shared = !isPersonalLike(scope.facts);
    if (
      file.outsideContent ||
      (
        await tx.execute(
          sql`select 1 from app.memory_file_revisions where file_id=${fileId} and outside_content limit 1`,
        )
      ).rows.length
    )
      throw forbidden();
    assertNoSecret(file.content);
    for (let attempt = 0; attempt < 16; attempt++) {
      const plan = organizationPlan(userId, file, shared, attempt);
      if (!plan) throw stale();
      const path = plan.spill.path;
      if (!(await decideMemory(perms, tx, actor, "memory.read", scope.facts, path)).allowed) throw notFound();
      if (
        !shared &&
        (!file.viewerCan.includes("write") ||
          !(await decideMemory(perms, tx, actor, "memory.write", scope.facts, path)).allowed)
      )
        throw forbidden();
      if (!(await previewAvailable(tx, file.scopeId, path))) continue;
      if (body.action === "confirm" && body.digest !== plan.digest) throw stale();
      const validated = await prepareProposalSpill(
        tx,
        perms,
        actor,
        scope,
        file.path,
        file.content,
        true,
        plan.spill,
      );
      if ("refused" in validated) failed(validated.refused);
      if (!validated.plan) throw stale();
      return { file, plan };
    }
    throw stale();
  };
  const proposal = (file: MemoryFile, plan: Plan): CreateMemoryProposalInput => ({
    origin: { kind: "system", source: "organize", fileId, requestedForUserId: userId, tainted: false },
    scope: file.scopeId,
    path: file.path,
    content: file.content,
    boundSpill: plan.spill,
    op: "replace",
    baseVersion: file.version,
  });
  const apply = async (
    tx: Tx,
    scan?: ProposalPrescan,
  ): Promise<GrowthOrganizeResult | CreateMemoryProposalInput> => {
    const { plan, file } = await check(tx);
    if (body.action === "preview") return plan;
    if (!plan.shared) {
      const saved = await memory.writeFile(tx, actor, {
        op: "update",
        fileId,
        content: file.content,
        expectedVersion: file.version,
        spill: plan.spill,
      });
      if (!saved) throw stale();
      return { kind: "saved", file: saved };
    }
    const input = proposal(file, plan);
    if (scan === undefined) return input;
    const result = await memory.propose(tx, input, scan);
    if ("refused" in result) failed(result.refused);
    return { kind: "proposed", approvalId: result.approvalId };
  };
  const first = await core.db.withTenant(auth, (tx) => apply(tx));
  if ("kind" in first) return first;
  // The optional detector must never hold the scope lock or a database connection.
  const scan = await memory.prescan(auth.organizationId, first);
  const result = await core.db.withTenant(auth, (tx) => apply(tx, scan));
  if (!("kind" in result)) throw stale();
  return result;
}
