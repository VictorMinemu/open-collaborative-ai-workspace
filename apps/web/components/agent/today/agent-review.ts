import {
  type AgentDelivery,
  AgentDeliveryText,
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

export type DeliveryEdit = {
  source: AgentDelivery;
  text: string;
  /** The value when editing began, or null while previewing the revision. */
  before: string | null;
};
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
const save = /^(?:guarda(?:lo)?(?: como)? borrador|guardalo|save (?:it as a )?draft|save it)$/;
const accept =
  /^(?:si|vale|adelante|revisa(?:lo|la)?|hazlo|envialo|prepara(?:lo|la)?|de acuerdo|yes|ok|go ahead|review it|send it|do it|confirmo)$/;

export function agentReview(
  ctx: Context,
  tail: readonly SuggestionTurn[],
  conversation: string,
  now: number,
  edit?: DeliveryEdit | null,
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
  const revision = edit?.source.messageId === id ? edit : null;
  if (revision && (revision.source.agentId !== agentId || revision.source.conversationId !== conversation))
    return null;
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
        subject: revision?.text ?? draft.subject,
        state: "blocked",
        reason,
      },
    };
  }
  // Re-resolving a name must never move a human edit to a different person.
  if (revision) {
    const { source } = revision;
    if (
      source.recipientId !== recipientId ||
      source.kind !== draft.kind ||
      source.subject !== draft.subject
    ) {
      const reason = say(
        "El borrador ha cambiado. Pide uno nuevo.",
        "This draft changed. Ask for a new one.",
      );
      return {
        id,
        blocked: true,
        hint: reason,
        preview: {
          id,
          recipient: draft.recipient,
          kind: draft.kind,
          subject: revision.text,
          state: "blocked",
          reason,
        },
      };
    }
  }
  const recipient = ctx.name(recipientId);
  const hint =
    draft.kind === "notice"
      ? say("Aviso sin encargo", "Notice only")
      : draft.kind === "question"
        ? say("Pregunta", "Question")
        : say("Petición sin compromiso", "Request awaiting acceptance");
  return {
    id,
    recipient,
    hint: `${hint} · ${recipient} · ${say("Sin enviar", "Unsent")}`,
    preview: { id, recipient, kind: draft.kind, subject: revision?.text ?? draft.subject, state: "ready" },
    delivery: {
      conversationId: conversation,
      agentId,
      messageId: id,
      ...(revision && revision.text !== draft.subject ? { editedSubject: revision.text } : {}),
      recipientId,
      kind: draft.kind,
      subject: draft.subject,
    },
  };
}

export function approvesMessage(body: string | { send: string }, id: string) {
  return typeof body === "string" ? send.test(plain(body)) : body.send === id;
}

export function invalidRevision(delivery: AgentDelivery, body: string | { send: string }) {
  return (
    delivery.editedSubject !== undefined &&
    (approvesMessage(body, delivery.messageId) || (typeof body === "string" && save.test(plain(body)))) &&
    !AgentDeliveryText.safeParse(delivery.editedSubject).success
  );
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
    const { recipientId, kind, editedSubject } = review.delivery;
    const subject = editedSubject ?? review.delivery.subject;
    if (!ctx.canWrite || invalidRevision(review.delivery, body)) return;
    if (save.test(text)) return saveDraft(ctx, { recipientId, kind, subject, dueAt: null });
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
              : kind === "question"
                ? say(
                    `Pregunta enviada a ${review.recipient}. La respuesta llegará a tu chat.`,
                    `Question sent to ${review.recipient}. The answer will arrive in your chat.`,
                  )
                : say(
                    `Petición entregada a ${review.recipient}.`,
                    `Request delivered to ${review.recipient}.`,
                  ),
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
