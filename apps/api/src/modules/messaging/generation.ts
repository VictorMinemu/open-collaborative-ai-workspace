import { isDeepStrictEqual } from "node:util";
import { type ExternalGenerate, type ExternalResult, messagingDisclosure } from "@ocw/contracts";
import { type Tx, messagingGenerations as turns } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { generateExternal } from "../model-gateway";
import type { Deps } from "./access";
import type { Generation } from "./budget";
import { holdForHuman } from "./contact-controls";
import { liveDecision } from "./decision";
import type { ActiveCell } from "./external";
import { notifyAssignment } from "./notices";
import { stageReply } from "./outbox";
import { publicContext } from "./public-context";
import { permittedAnswer } from "./purpose";
import type { Thread } from "./routing";
import { lockGeneration, reconcile } from "./settlement";

function outcome(g: Generation, cell: ActiveCell, operationId: string): ExternalResult | null {
  if (
    g.cellId !== cell.cellId ||
    g.credentialId !== cell.binding ||
    g.operationId !== operationId ||
    !cell.active()
  )
    throw notFound();
  if (g.state === "unknown") return { state: "unknown" };
  if (g.stoppedAt || g.state === "released") return { state: "stopped" };
  if (g.state === "settled") return { state: "finished" };
  if (g.attemptedAt || g.state !== "claimed" || !g.claimUntil || Date.parse(g.claimUntil) <= Date.now())
    return { state: "busy" };
  return null;
}
async function review(tx: Tx, d: Deps, t: Thread, reason: string) {
  if (!t.suppressed && !t.assignee) await notifyAssignment(tx, d, await holdForHuman(tx, d.core, t, reason));
}
export async function runExternalGeneration(
  d: Deps,
  cell: ActiveCell,
  req: ExternalGenerate,
): Promise<ExternalResult> {
  const { operationId } = req,
    { core } = d,
    tenant = { organizationId: cell.organizationId, userId: null };
  const start = await core.db.withTenant(tenant, async (tx) => {
    const [ref] = await tx.select({ id: turns.id }).from(turns).where(eq(turns.operationId, operationId));
    if (!ref) throw notFound();
    const { l, t, g } = await lockGeneration(tx, ref.id);
    const done = outcome(g, cell, operationId);
    if (done) return { done };
    const profile = await liveDecision(tx, d, l, t, g);
    const input = profile && (await publicContext(tx, g, profile));
    if (!input || !profile) {
      await review(tx, d, t, "expired");
      return { done: { state: "stopped" as const } };
    }
    return { id: g.id, quote: profile.quote, input };
  });
  if (start.done) return start.done;
  const { id, input, quote } = start;
  const generated = await generateExternal(core, {
    organizationId: cell.organizationId,
    input,
    quote,
    consume: () =>
      core.db.withTenant(tenant, async (tx) => {
        const { l, t, g } = await lockGeneration(tx, id);
        if (outcome(g, cell, operationId)) return false;
        const profile = await liveDecision(tx, d, l, t, g);
        if (!profile || !isDeepStrictEqual(await publicContext(tx, g, profile), input) || !cell.active())
          return false;
        await tx
          .update(turns)
          .set({ attemptedAt: sql`clock_timestamp()`, state: "attempted" })
          .where(eq(turns.id, id));
        await core.audit.record(tx, {
          action: "messaging.model_attempt",
          resourceType: "messaging_generation",
          resourceId: id,
          agentId: g.agentId,
        });
        return true;
      }),
  });
  return core.db.withTenant(tenant, async (tx) => {
    const { l, t, g } = await lockGeneration(tx, id);
    if (!generated.attempted) {
      const done = outcome(g, cell, operationId);
      if (done) return done;
      await review(tx, d, t, "generation_refused");
      return { state: "review" };
    }
    if (g.state === "settled") return { state: "finished" };
    const charged = await reconcile(tx, core, l, t, g, generated.usage);
    if (!charged) {
      await review(tx, d, t, "billing_review");
      return { state: "unknown" };
    }
    if (g.stoppedAt || t.suppressed || t.assignee || t.person) return { state: "stopped" };
    const p = cell.active() ? await liveDecision(tx, d, l, t, g) : null;
    const { text } = generated;
    if (
      !p ||
      !text ||
      !permittedAnswer(p.scope, text) ||
      t.disclosureId ||
      (!t.disclosed && text.length + messagingDisclosure(p.scope.purpose).length + 2 > 4096)
    ) {
      await review(tx, d, t, "answer_review");
      return { state: "review" };
    }
    await stageReply(tx, core, l, t, { generation: g, profile: p }, text);
    return { state: "queued" };
  });
}
