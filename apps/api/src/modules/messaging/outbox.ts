import { type MessagingStaged, messagingDisclosure } from "@ocw/contracts";
import { messagingMessages as messages, messagingOutbox as outbox, type Tx } from "@ocw/db";

import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import type { ApprovedProfile, Generation } from "./budget";
import { changeThread } from "./contact-controls";
import { opaque } from "./credentials";
import { hasInbound } from "./delivery-review";
import { canSend } from "./inbox";
import type { Link } from "./leases";
import { permittedAnswer } from "./purpose";
import type { Thread } from "./routing";

export type Delivery = typeof outbox.$inferSelect;
export type Sender =
  | { humanId: string; commandId: string }
  | { generation: Generation; profile: ApprovedProfile };
export function enqueueDelivery(tx: Tx, core: Core, out: Delivery, startAfter?: Date) {
  return core.jobs.sendInTx(
    tx,
    "messaging.deliver",
    { organizationId: out.organizationId, outboxId: out.id },
    startAfter ? { startAfter } : {},
  );
}
export function deliveryDigest(core: Core, l: Link, t: Thread, text: string) {
  return opaque(core, "outgoing", l.organizationId, l.id, l.epoch, t.id, t.peer, t.revision, text);
}
export async function stageReply(
  tx: Tx,
  core: Core,
  l: Link,
  t: Thread,
  author: Sender,
  body: string,
): Promise<MessagingStaged> {
  const automatic = "generation" in author;
  if (!l.retentionDays || !canSend(l, t) || !(await hasInbound(tx, t))) throw conflict("Sending is paused.");
  const parent = { organizationId: l.organizationId, linkId: l.id, threadId: t.id };
  let text = body.trim();
  if (automatic) {
    if (
      t.assignee ||
      t.person ||
      t.waiting ||
      t.disclosureId ||
      !l.automatic ||
      !permittedAnswer(author.profile.scope, text) ||
      author.generation.threadId !== t.id ||
      author.generation.profileId !== t.profileId ||
      author.generation.stoppedAt
    )
      throw conflict("This reply needs review.");
    if (!t.disclosed) text = messagingDisclosure(author.profile.scope.purpose) + "\n\n" + text;
  } else if (t.assignee !== author.humanId) throw conflict("This assignment changed.");
  if (text.length === 0 || text.length > 4096 || !text.isWellFormed())
    throw conflict("The complete reply exceeds the provider limit.");
  const [message] = await tx
    .insert(messages)
    .values({
      ...parent,
      direction: automatic ? "automatic" : "human",
      body: text,
      expiresAt: new Date(Date.now() + l.retentionDays * 86400000).toISOString(),
    })
    .returning({ id: messages.id });
  if (!message) throw new Error("Missing reply");
  const [intent] = await tx
    .insert(outbox)
    .values({
      ...parent,
      messageId: message.id,
      assignment: t.revision,
      epoch: l.epoch,
      policyRevision: l.revision,
      digest: deliveryDigest(core, l, t, text),
      ...(automatic
        ? { generationId: author.generation.id }
        : { humanId: author.humanId, commandId: author.commandId }),
    })
    .returning();
  if (!intent) throw new Error("Missing delivery");
  await changeThread(tx, t, automatic && !t.disclosed ? { disclosureId: intent.id } : {});
  await enqueueDelivery(tx, core, intent);
  await core.audit.record(tx, {
    action: "messaging.reply_queued",
    resourceType: "messaging_delivery",
    resourceId: intent.id,
    ...(automatic ? { agentId: author.profile.agentId } : {}),
  });
  return { id: intent.id, revision: t.revision, state: "queued" };
}
