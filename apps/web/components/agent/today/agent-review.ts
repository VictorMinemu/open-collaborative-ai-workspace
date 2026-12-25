import {
  type AgentDelivery,
  CoordinationCase,
  resolveDraftRecipient,
  reviewAgentDraft,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { answer } from "./dialogue";
import type { DeliveryPreview } from "./draft-body";
import { type Context, cancel, plain, type Reply } from "./language";
import { saveDraft } from "./routing-draft";
import { reviewSuggestion, type SuggestionTurn } from "./suggestions";

type Review = {
  id: string;
  hint: string;
  blocked?: boolean;
  delivery?: AgentDelivery;
  preview?: DeliveryPreview;
  proposal?: string;
  recipient?: string;
};
const send =
  /^(?:(?:si|yes),? )?(?:envia(?:lo|la)?|manda(?:lo|la)?|adelante|hazlo|send(?: it)?|go ahead|confirmo el envio|si|yes|confirmo|confirm)$/;
const accept =
  /^(?:si|vale|adelante|revisa(?:lo|la)?|hazlo|envialo|prepara(?:lo|la)?|de acuerdo|yes|ok|go ahead|review it|send it|do it|confirmo)$/;

export function agentReview(
  ctx: Context,
  tail: readonly SuggestionTurn[],
  conversation: string,
  now: number,
): Review | null {
  const { say, viewer, agentId } = ctx;
  // Code samples and read-only widget replies can never carry an approval action.
  if (!agentId || /^[ \t]*(?:```|~~~)/m.test(tail.at(-1)?.body ?? "")) return null;
  const draft = reviewAgentDraft(tail, viewer, agentId, conversation, now);
  const proposal = draft ? null : reviewSuggestion(tail, viewer, agentId, conversation, now);
  const item = draft ?? proposal;
  if (!item) return null;
  const id = item.id;
  if (item.clarify)
    return {
      id,
      blocked: true,
      hint: say(
        "Envío bloqueado. Aclara la intención o la condición antes de seguir.",
        "Sending blocked. Clarify the intent or condition first.",
      ),
    };
  if (proposal)
    return { id, proposal: proposal.text, hint: say("Propuesta pendiente de revisión", "Awaiting review") };
  if (!draft) return null;
  const existing = ctx.items.find((c) => c.senderId === viewer && c.senderRequestId === id);
  if (existing)
    return {
      id,
      blocked: true,
      preview: {
        id,
        recipient: ctx.name(existing.recipientId),
        kind: existing.kind,
        subject: existing.subject,
        state: "sent",
      },
      hint: say("Ya se entregó a ", "Already delivered to ") + ctx.name(existing.recipientId),
    };
  const recipientId = resolveDraftRecipient(draft.recipient, ctx.people);
  if (!recipientId || !ctx.canWrite) {
    const reason = !ctx.canWrite
      ? say("El envío no está disponible.", "Sending is unavailable.")
      : say(
          "Falta identificar a una sola persona. Dime el nombre completo.",
          "I need one exact match. Give me the full name.",
        );
    return {
      id,
      blocked: true,
      hint: reason,
      preview: {
        id,
        recipient: draft.recipient,
        kind: draft.kind,
        subject: draft.subject,
        state: "blocked",
        reason,
      },
    };
  }
  const recipient = ctx.name(recipientId);
  const hint =
    draft.kind === "notice"
      ? say("Aviso sin encargo", "Notice only")
      : say("Petición sin compromiso", "Request awaiting acceptance");
  return {
    id,
    recipient,
    hint: `${hint} · ${recipient} · ${say("Sin enviar", "Unsent")}`,
    preview: { id, recipient, kind: draft.kind, subject: draft.subject, state: "ready" },
    delivery: {
      conversationId: conversation,
      agentId,
      messageId: id,
      recipientId,
      kind: draft.kind,
      subject: draft.subject,
    },
  };
}

export function approvesMessage(body: string | { send: string }, id: string) {
  return typeof body === "string" ? send.test(plain(body)) : body.send === id;
}

export function actOnReview(
  ctx: Context,
  review: Review | null,
  body: string | { send: string },
): Reply | Promise<Reply> | undefined {
  if (!review) return;
  const { say } = ctx;
  if (typeof body !== "string" && (!review.delivery || body.send !== review.id)) return;
  const text = typeof body === "string" ? plain(body) : "";
  // A refusal is part of the conversation. Preserve it across reloads and later edits.
  if (typeof body === "string" && cancel(body)) return;
  if (review.blocked) return send.test(text) || accept.test(text) ? { text: review.hint } : undefined;
  if (review.delivery) {
    const { recipientId, kind, subject } = review.delivery;
    if (!ctx.canWrite) return;
    if (/^(?:guarda(?:lo)?(?: como)? borrador|guardalo|save (?:it as a )?draft|save it)$/.test(text))
      return saveDraft(ctx, { recipientId, kind, subject, dueAt: null });
    if (!approvesMessage(body, review.id)) return;
    return api
      .post("/api/v1/coordination/from-agent", { body: review.delivery, schema: CoordinationCase })
      .then((related) => {
        ctx.refreshWork();
        return {
          related,
          text:
            kind === "notice"
              ? say(`Aviso entregado a ${review.recipient}.`, `Notice delivered to ${review.recipient}.`)
              : say(`Petición entregada a ${review.recipient}.`, `Request delivered to ${review.recipient}.`),
        };
      });
  }
  if (!review.proposal || !accept.test(text)) return;
  return (
    answer(ctx, review.proposal, undefined) ?? {
      text: say("No se pudo validar la propuesta.", "Could not validate this proposal."),
    }
  );
}
