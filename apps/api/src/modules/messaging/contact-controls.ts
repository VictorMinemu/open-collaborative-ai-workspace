import { type DirectText, messagingControl } from "@ocw/contracts";
import { type Tx, messagingThreads as threads } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { invalidate } from "./invalidate";
import type { Thread } from "./routing";

export const controlOf = messagingControl;
export async function changeThread(tx: Tx, t: Thread, patch: Partial<typeof threads.$inferInsert>) {
  const [next] = await tx
    .update(threads)
    .set({ ...patch, updatedAt: sql`clock_timestamp()` })
    .where(eq(threads.id, t.id))
    .returning();
  if (!next) throw new Error("Missing private thread");
  return next;
}
export async function holdForHuman(tx: Tx, core: Core, t: Thread, reason: string) {
  await invalidate(tx, core, t.linkId, t.id);
  return changeThread(tx, t, { waiting: true, reason, revision: t.revision + 1 });
}
export async function applyControl(tx: Tx, core: Core, t: Thread, item: DirectText, canResume: boolean) {
  const control = controlOf(item.text);
  if (!control) return t;
  const at = new Date(item.at).toISOString();
  const audit = async () =>
    core.audit.record(tx, {
      action: `messaging.control_${control}`,
      resourceType: "messaging_thread",
      resourceId: t.id,
    });
  if (control === "alta") {
    if (
      !t.suppressed ||
      t.disputed ||
      item.source !== "live" ||
      !canResume ||
      !t.stoppedAt ||
      item.at <= Date.parse(t.stoppedAt) ||
      // A delayed offline refusal also fences other opt-ins from the previous conversation.
      (t.resumeAfter && item.at <= Date.parse(t.resumeAfter)) ||
      (t.lastInboundAt && item.at <= Date.parse(t.lastInboundAt)) ||
      item.at > Date.now() + 60000
    )
      return t;
    await audit();
    return changeThread(tx, t, {
      suppressed: false,
      fresh: false,
      resumeAfter: at,
      revision: t.revision + 1,
      reason: t.person ? "person" : null,
    });
  }
  await invalidate(tx, core, t.linkId, t.id);
  await audit();
  if (control === "baja") {
    const updated = await changeThread(tx, t, {
      addressId: null,
      suppressed: true,
      fresh: false,
      stoppedAt: t.stoppedAt && Date.parse(t.stoppedAt) > item.at ? t.stoppedAt : at,
      revision: t.revision + 1,
      reason: "suppressed",
    });
    if (t.addressId) await core.secrets.remove(tx, t.addressId);
    return updated;
  }
  return changeThread(tx, t, { person: true, waiting: true, reason: "person", revision: t.revision + 1 });
}
