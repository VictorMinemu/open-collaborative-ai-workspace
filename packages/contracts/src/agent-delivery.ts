import { z } from "zod";
import type { Message } from "./chat";
import { hasChatSecret } from "./chat-secret";
import { Id } from "./common";
import { CoordinationKind } from "./coordination";

/** Keep the user's exact line breaks and spacing. Reject invisible controls and broken UTF-16. */
export const AgentDeliveryText = z
  .string()
  .min(1)
  .max(800)
  .refine(
    (text) =>
      text.trim().length > 0 &&
      !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text.replaceAll("\n", "")) &&
      !hasChatSecret(text),
  );

/** Always echo the original turn for verification. Only the owner may supply an inline revision. */
export const AgentDelivery = z.strictObject({
  agentId: Id,
  conversationId: Id,
  messageId: Id,
  recipientId: Id,
  kind: CoordinationKind,
  subject: z.string().min(1).max(800),
  editedSubject: AgentDeliveryText.optional(),
});
export type AgentDelivery = z.infer<typeof AgentDelivery>;
export type AgentDraftTurn = Pick<
  Message,
  | "id"
  | "body"
  | "authorKind"
  | "authorId"
  | "status"
  | "conversationId"
  | "createdAt"
  | "deletedAt"
  | "editedAt"
  | "hasQuote"
  | "threadId"
  | "quote"
  | "attachments"
>;
function normalized(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/gu, " ").toLowerCase();
}
export function resolveDraftRecipient(
  name: string,
  people: readonly { userId: string; displayName: string }[],
) {
  const key = normalized(name);
  if (!key) return null;
  const hits = people.filter((p) => {
    const full = normalized(p.displayName);
    return full === key || full.split(" ")[0] === key;
  });
  return hits.length === 1 ? hits[0]!.userId : null;
}
export function reviewedPair(
  messages: readonly AgentDraftTurn[],
  user: string,
  agent: string,
  conversation: string,
  now: number,
) {
  const last = messages.at(-1),
    prior = messages.at(-2);
  if (
    !last ||
    !prior ||
    last.authorKind !== "agent" ||
    last.authorId !== agent ||
    prior.authorKind !== "user" ||
    prior.authorId !== user
  )
    return null;
  if (
    [last, prior].some(
      (m) =>
        m.conversationId !== conversation ||
        m.editedAt ||
        m.deletedAt ||
        m.hasQuote ||
        m.quote ||
        m.threadId ||
        m.attachments?.length ||
        !["sent", "completed"].includes(m.status),
    )
  )
    return null;
  const age = now - Date.parse(last.createdAt),
    priorAge = now - Date.parse(prior.createdAt);
  if (
    !Number.isFinite(age) ||
    !Number.isFinite(priorAge) ||
    age < -30000 ||
    age > 300000 ||
    priorAge < age ||
    priorAge > 300000
  )
    return null;
  return { last, prior };
}
export function needsDraftClarification(body: string, kind?: "notice" | "question" | "request") {
  const s = normalized(body);
  const stop =
    /\b(?:no (?:le )?(?:avises|mandes|envies|hagas|publiques|pidas|digas|encargues|notifiques)|(?:do not|don't|don’t) (?:send|ask|tell|notify|publish)|solo (?:un )?borrador|sin enviar|draft only|just draft)\b/.test(
      s,
    );
  const conditional =
    /\b(?:solo si|a menos que|siempre que|con la condicion|unicamente si|only if|unless|provided that)\b/.test(
      s,
    );
  const onlyNotice =
    /\b(?:solo informativ[oa]|solo (?:un )?aviso|sin pedirle (?:trabajo|nada)|no le encargues nada|for information only|no action (?:needed|required)|just let .+ know)\b/.test(
      s,
    );
  const asksForWork =
    /\b(?:(?:necesito|necesitamos|hace falta) que|i need .+ to|could you get .+ to|pidele a|pide a|ask .+ to)\b/.test(
      s,
    );
  const informs = /\b(?:avisa(?:le)? a|notifica a|notify|tell .+ that)\b/.test(s);
  return (
    stop ||
    conditional ||
    (kind === "request" && (onlyNotice || (informs && !asksForWork))) ||
    (kind === "notice" && asksForWork && !onlyNotice)
  );
}
export const draftLabel =
  /^(?:Propuesta|Proposal|(?:Aviso para|Pregunta para|Petición para|Notice for|Question for|Request for) [^:\n]+):/iu;
export function reviewAgentDraft(
  messages: readonly AgentDraftTurn[],
  user: string,
  agent: string,
  conversation: string,
  now: number,
) {
  const pair = reviewedPair(messages, user, agent, conversation, now);
  if (!pair || /^[ \t]*(?:```|~~~)/m.test(pair.last.body)) return null;
  const { last, prior } = pair;
  const lines = last.body.trim().split(/\r?\n/);
  if (lines.filter((l) => draftLabel.test(l.trim())).length !== 1) return null;
  const match =
    /^(Aviso para|Pregunta para|Petición para|Notice for|Question for|Request for) ([^:]{1,120}): (.{1,800})$/iu.exec(
      lines.at(-1) ?? "",
    );
  if (!match || /[\p{Cc}\p{Cf}]/u.test(match[0]) || hasChatSecret(match[0])) return null;
  const recipient = match[2]!.trim(),
    subject = match[3]!.trim();
  if (!recipient || !subject || /\[[^\]]+\]/u.test(match[0])) return null;
  const kind = /^(?:aviso|notice)/iu.test(match[1]!)
    ? ("notice" as const)
    : /^(?:pregunta|question)/iu.test(match[1]!)
      ? ("question" as const)
      : ("request" as const);
  return { id: last.id, recipient, subject, kind, clarify: needsDraftClarification(prior.body, kind) };
}
