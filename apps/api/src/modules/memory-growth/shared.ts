import type { GrowthReviewOutput } from "@ocw/contracts";
import { type Tx, withSavepoint } from "@ocw/db";
import { type CreateMemoryProposalInput, type ProposalPrescan, planRootSpill } from "../memory";
import { type Refusal, refuse } from "./claims";
import { type GrowthRun, growthDigest, saveEvidence } from "./evidence";
import type { GrowthDeps } from "./index";
import { compileGrowthPatches } from "./patches";
import { checkedReview, type ReviewReply, writeRefusal } from "./review-apply";
import type { ReviewData } from "./review-request";
import { linkGrowthApproval, openGrowthSuggestion } from "./suggestions";

type Staged = { ok: true; approvalIds: string[] };
type Scanned = { input: CreateMemoryProposalInput; scan: ProposalPrescan; digest: string };
type BeforeStage = (tx: Tx, run: GrowthRun, data: ReviewData, answer: GrowthReviewOutput) => Promise<void>;

async function authorizedBatch(tx: Tx, deps: GrowthDeps, identity: GrowthRun, reply: ReviewReply) {
  const checked = await checkedReview(tx, deps, identity, "shared", reply);
  if (!checked.ok) return checked;
  const { run, answer, data } = checked;
  const { input, pack } = data;
  if (
    input.stage !== "shared" ||
    "howToTalkToYou" in answer ||
    !input.scopeId ||
    input.scopeId !== pack.audience.scopeId ||
    !pack.audience.reviewers.length
  )
    return refuse("access_lost");
  const prior = run.changes[0]?.budget;
  const plan = compileGrowthPatches({
    targets: pack.targets,
    operations: answer.operations ?? [],
    sources: input.sources.map((r) => r.id),
    ...(prior ? { budget: { ...prior, files: new Map() } } : {}),
  });
  if (!plan.ok) return refuse(plan.reason);
  if (plan.changes.some((c) => c.target.scopeId !== input.scopeId)) return refuse("access_lost");
  return { ok: true as const, run, data, answer, changes: plan.changes, scopeId: input.scopeId };
}

/** A shared pass has a separate audience, prompt and cost. Resolve and compile
 * twice so the external scanner never needs a connection or lock. */
export async function applySharedReview(
  deps: GrowthDeps,
  identity: GrowthRun,
  reply: ReviewReply,
  beforeStage?: BeforeStage,
): Promise<Staged | Refusal> {
  const { memory, core } = deps;
  const context = { organizationId: identity.organizationId, userId: identity.ownerUserId };
  const first = await core.db
    .withTenant(context, (tx) => authorizedBatch(tx, deps, identity, reply))
    .catch(writeRefusal);
  if (!first.ok) return first;
  const origin = {
    kind: "system",
    source: "memory_review",
    requestedForUserId: identity.ownerUserId,
    runId: identity.id,
    tainted: false,
  } as const;
  const scanned: Scanned[] = [];
  for (const { target, content } of first.changes) {
    const spill = planRootSpill(target.path, content);
    const input: CreateMemoryProposalInput = {
      origin,
      scope: target.scopeId,
      path: target.path,
      content,
      ...(target.fileId ? { op: "replace", baseVersion: target.version } : { op: "create" }),
      ...(spill ? { boundSpill: spill.spill } : {}),
    };
    const scan = await memory.prescan(identity.organizationId, input);
    if (!scan || scan.scan.result !== content || scan.scan.findings.length) return refuse("unsafe");
    scanned.push({ input, scan, digest: growthDigest([target, content]) });
  }
  return core.db
    .withTenant(context, async (tx) => {
      const verified = await authorizedBatch(tx, deps, identity, reply);
      if (!verified.ok) return verified;
      const { data, run, answer, changes, scopeId } = verified;
      if (changes.length !== scanned.length) return refuse("source_changed");
      return withSavepoint<Staged | Refusal>(
        tx,
        async (sp) => {
          if (beforeStage) await beforeStage(sp, run, data, answer);
          const approvalIds: string[] = [];
          for (const [i, change] of changes.entries()) {
            const { target, content } = change;
            const { input, scan, digest } = scanned[i]!;
            if (digest !== growthDigest([target, content])) return refuse("conflict");
            // All words supplied to this pass must remain available to every reviewer, even if the model cited fewer.
            const evidence = await saveEvidence(sp, run, "shared", data.pack.sources);
            const item = await openGrowthSuggestion(sp, run, {
              action: "memory",
              scopeId,
              evidence,
              dedupeKey: growthDigest(["memory", scopeId, target.path, target.fileId, target.version]),
              payload: {
                version: target.version,
                fileId: target.fileId,
                output: growthDigest([input.path, input.content, input.boundSpill ?? null]),
              },
            });
            if (!item) return refuse("conflict");
            const request = await memory.propose(
              sp,
              { ...input, origin: { ...origin, suggestionId: item.id } },
              scan,
            );
            if ("refused" in request)
              return refuse(
                request.refused === "version_conflict"
                  ? "conflict"
                  : request.refused === "too_many_pending" || request.refused === "scope_full"
                    ? "limit"
                    : "access_lost",
              );
            if (!(await linkGrowthApproval(sp, item, request.approvalId))) return refuse("conflict");
            approvalIds.push(request.approvalId);
          }
          return { ok: true, approvalIds };
        },
        (r) => r.ok,
      );
    })
    .catch(writeRefusal);
}
