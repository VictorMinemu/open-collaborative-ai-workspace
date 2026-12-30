import { pulsePeople as P, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { BackgroundDeps } from "./access";
import { showPulseCard } from "./pulse-card";
import type { PulsePerson } from "./pulse-wakes";

type Change = Partial<
  Pick<PulsePerson, "state" | "agentId" | "conversationId" | "cardMessageId" | "newsAt" | "failures">
> &
  Partial<Pick<PulsePerson, "plan" | "pausedUntil" | "lookAt" | "wakeAt">>;

/** Stores what the person decided, with who and which settings, never their values, and says it on the card. */
export async function decide(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  to: Change,
  what: readonly string[],
  now: Date,
  /** `system`: the platform applied what they had already decided somewhere else. */
  by: "user" | "system" = "user",
): Promise<PulsePerson> {
  const [saved] = await tx
    .update(P)
    .set({ ...to, decidedBy: "person", version: person.version + 1, updatedAt: now.toISOString() })
    .where(eq(P.id, person.id))
    .returning();
  if (!saved) throw new Error("a Pulse was not stored");
  await deps.core.audit.record(tx, {
    action: "background.pulse_changed",
    ...(by === "user" ? { actorKind: by, actorId: person.userId } : { actorKind: by }),
    userId: person.userId,
    agentId: saved.agentId,
    resourceType: "pulse",
    resourceId: person.id,
    metadata: { version: saved.version, state: saved.state, changed: [...what] },
  });
  await showPulseCard(tx, deps, saved, now);
  return saved;
}
