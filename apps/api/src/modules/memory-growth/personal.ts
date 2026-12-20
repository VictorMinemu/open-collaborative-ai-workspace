import type { GrowthReviewOutput } from "@ocw/contracts";
import { memoryGrowthRuns, memorySpillLinks, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { refuse } from "./claims";
import { type GrowthRun, saveEvidence } from "./evidence";
import type { GrowthDeps } from "./index";
import { appendGrowthJournal } from "./journal";
import { compileGrowthPatches } from "./patches";
import { checkedReview, type ReviewReply, writeRefusal } from "./review-apply";
import type { ReviewData } from "./review-request";

type BeforeWrite = (tx: Tx, run: GrowthRun, data: ReviewData, answer: GrowthReviewOutput) => Promise<void>;

/** One window lock, one revalidation and one transaction for the entire private
 * batch. The provider call and its metering have already finished. */
export async function applyPersonalReview(
  deps: GrowthDeps,
  identity: GrowthRun,
  reply: ReviewReply,
  beforeWrite?: BeforeWrite,
) {
  return deps.core.db
    .withTenant({ organizationId: identity.organizationId, userId: identity.ownerUserId }, async (tx) => {
      const check = await checkedReview(tx, deps, identity, "private", reply);
      if (!check.ok) return check;
      const { answer, data, run, stepId } = check;
      const { pack, journal, input } = data;
      if (
        input.stage !== "private" ||
        "howToTalkToYou" in answer ||
        pack.audience.scopeId ||
        run.changes.length
      )
        return refuse("conflict");
      const memory = input.memory;
      if (memory !== Boolean(journal && answer.journal)) return refuse("invalid_output");
      const plan = compileGrowthPatches({
        targets: pack.targets,
        operations: answer.operations ?? [],
        sources: input.sources.map((r) => r.id),
      });
      if (!plan.ok) return refuse(plan.reason);
      const changes: GrowthRun["changes"] = [];
      if (journal && plan.changes.some((c) => c.target.scopeId !== journal.scopeId))
        return refuse("access_lost");
      if (
        answer.journal &&
        (await saveEvidence(tx, run, "private", pack.sources)).length !== pack.sources.length
      )
        return refuse("source_changed");
      if (beforeWrite) await beforeWrite(tx, run, data, answer);
      const actor = { kind: "agent" as const, agentId: run.agentId, onBehalfOfUserId: run.ownerUserId };
      for (const { target, content } of plan.changes.sort((a, b) =>
        a.target.path.localeCompare(b.target.path),
      )) {
        const { scopeId, path, fileId, version } = target;
        const file = await deps.memory.writeFile(
          tx,
          actor,
          fileId
            ? { op: "update", fileId, expectedVersion: version, content }
            : { op: "create", scopeId, path, content },
        );
        if (!file) throw Error("A review was unable to write its file");
        changes.push({ fileId: file.id, version: file.version });
        if (file.content !== content) {
          const links = memorySpillLinks;
          const [spill] = await tx
            .select({ fileId: links.topicFileId, version: links.topicVersion })
            .from(links)
            .where(
              and(
                eq(links.scopeId, scopeId),
                eq(links.rootFileId, file.id),
                eq(links.rootVersion, file.version),
              ),
            );
          if (!spill) throw Error("An overflow has no continuation");
          changes.push(spill);
        }
      }
      if (journal && answer.journal) {
        const files = await appendGrowthJournal(tx, deps, run, journal, answer.journal);
        for (const file of files) changes.push({ fileId: file.id, version: file.version });
      }
      if (changes.length === 0) return { ok: true as const, changes };
      // Subsequent shared proposals draw from the same run ceiling. Per-file denominators
      // cannot intersect because the scope is fixed separately for each pass.
      if (plan.budget && changes[0]) {
        const { operations, retired, changed } = plan.budget;
        changes[0].budget = { operations, retired, changed };
      }
      await tx
        .update(memoryGrowthRuns)
        .set({ changes, updatedAt: sql`now()` })
        .where(eq(memoryGrowthRuns.id, run.id));
      await deps.core.audit.record(tx, {
        action: "memory_growth.applied",
        actorKind: "agent",
        actorId: run.agentId,
        agentId: run.agentId,
        userId: run.ownerUserId,
        resourceType: "memory_growth_run",
        resourceId: run.id,
        result: "success",
        metadata: { stepId, changes: changes.map(({ fileId, version }) => ({ fileId, version })) },
      });
      return { ok: true as const, changes };
    })
    .catch(writeRefusal);
}
